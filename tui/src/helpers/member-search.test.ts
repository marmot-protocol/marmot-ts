import { describe, expect, test } from "bun:test";
import { PrivateKeyAccount } from "applesauce-accounts/accounts";
import type { Profile } from "applesauce-common/casts";
import { npubEncode } from "applesauce-core/helpers/pointers";

import { normalizeMemberQuery } from "./member-search.js";
import { memberMatches } from "./profile-picker.js";

/**
 * Members' pubkeys. They come from real secret keys so that, as in a chat,
 * no two are alike in their first characters. Me has no profile.
 */
const [ME, ALICE, JOHN, JOJO, JIM, NATALIA, ZOE, BOB1, BOB2] =
  await Promise.all(
    ["01", "02", "03", "04", "05", "06", "07", "08", "09"].map((byte) =>
      PrivateKeyAccount.fromKey(byte.repeat(32)).signer.getPublicKey(),
    ),
  );
const members = [ME, ALICE, JOHN, JOJO, JIM, NATALIA, ZOE];

/**
 * A kind 0 whose content is `content`, as the search and the labels read it:
 * from the parsed content, never through the cast's getters.
 */
const profile = (content: unknown) => ({ metadata: content }) as Profile;

const profiles = new Map<string, Profile>([
  [ALICE, profile({ display_name: "Alice", nip05: "alice@example.com" })],
  [JOHN, profile({ name: "john", display_name: "John Smith" })],
  [JOJO, profile({ name: "jojo", display_name: "Jojo" })],
  [JIM, profile({ name: "jim", display_name: "Jim" })],
  [NATALIA, profile({ name: "natalia", display_name: "Natalia" })],
  [ZOE, profile({ name: "zoe", display_name: "Zoë" })],
]);

/** Who `query` finds, best first, among `members`. */
const find = (query: string, who: readonly string[] = members) =>
  memberMatches(who, profiles, query);

describe("memberMatches", () => {
  test("lists the best matches first", () => {
    // A shorter name that starts with the term beats a longer one containing it.
    expect(find("jo")).toEqual([JOJO, JOHN]);
    // An exact match beats a close one, wherever it sits.
    expect(find("nat")[0]).toBe(NATALIA);
  });

  test("a typo at the start of a name still finds it ahead of a close match inside another", () => {
    // "alis" is "Alice" with its last letter wrong, and one letter from the
    // "alia" inside "Natalia". Fuse scores both as one error; the match that
    // begins the name wins.
    expect(find("alis")).toEqual([ALICE, NATALIA]);
  });

  test("tolerates one wrong character in a name of four or more letters", () => {
    expect(find("jimm")).toEqual([JIM]);
    expect(find("johny")).toEqual([JOHN]);
  });

  test("a shorter name has to match exactly", () => {
    expect(find("jim")).toEqual([JIM]);
    // One wrong character in three is a different name.
    expect(find("jmi")).toEqual([]);
  });

  test("ignores accents and letter case", () => {
    expect(find("zoe")).toEqual([ZOE]);
    expect(find("NATALIA")).toEqual([NATALIA]);
  });

  test("finds a member by NIP-05, whole or in part", () => {
    expect(find("alice@example.com")).toEqual([ALICE]);
    expect(find("example.com")).toEqual([ALICE]);
  });

  test("finds a member by npub or hex key, with or without a prefix", () => {
    const npub = npubEncode(ALICE);
    expect(find(npub)).toEqual([ALICE]);
    expect(find(`nostr:${npub}`)).toEqual([ALICE]);
    expect(find(`NOSTR:${npub.toUpperCase()}`)).toEqual([ALICE]);
    expect(find(ALICE)).toEqual([ALICE]);
    expect(find(ALICE.slice(0, 8))).toEqual([ALICE]);
    expect(find(npub.slice(0, 12))).toEqual([ALICE]);
  });

  test("a key fragment too short to tell members apart finds nobody", () => {
    // Every npub starts "npub1" and many hex keys share their first digits.
    expect(find("npub")).toEqual([]);
    expect(find("npub1")).toEqual([]);
    expect(find("nostr:")).toEqual([]);
    // A letter of the alphabet alone finds members by name, not by key.
    expect(find("a")).not.toContain(ME);
    expect(find("a")).toContain(ALICE);
  });

  test("a member with no profile is found only by key", () => {
    expect(find("me")).toEqual([]);
    expect(find(ME.slice(0, 12))).toEqual([ME]);
  });

  test("members who share a NIP-05 are both found", () => {
    const twins = new Map<string, Profile>([
      ...profiles,
      [BOB1, profile({ nip05: "bob@twins.example" })],
      [BOB2, profile({ nip05: "bob@twins.example" })],
    ]);

    expect(
      memberMatches([...members, BOB1, BOB2], twins, "bob@twins.example"),
    ).toEqual([BOB1, BOB2]);
  });

  test("a NIP-05 on a domain other members use finds them too, after the exact match", () => {
    const twins = new Map<string, Profile>([
      ...profiles,
      [BOB1, profile({ nip05: "bob@example.com" })],
    ]);

    // "bob@example.com" and "alice@example.com" differ by three letters, which
    // is within the typo budget; the exact match still comes first.
    expect(memberMatches([...members, BOB1], twins, "bob@example.com")).toEqual(
      [BOB1, ALICE],
    );
  });

  test("follows a member's profile from one search to the next", () => {
    expect(find("cooper")).toEqual([]);

    profiles.set(ALICE, profile({ display_name: "Alice Cooper" }));

    expect(find("cooper")).toEqual([ALICE]);
    // The NIP-05 she no longer declares doesn't find her any more.
    expect(find("example.com")).toEqual([]);
  });
});

describe("normalizeMemberQuery", () => {
  test("is lower case without a leading nostr: or npub1", () => {
    expect(normalizeMemberQuery(" Nostr:NPUB1abc ")).toBe("abc");
    expect(normalizeMemberQuery("npub1")).toBe("");
    expect(normalizeMemberQuery("nostr:")).toBe("");
    expect(normalizeMemberQuery(" Bob ")).toBe("bob");
  });
});

describe("a member whose profile is filled in wrongly", () => {
  /** Who `query` finds when Alice's kind 0 says `content`. */
  const finds = (content: unknown, query: string) =>
    memberMatches([ALICE], new Map([[ALICE, profile(content)]]), query);

  test("is still found by the fields that are text", () => {
    expect(finds({ display_name: 123, name: "alice" }, "alice")).toEqual([
      ALICE,
    ]);
    expect(finds({ display_name: "Alice", name: 123 }, "alice")).toEqual([
      ALICE,
    ]);
    expect(
      finds({ display_name: "Alice", name: 123, nip05: false }, "alice"),
    ).toEqual([ALICE]);
  });

  test("is found only by key when nothing in it is text", () => {
    // An empty query lists every member; a name finds nobody. Nothing throws.
    for (const content of [
      { display_name: 123 },
      { name: 123 },
      { display_name: {}, name: [] },
      { display_name: true, nip05: 0 },
      5,
      "bob",
      true,
      [1, 2],
    ]) {
      expect(finds(content, "alice")).toEqual([]);
      expect(finds(content, "")).toEqual([ALICE]);
    }
  });

  test("isn't found through a NIP-05 that isn't text", () => {
    expect(finds({ nip05: 0, name: "alice" }, "example.com")).toEqual([]);
    expect(finds({ nip05: false }, "false")).toEqual([]);
  });
});
