import type { Profile } from "applesauce-common/casts";

import { npubShort } from "../marmot/format.js";
import { indexMembers, searchMembers } from "./member-search.js";
import { profileField } from "./profile-fields.js";
import { directProfileTarget, isNip05 } from "./profile-search.js";

/** How long a person's name may be in a row. */
const LABEL_LENGTH = 32;

/** Control and formatting characters: terminal escapes, bidi overrides, zero-width joins. */
const UNPRINTABLE = /[\p{Cc}\p{Cf}]/gu;

/**
 * Text from a profile or a ranking service, which is untrusted: one plain
 * line without control or formatting characters, at most `max` characters
 * long, that never cuts a character in two.
 */
export function cleanText(text: string, max = LABEL_LENGTH): string {
  const plain = text.replace(/\s+/g, " ").replace(UNPRINTABLE, "").trim();
  const characters = Array.from(plain);
  return characters.length > max
    ? `${characters.slice(0, max - 1).join("")}…`
    : plain;
}

/**
 * A profile's name as it can be shown: its display name, else its name, under
 * either spelling, each taken only when it says something. "" when none does,
 * so a caller can fall back to the key.
 */
export function profileName(profile: Profile | undefined): string {
  return (
    cleanText(profileField(profile, "display_name")) ||
    cleanText(profileField(profile, "displayName")) ||
    cleanText(profileField(profile, "name")) ||
    cleanText(profileField(profile, "username"))
  );
}

/**
 * How a person is named where a message mentions them: their display name,
 * else their name, else a short npub. Unlike {@link profileLabel} this never
 * starts with a NIP-05: after an `@`, inside a sentence, `@max@payne.io`
 * reads as an address rather than a person.
 */
export function mentionLabel(
  profile: Profile | undefined,
  pubkey: string,
): string {
  return profileName(profile) || npubShort(pubkey);
}

/**
 * How a person is named in a row: the NIP-05 their profile declares when it
 * is a well-formed one, else their display name or name, else a short npub.
 * A profile that is missing or malformed names its person by npub, like one
 * that was never filled in.
 */
export function profileLabel(
  profile: Profile | undefined,
  pubkey: string,
): string {
  const identity = cleanText(profileField(profile, "nip05"));
  return (
    (isNip05(identity) ? identity : "") ||
    profileName(profile) ||
    npubShort(pubkey)
  );
}

/** Where the picker found a person. */
export type CandidateSource = "ranked" | "member";

/**
 * One person the picker offers, once. `ranked` candidates are people the
 * Open Ranking service listed, `member` candidates are members of this chat
 * who match what was typed; `member` is also true for a ranked person who is
 * in the chat. Where each kind of candidate sits in the list is up to
 * {@link mergeCandidates}.
 */
export type ProfileCandidate = {
  pubkey: string;
  source: CandidateSource;
  member: boolean;
};

/** Where a search stands. `term` is the text it was made for. */
export type Search =
  | { state: "idle" }
  | { state: "loading"; term: string }
  | { state: "done"; term: string; ranked: string[] }
  | { state: "failed"; term: string };

/**
 * The text the picker searches for when it opens with `text`: nothing when
 * the text is blank or already names an identity, which is used as is.
 */
export function searchTerm(text: string, invite: boolean): string | null {
  const term = text.trim();
  return term && directProfileTarget(term, invite) === null ? term : null;
}

/**
 * The members of this chat that `query` finds, best match first: by display
 * name, NIP-05 or name, tolerating a wrong character in longer ones, or by
 * npub or hex key. `profiles` holds their kind 0 profiles; a member without
 * one is found only by key. An empty query matches everyone, in member order.
 */
export function memberMatches(
  members: readonly string[],
  profiles: ReadonlyMap<string, Profile>,
  query: string,
): string[] {
  return searchMembers(indexMembers(members, profiles), query);
}

