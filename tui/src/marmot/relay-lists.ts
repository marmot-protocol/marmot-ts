/**
 * Pure decision logic for the account's advertised relay lists (NIP-65 outbox,
 * kind 10002; welcome inbox, kind 10050). No imports from `controller.ts`, no
 * I/O — this module only turns already-known lists (plus discovery progress)
 * into UI-facing status, gap text, and a new group's default relays. Kept separate
 * from `controller.ts` so it can be unit-tested without a live controller.
 */

/**
 * Discovery state of the account's 10002/10050 relay lists, as surfaced to the
 * UI. `"ready"` means both lists are known; `"loading"` means a discovery pass
 * is either still running or has never been attempted; `"missing-outbox"` and
 * `"missing-inbox"` mean a discovery pass settled but one list came back empty.
 */
export type RelayListStatus =
  "loading" | "missing-outbox" | "missing-inbox" | "ready";

/** True only when both the outbox and inbox relay lists are non-empty. */
export function relayListsComplete(outbox: string[], inbox: string[]): boolean {
  return outbox.length > 0 && inbox.length > 0;
}

/**
 * Derives the current {@link RelayListStatus} from the account's known relay
 * lists and the state of discovery. Order of evaluation: both lists known
 * always wins ("ready"); otherwise a pass that hasn't settled yet (in flight,
 * or never attempted) is "loading"; otherwise the missing list determines
 * "missing-outbox" or "missing-inbox".
 */
export function deriveRelayListStatus(input: {
  outbox: string[];
  inbox: string[];
  inFlight: boolean;
  attempted: boolean;
}): RelayListStatus {
  if (relayListsComplete(input.outbox, input.inbox)) return "ready";
  if (input.inFlight || !input.attempted) return "loading";
  if (input.outbox.length === 0) return "missing-outbox";
  return "missing-inbox";
}

/**
 * One-line, human-readable text describing why relay lists are incomplete, for
 * reuse in both warn log lines and UI copy. Returns null when there is nothing
 * to report ("ready" or "loading" — a pass may still resolve it).
 */
export function describeRelayListGap(status: RelayListStatus): string | null {
  switch (status) {
    case "ready":
    case "loading":
      return null;
    case "missing-outbox":
      return "no mailboxes (kind 10002) were found for this account";
    case "missing-inbox":
      return "found your mailboxes but no invite inbox (kind 10050), so invites can't reach you";
  }
}

/** Relays the app connects to before it knows the account's own lists. */
export const DEFAULT_RELAYS = ["wss://relay.damus.io", "wss://nos.lol"];

/**
 * The relays a new chat's relay form starts with: the account's outbox relays
 * once they are known, otherwise the app's default relays. The user can edit
 * the list before the chat is created.
 */
export function defaultGroupRelays(outbox: string[]): string[] {
  return outbox.length > 0 ? [...outbox] : [...DEFAULT_RELAYS];
}
