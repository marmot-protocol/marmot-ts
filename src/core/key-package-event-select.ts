/** @module @category Core - Key Package Event */
import { bytesToHex } from "@noble/hashes/utils.js";
import type { NostrEvent } from "applesauce-core/helpers/event";
import { defaultProposalTypes, type KeyPackage, type Proposal } from "ts-mls";

import { getKeyPackageIdentifier } from "./key-package-event-decode.js";
import { filterDeletedKeyPackages } from "./key-package-event-delete.js";

/**
 * Returns the current KeyPackage of every publication slot (one per device),
 * newest first.
 *
 * A slot is the `(author, kind 30443, d)` address. Relays can still serve a
 * slot's older publications, such as a consumed KeyPackage next to its
 * replacement, but only the newest one counts: it is kept by `created_at`, with
 * the lower event id winning a tie (transports/nostr.md). Pass the kind 30443
 * and kind 5 events fetched from the author's write relays; slot deletions are
 * applied first ({@link filterDeletedKeyPackages}) and other kinds are dropped.
 * Inviters must add at most one KeyPackage per device
 * (foundation/key-packages.md, "Selection and lifecycle"), so this is the
 * candidate list to offer.
 */
export function selectCurrentKeyPackages<T extends NostrEvent>(
  events: readonly T[],
): T[] {
  const current = new Map<string, T>();
  for (const event of filterDeletedKeyPackages(events)) {
    const address = `${event.pubkey}:${getKeyPackageIdentifier(event)}`;
    const seen = current.get(address);
    if (!seen || isNewer(event, seen)) current.set(address, event);
  }
  return [...current.values()].sort((a, b) => (isNewer(a, b) ? -1 : 1));
}

function isNewer(a: NostrEvent, b: NostrEvent): boolean {
  return a.created_at !== b.created_at
    ? a.created_at > b.created_at
    : a.id < b.id;
}

/**
 * Throws when two KeyPackage events name the same device slot: the same author
 * and `d` tag. Only one of them can join, so a commit adding both leaves a
 * member that never arrives (foundation/key-packages.md, "Selection and
 * lifecycle").
 */
export function assertOneKeyPackagePerSlot(
  events: readonly (NostrEvent | undefined)[],
): void {
  const seen = new Set<string>();
  for (const event of events) {
    if (!event) continue;
    const slot = getKeyPackageIdentifier(event);
    if (slot === undefined) continue;
    const address = `${event.pubkey}:${slot}`;
    if (seen.has(address))
      throw new Error(
        `Cannot add two KeyPackages from the same device (slot ${slot.slice(0, 8)}) in one commit; choose one KeyPackage per device`,
      );
    seen.add(address);
  }
}

/**
 * Throws when two Add proposals carry KeyPackages with the same leaf signature
 * key, which MLS treats as the same client (RFC 9420 section 12.2). Without
 * this check the commit fails inside MLS with a less helpful message.
 */
export function assertOneAddPerClient(proposals: readonly Proposal[]): void {
  const seen = new Set<string>();
  for (const proposal of proposals) {
    if (proposal.proposalType !== defaultProposalTypes.add) continue;
    if (!("add" in proposal)) continue;
    const keyPackage: KeyPackage = proposal.add.keyPackage;
    const key = bytesToHex(keyPackage.leafNode.signaturePublicKey);
    if (seen.has(key))
      throw new Error(
        "Cannot add two KeyPackages from the same device in one commit; choose one KeyPackage per device",
      );
    seen.add(key);
  }
}
