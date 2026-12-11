import type { Profile } from "applesauce-common/casts";
import { npubEncode } from "applesauce-core/helpers/pointers";
import Fuse, {
  type FuseOptionKey,
  type FuseResult,
  type IFuseOptions,
} from "fuse.js";

import { profileField, type ProfileField } from "./profile-fields.js";

/** A member of the chat with the text their kind 0 profile gives them. */
interface MemberRecord {
  pubkey: string;
  /** The npub without its constant `npub1` prefix, which every member shares. */
  npub: string;
  name?: string;
  displayName?: string;
  nip05?: string;
}

const KEYS: FuseOptionKey<MemberRecord>[] = [
  { name: "displayName", weight: 1 },
  { name: "name", weight: 0.9 },
  { name: "nip05", weight: 0.6 },
  // The keys find a member who has no usable profile, or one whose key was pasted.
  { name: "npub", weight: 0.3 },
  { name: "pubkey", weight: 0.3 },
];

const OPTIONS: IFuseOptions<MemberRecord> = {
  keys: KEYS,
  // Fuse's typo budget is errors over the term's length, per field. At 0.3 a
  // term of four or more characters tolerates one wrong character; a shorter
  // term has to match exactly.
  threshold: 0.3,
  // Names are short, so a match is as good anywhere in one.
  ignoreLocation: true,
  ignoreDiacritics: true,
  minMatchCharLength: 1,
  // A constructor option only: search() takes nothing but `limit`. It tells
  // which field matched, which is how key-only matches are recognised.
  includeMatches: true,
};

/** Shorter than this a term can only match by key, and every key starts alike. */
const MIN_KEY_TERM = 4;
const KEY_FIELDS = new Set(["npub", "pubkey"]);

/** How many members one search lists at most. */
const RESULT_LIMIT = 50;

/**
 * A search over the members of a chat: by display name, name, NIP-05, npub or
 * hex key. `profiles` holds their kind 0 profiles; a member without one can
 * be found only by key. Build it again when either changes.
 */
export function indexMembers(
  members: readonly string[],
  profiles: ReadonlyMap<string, Profile>,
): Fuse<MemberRecord> {
  return new Fuse(
    members.map((pubkey): MemberRecord => {
      // Each field is read as text or not at all: a member's profile is
      // untrusted, and can be filled in wrongly.
      const text = (field: ProfileField) =>
        profileField(profiles.get(pubkey), field).trim();
      const name = text("name");
      return {
        pubkey,
        npub: npubEncode(pubkey).slice(5),
        name: name || undefined,
        displayName:
          text("display_name") || text("displayName") || name || undefined,
        nip05: text("nip05") || undefined,
      };
    }),
    OPTIONS,
  );
}

/**
 * `query` as the index stores it: lower case, without a leading `nostr:` or
 * `npub1`, so `nostr:npub1abc…` finds the same member as `abc…`.
 */
export function normalizeMemberQuery(query: string): string {
  return query
    .trim()
    .toLowerCase()
    .replace(/^nostr:/, "")
    .replace(/^npub1/, "");
}

/**
 * The pubkeys of the members `query` finds, best match first, tolerating one
 * wrong character in a name of four or more. A name or NIP-05 that starts with
 * the query outranks an equally close match further inside one, since people
 * type names from the start.
 *
 * An empty query lists every member, in member order. A query that names only
 * a key has to be long enough to tell members apart; shorter ones list nobody,
 * as does a query that is only `npub1` or `nostr:`.
 */
export function searchMembers(
  index: Fuse<MemberRecord>,
  query: string,
): string[] {
  if (!query.trim()) return index.getIndex().docs.map(({ pubkey }) => pubkey);
  const term = normalizeMemberQuery(query);
  if (!term) return [];
  const results = index.search(term, { limit: RESULT_LIMIT });
  const matchesFromStart = (result: FuseResult<MemberRecord>) =>
    result.matches?.some(
      ({ indices, key }) => !KEY_FIELDS.has(key ?? "") && indices[0]?.[0] === 0,
    );
  // Fuse's heap keeps its best results by score alone, so re-rank after it.
  return [
    ...results.filter(matchesFromStart),
    ...results.filter((result) => !matchesFromStart(result)),
  ]
    .filter(
      (result) =>
        term.length >= MIN_KEY_TERM ||
        (result.matches ?? []).some(({ key }) => !KEY_FIELDS.has(key ?? "")),
    )
    .map(({ item }) => item.pubkey);
}
