/** @module @category Engine */

/** Confirmation-time evidence for a commit this client authored. */
export interface PersistedOwnCommitStamp {
  /** Authenticated Marmot account identity of the committer. */
  committer: string;
  priority: "privileged" | "ordinary";
  /** Consumed proposal references (hex, sorted). */
  consumedProposalRefs: string[];
}

/** Where one persisted fork-history node sits in the tree. */
export interface PersistedHistoryNode {
  tag: string;
  epoch: number;
  /** Parent tag. The retained root keeps its pruned parent's tag. */
  parentTag?: string;
  /** Producing commit digest (hex); present exactly when `parentTag` is. */
  commitDigest?: string;
  senderLeafIndex?: number;
}

/** One persisted node with its MLS material. */
export interface PersistedHistoryRow extends PersistedHistoryNode {
  /** Serialized `ClientState`. */
  snapshot: Uint8Array;
  /** Producing commit (MLS message bytes). */
  commit?: Uint8Array;
  ownCommitStamp?: PersistedOwnCommitStamp;
}

/**
 * Durable backing for one group's {@link GroupHistoryTree}: the root tag and
 * one row per retained state. The tree loads every row's node fields when it
 * opens and reads a row's MLS material only when needed. Every stored node is
 * retained; writes that remove nodes delete their rows in the same commit.
 *
 * The tree never commits on its own inside a caller's save: it stages a
 * {@link HistoryTreeWrite} that the caller applies in the same transaction as
 * its other writes.
 */
export interface HistoryTreeStore {
  /** The retained root tag, if a tree is stored. */
  root(): Promise<string | undefined>;
  /** The node fields of every stored row. */
  nodes(): Promise<PersistedHistoryNode[]>;
  /** One whole row, if stored. */
  row(tag: string): Promise<PersistedHistoryRow | undefined>;
  /** Applies a staged write atomically. */
  commit(write: HistoryTreeWrite): Promise<void>;
}

/** Tree writes staged for one atomic commit. */
export interface HistoryTreeWrite {
  /** New root tag, or `null` to delete it. */
  root?: string | null;
  /** Rows to write, by tag. */
  rows: Map<string, PersistedHistoryRow>;
  /** Tags whose rows are deleted. */
  deletes: Set<string>;
}

/** An empty {@link HistoryTreeWrite}. */
export function emptyTreeWrite(): HistoryTreeWrite {
  return { rows: new Map(), deletes: new Set() };
}

/** Whether a staged write changes anything. */
export function isEmptyTreeWrite(write: HistoryTreeWrite): boolean {
  return write.root === undefined && !write.rows.size && !write.deletes.size;
}
