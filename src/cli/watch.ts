import { chatTimeMs } from "./chat-time.js";
import type { Observable } from "rxjs";
import type { SQLiteMessageFeed } from "@internet-privacy/marmot-ts/databases/sqlite";

export interface WatchOptions {
  cursor?: string;
  once?: boolean;
  timeoutMs?: number;
}

interface WatchPosition {
  version: 1;
  groupId: string;
  position: string;
}

export type WatchRecord =
  | (WatchPosition & { type: "ready" })
  | (WatchPosition & {
      type: "message";
      messageId: string;
      author: string;
      createdAt: number;
      createdAtMs: number;
      content: string;
    });

const leases = new WeakMap<SQLiteMessageFeed, Set<string>>();

function watchError(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

/** Releases the caller even when an acknowledgement from the peer never arrives. */
async function interruptible<T>(operation: Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted();
  let onAbort: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([operation, interrupted]);
  } finally {
    signal.removeEventListener("abort", onAbort!);
  }
}

/** Emits incoming chat rumors. A resolved delivery acknowledges stdout consumption. */
export async function watchMessages(
  feed: SQLiteMessageFeed,
  group: { idStr: string; store: { insert$: Observable<unknown> } },
  pubkey: string,
  options: WatchOptions,
  signal: AbortSignal,
  deliver: (record: WatchRecord) => Promise<void>,
): Promise<void> {
  const { cursor, timeoutMs } = options;
  if (
    cursor !== undefined &&
    (typeof cursor !== "string" || !cursor || cursor.length > 256)
  )
    throw watchError(
      "BAD_REQUEST",
      "Expected a cursor name of 1 to 256 characters",
    );
  if (
    timeoutMs !== undefined &&
    (!Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > 2147483647)
  )
    throw watchError(
      "BAD_REQUEST",
      "Expected a positive watch timeout of at most 2147483647 ms",
    );
  signal.throwIfAborted();
  const groupId = group.idStr;
  const key =
    cursor === undefined
      ? undefined
      : JSON.stringify([groupId, pubkey, "incoming-chat-v1", cursor]);
  let active = leases.get(feed);
  if (!active) leases.set(feed, (active = new Set()));
  if (key !== undefined) {
    if (active.has(key))
      throw watchError("CURSOR_IN_USE", "Another watcher is using this cursor");
    active.add(key);
  }
  const deadline = new AbortController();
  const cancel = AbortSignal.any([signal, deadline.signal]);
  const timer =
    timeoutMs === undefined
      ? undefined
      : setTimeout(
          () => deadline.abort(watchError("TIMEOUT", "Watch timed out")),
          timeoutMs,
        );
  // Subscribe before reading the feed. A commit during either the snapshot
  // or a read sets dirty, so it cannot get lost between replay and waiting.
  let dirty = true;
  let wake: (() => void) | undefined;
  const insertion = group.store.insert$.subscribe(() => {
    dirty = true;
    wake?.();
  });
  try {
    let position = await feed.open(groupId, key);
    const send = (record: WatchRecord) => {
      cancel.throwIfAborted();
      return interruptible(deliver(record), cancel);
    };
    await send({
      version: 1,
      type: "ready",
      groupId,
      position: String(position),
    });
    while (true) {
      cancel.throwIfAborted();
      dirty = false;
      const rows = await feed.read(groupId, position);
      for (const row of rows) {
        cancel.throwIfAborted();
        const m = row.message;
        const incoming = m.kind === 9 && m.pubkey !== pubkey;
        if (incoming)
          await send({
            version: 1,
            type: "message",
            groupId,
            position: String(row.position),
            messageId: m.id,
            author: m.pubkey,
            createdAt: m.createdAt,
            createdAtMs: chatTimeMs(m),
            content: m.content,
          });
        position = row.position;
        if (key !== undefined) await feed.acknowledge(groupId, key, position);
        if (incoming && options.once) return;
      }
      if (rows.length || dirty) continue;
      await interruptible(
        new Promise<void>((resolve) => {
          wake = resolve;
        }),
        cancel,
      );
      wake = undefined;
    }
  } finally {
    insertion.unsubscribe();
    clearTimeout(timer);
    if (key !== undefined) active.delete(key);
  }
}