/**
 * The picker's rows, each person once.
 *
 * For a mention, the members who match come first, in the order they were
 * found, then everyone the ranking service listed that isn't among them, in
 * rank order.
 *
 * For an invite the rows are arranged by what can be done with them. People
 * to invite come first, in rank order. Members of the chat, who can't be
 * invited again, sit at the end: those who match, then those the service
 * listed.
 */
export function mergeCandidates(options: {
  ranked: readonly string[];
  matches: readonly string[];
  members: readonly string[];
  /** True when inviting, which puts people already in the chat last. */
  invite: boolean;
}): ProfileCandidate[] {
  const inChat = new Set(options.members);
  const seen = new Set<string>();
  const candidates: ProfileCandidate[] = [];
  // A block lists people from `pubkeys` who are (`true`) or aren't (`false`)
  // in the chat, or either way (`null`), skipping anyone already listed.
  const blocks: [CandidateSource, readonly string[], boolean | null][] =
    options.invite
      ? [
          ["ranked", options.ranked, false],
          ["member", options.matches, true],
          ["ranked", options.ranked, true],
        ]
      : [
          ["member", options.matches, true],
          ["ranked", options.ranked, null],
        ];
  for (const [source, pubkeys, member] of blocks) {
    for (const pubkey of pubkeys) {
      if (seen.has(pubkey)) continue;
      if (member !== null && inChat.has(pubkey) !== member) continue;
      seen.add(pubkey);
      candidates.push({ pubkey, source, member: inChat.has(pubkey) });
    }
  }
  return candidates;
}

/** What pressing Enter in the picker does. */
export type PickerSubmit =
  | { type: "choose"; target: string }
  | { type: "search"; term: string }
  /** Enter on someone already in the chat, when inviting. */
  | { type: "in-chat"; pubkey: string };

/**
 * Enter acts on what is on screen. A typed identity is used as is. Text that
 * hasn't been searched for is searched for. Otherwise the highlighted
 * candidate is chosen: a hex pubkey, or a NIP-05 identifier when inviting.
 * Someone already in the chat is never chosen for an invite.
 */
export function pickerSubmit(options: {
  text: string;
  invite: boolean;
  candidates: readonly ProfileCandidate[];
  /** The highlighted row. */
  index: number;
  /** True when ranked search is on, so a new name is worth searching for. */
  searchable: boolean;
  /** True when the current text is what was last searched for. */
  searched: boolean;
}): PickerSubmit | null {
  const text = options.text.trim();
  const direct = directProfileTarget(text, options.invite);
  if (direct !== null) return { type: "choose", target: direct };
  if (options.searchable && text && !options.searched) {
    return { type: "search", term: text };
  }
  const last = options.candidates.length - 1;
  const candidate =
    options.candidates[Math.max(0, Math.min(options.index, last))];
  if (!candidate) return null;
  return options.invite && candidate.member
    ? { type: "in-chat", pubkey: candidate.pubkey }
    : { type: "choose", target: candidate.pubkey };
}

/**
 * What the picker says about ranked search: whether it is off, running,
 * done, or couldn't reach the service, and what Enter will do next.
 */
export function searchStatus(options: {
  /** The service's address, or "" while ranked search is off. */
  providerUrl: string;
  search: Search;
  /** The text currently typed. */
  term: string;
}): { text: string; error?: boolean } {
  const { providerUrl, search, term } = options;
  if (!providerUrl) {
    return { text: "Ranked search is off. /ranking turns it on." };
  }
  // Results only describe the text they were found for.
  if (search.state === "idle" || search.term !== term) {
    return { text: term ? "Press enter to search" : "Type a name to search" };
  }
  switch (search.state) {
    case "loading":
      return { text: "Searching…" };
    case "done":
      return {
        text: search.ranked.length
          ? `${search.ranked.length} ranked result${search.ranked.length === 1 ? "" : "s"}`
          : "No ranked matches",
      };
    case "failed":
      return {
        text: "Couldn't reach the search service. Pick a member or type a key.",
        error: true,
      };
  }
}
