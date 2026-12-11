/** @module @category Core - Key Package Event */
import { getDeleteAddressStrings } from "applesauce-core/helpers/delete";
import {
  EventTemplate,
  NostrEvent,
  type VerifiedEvent,
} from "applesauce-core/helpers/event";
import { unixNow } from "../utils/nostr.js";
import { ADDRESSABLE_KEY_PACKAGE_KIND } from "./protocol.js";
import { getKeyPackageIdentifier } from "./key-package-event-decode.js";

export type DeleteKeyPackageEventInput = string | NostrEvent;

export type CreateDeleteKeyPackageEventOptions = {
  /** List of event ids (or full events) to delete */
  events: DeleteKeyPackageEventInput[];
};

/**
 * Creates a NIP-09 delete event (kind 5) to delete one or more KeyPackage
 * events (kind 30443).
 *
 * Both an `e` tag (event id) and an `a` tag (addressable coordinate) are
 * included so relays can match either way. String-only inputs produce only an
 * `e` tag since no pubkey/d is available.
 */
export function createDeleteKeyPackageEvent(
  options: CreateDeleteKeyPackageEventOptions,
): EventTemplate {
  const { events } = options;
  if (!events || events.length === 0) {
    throw new Error("At least one event must be provided for deletion");
  }

  const eTags: string[][] = [];
  const aTags: string[][] = [];

  for (const e of events) {
    if (typeof e === "string") {
      // String id only — no kind info available, emit e tag without k inference
      eTags.push(["e", e]);
    } else {
      if (e.kind !== ADDRESSABLE_KEY_PACKAGE_KIND) {
        throw new Error(
          `Event ${e.id} is not a key package event (kind ${e.kind} instead of ${ADDRESSABLE_KEY_PACKAGE_KIND})`,
        );
      }
      eTags.push(["e", e.id]);

      const identifier = getKeyPackageIdentifier(e);
      if (identifier !== undefined) {
        aTags.push([
          "a",
          `${ADDRESSABLE_KEY_PACKAGE_KIND}:${e.pubkey}:${identifier}`,
        ]);
      }
    }
  }

  // All KeyPackage events are kind 30443.
  const kTags: string[][] = [["k", String(ADDRESSABLE_KEY_PACKAGE_KIND)]];

  return {
    kind: 5,
    created_at: unixNow(),
    content: "",
    tags: [...kTags, ...eTags, ...aTags],
  };
}

/**
 * Returns KeyPackage publications not covered by a verified NIP-09 slot deletion.
 * Pass the verified kind 30443 and kind 5 events retrieved from the account's
 * write-capable relays. A deletion applies only to its author's exact slot,
 * through its timestamp inclusive (transports/nostr.md, "Slot deletion").
 */
export function filterDeletedKeyPackages<T extends NostrEvent = VerifiedEvent>(
  events: readonly T[],
): T[] {
  const cutoffs = new Map<string, number>();
  for (const event of events) {
    if (event.kind !== 5) continue;
    const authorPrefix = `${ADDRESSABLE_KEY_PACKAGE_KIND}:${event.pubkey}:`;
    for (const address of getDeleteAddressStrings(event)) {
      if (!address.startsWith(authorPrefix)) continue;
      cutoffs.set(
        address,
        Math.max(cutoffs.get(address) ?? -Infinity, event.created_at),
      );
    }
  }
  return events.filter((event) => {
    if (event.kind !== ADDRESSABLE_KEY_PACKAGE_KIND) return false;
    const slot = getKeyPackageIdentifier(event);
    const address = `${event.kind}:${event.pubkey}:${slot}`;
    return (
      slot !== undefined &&
      event.created_at > (cutoffs.get(address) ?? -Infinity)
    );
  });
}
