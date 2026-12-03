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

/** The MLS material of one persisted node. */
export interface PersistedHistoryState {
  tag: string;
  /** Serialized `ClientState`. */
  snapshot: Uint8Array;
  /** Producing commit (MLS message bytes). */
  commit?: Uint8Array;
  ownCommitStamp?: PersistedOwnCommitStamp;
}

/**
 * Durable backing for one group's {@link GroupHistoryTree}: the root tag,
 * one small node row per retained state, and its MLS material in a second
 * row that is read only when needed. Every stored node is retained; writes
 * that remove nodes delete their rows in the same commit.
 *
 * The tree never commits on its own inside a caller's save: it stages a
 * {@link HistoryTreeWrite} that the caller applies in the same transaction as
 * its other writes.
 */
export interface HistoryTreeStore {
  /** The retained root tag, if a tree is stored. */
  root(): Promise<string | undefined>;
  /** Every stored node row. */
  nodes(): Promise<PersistedHistoryNode[]>;
  /** One node's MLS material, if stored. */
  state(tag: string): Promise<PersistedHistoryState | undefined>;
  /** Applies a staged write atomically. */
  commit(write: HistoryTreeWrite): Promise<void>;
}

/** Tree writes staged for one atomic commit. */
export interface HistoryTreeWrite {
  /** New root tag, or `null` to delete it. */
  root?: string | null;
  /** Node rows to write, by tag. */
  nodes: Map<string, PersistedHistoryNode>;
  /** State rows to write, by tag. */
  states: Map<string, PersistedHistoryState>;
  /** Tags whose node and state rows are deleted. */
  deletes: Set<string>;
}

/** An empty {@link HistoryTreeWrite}. */
export function emptyTreeWrite(): HistoryTreeWrite {
  return { nodes: new Map(), states: new Map(), deletes: new Set() };
}

/** Whether a staged write changes anything. */
export function isEmptyTreeWrite(write: HistoryTreeWrite): boolean {
  return (
    write.root === undefined &&
    !write.nodes.size &&
    !write.states.size &&
    !write.deletes.size
  );
}
