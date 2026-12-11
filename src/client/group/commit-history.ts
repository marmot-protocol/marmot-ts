/** @module @category Client - Group */
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  type ClientState,
  defaultProposalTypes,
  getCredentialFromLeafIndex,
  type LeafIndex,
  type ProposalWithSender,
  selfRemoveProposalType,
} from "ts-mls";

import { appComponentName } from "../../core/client-state.js";
import { getCredentialPubkey } from "../../core/credential.js";
import type {
  GroupHistoryTree,
  HistoryEdge,
} from "../../engine/history-tree.js";
import { deriveStateNotifications } from "../../engine/state-notifications.js";
import { framedCommitProposalsWithSender } from "../../engine/wire-format.js";

/** One readable effect of a commit on the group. */
export type CommitChange =
  /** The account gained its first leaf in the group. */
  | { type: "memberAdded"; pubkey: string }
  /** The account lost its last leaf to another member's Remove. */
  | { type: "memberRemoved"; pubkey: string }
  /** The account lost its last leaf through its own SelfRemove (a leave). */
  | { type: "memberLeft"; pubkey: string }
  /**
   * The member rotated its own leaf keys: an Update proposal it sent, or the
   * committer of an empty (self-update) commit.
   */
  | { type: "keyUpdate"; pubkey: string }
  /** A GroupContext app component (group metadata) changed. */
  | {
      type: "componentChanged";
      componentId: number;
      /** The component's registered name, or its hex id when unknown. */
      component: string;
    };

/** The commit that produced one epoch on the group's canonical history. */
export interface CommitHistoryEntry {
  /** The epoch the commit produced. */
  epoch: number;
  /** Hex confirmation tag of the resulting state (the fork-tree node id). */
  tag: string;
  /**
   * Hex SHA-256 of the commit message. Absent for the epoch the local history
   * starts at when no commit produced it here (group creation or a join).
   */
  commitDigest?: string;
  /** The committer's Nostr pubkey (hex), when it can be resolved. */
  committer?: string;
  /**
   * What the commit changed, in a fixed order: additions, removals and
   * leaves, key updates, then component changes. Absent when the state before
   * the commit is not retained (the oldest retained epoch), so the change
   * cannot be derived.
   */
  changes?: CommitChange[];
}

/** Retained material that cannot be read is treated as pruned. */
function missing<T>(read: Promise<T | undefined>): Promise<T | undefined> {
  return read.catch(() => undefined);
}

function leafPubkey(
  state: ClientState | undefined,
  leafIndex: number | undefined,
): string | undefined {
  if (!state || leafIndex === undefined) return undefined;
  try {
    return getCredentialPubkey(
      getCredentialFromLeafIndex(state.ratchetTree, leafIndex as LeafIndex),
    );
  } catch {
    return undefined;
  }
}

function describeChanges(
  parent: ClientState,
  child: ClientState,
  committer: string | undefined,
  proposals: ProposalWithSender[] | undefined,
): CommitChange[] {
  const notifications = deriveStateNotifications({
    parentState: parent,
    resultingState: child,
    commitDigest: new Uint8Array(),
  });
  const leavers = new Set<string>();
  const keyUpdates = new Set<string>();
  if (proposals?.length === 0 && committer) keyUpdates.add(committer);
  for (const { proposal, senderLeafIndex } of proposals ?? []) {
    const sender = leafPubkey(parent, senderLeafIndex);
    if (!sender) continue;
    if (proposal.proposalType === selfRemoveProposalType) leavers.add(sender);
    else if (proposal.proposalType === defaultProposalTypes.update)
      keyUpdates.add(sender);
  }

  const changes: CommitChange[] = [];
  for (const notification of notifications)
    if (notification.kind === "memberAdded")
      changes.push({ type: "memberAdded", pubkey: notification.pubkey });
    else if (notification.kind === "memberRemoved")
      changes.push({
        type: leavers.has(notification.pubkey) ? "memberLeft" : "memberRemoved",
        pubkey: notification.pubkey,
      });
  for (const pubkey of [...keyUpdates].sort())
    changes.push({ type: "keyUpdate", pubkey });
  for (const notification of notifications)
    if (notification.kind === "componentChanged")
      changes.push({
        type: "componentChanged",
        componentId: notification.componentId,
        component:
          appComponentName(notification.componentId) ??
          `0x${notification.componentId.toString(16).padStart(4, "0")}`,
      });
  return changes;
}

/**
 * Describes each epoch on the canonical path (root → `canonicalTipTag`) of a
 * group's history tree, oldest first. Works from retained data only: an entry
 * whose parent state was pruned keeps its epoch and commit identity but omits
 * `changes`, and fields that cannot be resolved are omitted rather than
 * guessed. Never throws for missing history.
 */
export async function buildCommitHistory(
  tree: GroupHistoryTree,
  canonicalTipTag: string,
): Promise<CommitHistoryEntry[]> {
  const entries: CommitHistoryEntry[] = [];
  // Each state is the parent of the next node on the path; decode it once.
  let parent: ClientState | undefined;
  for (const tag of tree.path(canonicalTipTag) ?? []) {
    const node = tree.node(tag);
    if (!node) break;
    const child = await missing(tree.stateAt(tag));
    const entry: CommitHistoryEntry = { epoch: node.epoch, tag };
    entries.push(entry);
    if (node.edge) await describeCommit(tree, entry, node.edge, parent, child);
    parent = child;
  }
  return entries;
}

async function describeCommit(
  tree: GroupHistoryTree,
  entry: CommitHistoryEntry,
  edge: HistoryEdge,
  parent: ClientState | undefined,
  child: ClientState | undefined,
): Promise<void> {
  entry.commitDigest = bytesToHex(edge.commitDigest);
  const message = await missing(tree.commitMessageOf(entry.tag));
  const framed =
    parent && message
      ? framedCommitProposalsWithSender(message, parent)
      : undefined;
  const senderLeaf = framed?.senderLeafIndex ?? edge.senderLeafIndex;
  // A committer never removes its own leaf, so the resulting state resolves
  // it too when the parent state was pruned.
  const committer =
    leafPubkey(parent, senderLeaf) ??
    leafPubkey(child, senderLeaf) ??
    (await missing(tree.ownCommitStampOf(entry.tag)))?.committer;
  if (committer) entry.committer = committer;
  if (parent && child)
    entry.changes = describeChanges(
      parent,
      child,
      committer,
      framed?.proposals,
    );
}
