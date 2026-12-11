import { chatTimeMs } from "./chat-time.js";
import { replyContext } from "./reply-context.js";
import { groupDto } from "./protocol-session.js";
import { attachmentSummaries, type AttachmentSummary } from "./media.js";
import type { Observable } from "rxjs";
import {
  GroupTerminalError,
  type MarmotGroupSnapshot,
  type MarmotGroup,
  isMessageExpired,
} from "@internet-privacy/marmot-ts/client";
import type { SQLiteMessageFeed } from "@internet-privacy/marmot-ts/databases/sqlite";

export interface WatchOptions {
  cursor?: string;
  /** Replays retained messages after this feed position; excludes `cursor`. */
  after?: number;
  /** Also emits messages this account sent. */
  includeOwn?: boolean;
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
      replyTo?: { messageId: string; author?: string; preview?: string };
      /** Media attachments in tag order; see `media download`. */
      attachments: AttachmentSummary[];
    })
  | (WatchPosition & ReturnType<typeof groupDto> & { type: "group" });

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

export interface WatchedGroup {
  database: { messages: Pick<MarmotGroup["database"]["messages"], "get"> };
  idStr: string;
  snapshot: MarmotGroupSnapshot;
  store: { insert$: Observable<unknown> };
  on(event: "changed", fn: () => void): unknown;
  off(event: "changed", fn: () => void): unknown;
}

/**
 * Emits chat rumors in feed order, and the group after each new epoch or
 * status. A resolved delivery acknowledges stdout consumption.
 */
export async function watchMessages(
  feed: SQLiteMessageFeed,
  group: WatchedGroup,
  pubkey: string,
  options: WatchOptions,
  signal: AbortSignal,
  deliver: (record: WatchRecord) => Promise<void>,
): Promise<void> {
  const { cursor, after, timeoutMs } = options;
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
  if (
    after !== undefined &&
    (!Number.isSafeInteger(after) || after < 0 || cursor !== undefined)
  )
    throw watchError(
      "BAD_REQUEST",
      "Expected a non-negative position after, without a cursor",
    );
  signal.throwIfAborted();
  // Fail fast like `message send`: a disbanded group never delivers again.
  const disbanded = () => group.snapshot.status === "disbanded";
  if (disbanded()) throw new GroupTerminalError();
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
  const onChange = () => {
    dirty = true;
    wake?.();
  };
  const insertion = group.store.insert$.subscribe(onChange);
  // Every commit advances the epoch: roster, role, metadata and relay changes.
  const epochKey = () => `${group.snapshot.status}:${group.snapshot.epoch}`;
  let seen = epochKey();
  group.on("changed", onChange);
  try {
    let position = after ?? (await feed.open(groupId, key));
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
        // A slow consumer can hold up an already-read batch past a deadline.
        const incoming =
          m.kind === 9 &&
          (options.includeOwn || m.pubkey !== pubkey) &&
          !isMessageExpired(m);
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
            ...(await replyContext(m.tags, group.database.messages)),
            attachments: attachmentSummaries(m.tags),
          });
        position = row.position;
        if (key !== undefined) await feed.acknowledge(groupId, key, position);
        if (incoming && options.once) return;
      }
      if (rows.length || dirty) continue;
      if (seen !== epochKey()) {
        seen = epochKey();
        const state = groupDto(group);
        await send({
          ...state,
          version: 1,
          type: "group",
          groupId,
          position: String(position),
        });
        if (state.status === "disbanded") throw new GroupTerminalError();
        continue;
      }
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
    group.off("changed", onChange);
    clearTimeout(timer);
    if (key !== undefined) active.delete(key);
  }
}
