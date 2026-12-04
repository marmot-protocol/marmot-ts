import { memoryGroupDatabase } from "../../../__tests__/helpers/database.js";
import type {
  GroupRecord,
  GroupRecordUpdate,
  GroupTransaction,
  MarmotGroupDatabase,
} from "../../storage/database/types.js";

/**
 * One write a group transaction performs. Keys are table-qualified:
 * `group:<field>` (one op per group-record field an update sets or deletes),
 * `publication`, `historyNode:<tag>`, `historyState:<tag>`,
 * `disbandCandidate:<digest>` (or `disbandCandidate:*` for a clear),
 * `wrapper:<id>` (or `wrapper:<<floor>` for a compaction), `effect:<digest>`,
 * `backfill:<relay>`, `message:<id>`, `delivery:<id>`.
 */
export type WriteOp = {
  type: "set" | "delete";
  key: string;
  value?: unknown;
};

/**
 * An in-memory group database whose reads and writes can be observed, gated
 * or failed.
 */
export function instrumentedDatabase(base = memoryGroupDatabase()) {
  /** Called before each write is applied inside a transaction. */
  let onWrite: ((op: WriteOp) => Promise<void> | void) | undefined;
  /** Called after each group-record read (inside or outside a transaction). */
  let onRead: ((key: string) => Promise<void> | void) | undefined;
  /** Called after a transaction commits; throwing simulates a lost ack. */
  let onCommit: ((ops: readonly WriteOp[]) => Promise<void> | void) | undefined;
  /** Every write applied by a committed transaction, in order. */
  const writes: WriteOp[] = [];

  let pending: WriteOp[] | undefined;
  const write = async (op: WriteOp, apply: () => Promise<void>) => {
    await onWrite?.(op);
    await apply();
    pending?.push(op);
  };
  const writeAll = async (ops: WriteOp[], apply: () => Promise<void>) => {
    for (const op of ops) await onWrite?.(op);
    await apply();
    pending?.push(...ops);
  };

  const readGroup =
    (get: () => Promise<GroupRecord>) => async (): Promise<GroupRecord> => {
      const value = await get();
      await onRead?.("group");
      return value;
    };

  const wrap = (tx: GroupTransaction): GroupTransaction => ({
    ...tx,
    group: readGroup(() => tx.group()),
    updateGroup: (update: GroupRecordUpdate) =>
      writeAll(
        Object.entries(update)
          .filter(([, value]) => value !== undefined)
          .map(([field, value]) =>
            value === null
              ? { type: "delete", key: `group:${field}` }
              : { type: "set", key: `group:${field}`, value },
          ),
        () => tx.updateGroup(update),
      ),
    setPublication: (row) =>
      write(
        row === null
          ? { type: "delete", key: "publication" }
          : { type: "set", key: "publication", value: row },
        () => tx.setPublication(row),
      ),
    historyNodes: {
      ...tx.historyNodes,
      put: (row) =>
        write({ type: "set", key: `historyNode:${row.tag}`, value: row }, () =>
          tx.historyNodes.put(row),
        ),
      delete: (tag) =>
        write({ type: "delete", key: `historyNode:${tag}` }, () =>
          tx.historyNodes.delete(tag),
        ),
    },
    historyStates: {
      ...tx.historyStates,
      put: (row) =>
        write({ type: "set", key: `historyState:${row.tag}`, value: row }, () =>
          tx.historyStates.put(row),
        ),
      delete: (tag) =>
        write({ type: "delete", key: `historyState:${tag}` }, () =>
          tx.historyStates.delete(tag),
        ),
    },
    disbandCandidates: {
      ...tx.disbandCandidates,
      put: (row) =>
        write(
          {
            type: "set",
            key: `disbandCandidate:${row.commitDigest}`,
            value: row,
          },
          () => tx.disbandCandidates.put(row),
        ),
      clear: () =>
        write({ type: "delete", key: "disbandCandidate:*" }, () =>
          tx.disbandCandidates.clear(),
        ),
    },
    wrappers: {
      ...tx.wrappers,
      put: (row) =>
        write({ type: "set", key: `wrapper:${row.id}`, value: row }, () =>
          tx.wrappers.put(row),
        ),
      deleteBelow: (floor, except) =>
        write({ type: "delete", key: `wrapper:<${floor}` }, () =>
          tx.wrappers.deleteBelow(floor, except),
        ),
    },
    effects: {
      ...tx.effects,
      put: (row) =>
        write({ type: "set", key: `effect:${row.digest}`, value: row }, () =>
          tx.effects.put(row),
        ),
      delete: (digest) =>
        write({ type: "delete", key: `effect:${digest}` }, () =>
          tx.effects.delete(digest),
        ),
    },
    backfill: {
      ...tx.backfill,
      put: (row) =>
        write({ type: "set", key: `backfill:${row.relay}`, value: row }, () =>
          tx.backfill.put(row),
        ),
      delete: (relay) =>
        write({ type: "delete", key: `backfill:${relay}` }, () =>
          tx.backfill.delete(relay),
        ),
    },
    messages: {
      ...tx.messages,
      put: (row) =>
        write({ type: "set", key: `message:${row.id}`, value: row }, () =>
          tx.messages.put(row),
        ),
      delete: (id) =>
        write({ type: "delete", key: `message:${id}` }, () =>
          tx.messages.delete(id),
        ),
    },
    deliveries: {
      ...tx.deliveries,
      put: (row) =>
        write({ type: "set", key: `delivery:${row.id}`, value: row }, () =>
          tx.deliveries.put(row),
        ),
      delete: (id) =>
        write({ type: "delete", key: `delivery:${id}` }, () =>
          tx.deliveries.delete(id),
        ),
    },
  });

  const db: MarmotGroupDatabase = {
    group: readGroup(() => base.group()),
    publication: () => base.publication(),
    historyNodes: base.historyNodes,
    historyStates: base.historyStates,
    disbandCandidates: base.disbandCandidates,
    wrappers: base.wrappers,
    effects: base.effects,
    backfill: base.backfill,
    messages: base.messages,
    deliveries: base.deliveries,
    transaction: async (fn) => {
      const ops: WriteOp[] = [];
      const result = await base.transaction(async (tx) => {
        pending = ops;
        try {
          return await fn(wrap(tx));
        } finally {
          pending = undefined;
        }
      });
      writes.push(...ops);
      await onCommit?.(ops);
      return result;
    },
    close: () => base.close(),
  };

  return {
    db,
    base,
    writes,
    /** Observes, gates or fails each write before it is applied. */
    onWrite(handler: typeof onWrite) {
      onWrite = handler;
    },
    /** Observes, gates or fails (after commit) each committed transaction. */
    onCommit(handler: typeof onCommit) {
      onCommit = handler;
    },
    /** Observes or gates each group-record read after it resolves. */
    onRead(handler: typeof onRead) {
      onRead = handler;
    },
    /** Seeds group-record fields outside the instrumentation. */
    async seed(update: GroupRecordUpdate) {
      await base.transaction((tx) => tx.updateGroup(update));
    },
    /**
     * Every stored record, as table-qualified keys; group-record fields are
     * listed as `group:<field>`.
     */
    keys(): string[] {
      const tables = (
        base as unknown as {
          store: { committed: Record<string, Map<string, unknown>> };
        }
      ).store.committed;
      const prefix: Record<string, string> = {
        publication: "publication",
        historyNodes: "historyNode",
        historyStates: "historyState",
        disbandCandidates: "disbandCandidate",
        wrappers: "wrapper",
        effects: "effect",
        backfill: "backfill",
        messages: "message",
        deliveries: "delivery",
      };
      return Object.entries(tables)
        .flatMap(([table, rows]) =>
          table === "group"
            ? Object.keys(
                (rows.get("group") as Record<string, unknown> | undefined) ??
                  {},
              ).map((field) => `group:${field}`)
            : [...rows.keys()].map((key) => `${prefix[table]}:${key}`),
        )
        .sort();
    },
  };
}
