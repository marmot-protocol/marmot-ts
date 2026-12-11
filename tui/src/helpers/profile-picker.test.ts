import { describe, expect, test } from "bun:test";
import { PrivateKeyAccount } from "applesauce-accounts/accounts";
import { Profile, castEvent } from "applesauce-common/casts";
import { EventStore } from "applesauce-core/event-store";
import { npubEncode } from "applesauce-core/helpers/pointers";

import { npubShort } from "../marmot/format.js";
import {
  cleanText,
  mergeCandidates,
  memberMatches,
  mentionLabel,
  pickerSubmit,
  profileLabel,
  profileName,
  searchTerm,
  searchStatus,
  type ProfileCandidate,
} from "./profile-picker.js";

const ME = "11".repeat(32);
const ALICE = "a2".repeat(32);
const BOB = "b3".repeat(32);
const MAX = "4c".repeat(32);
const GIGI = "5d".repeat(32);
const SERVICE = "https://ranking.example.com";

/**
 * A kind 0 whose content is `content`, as the search and the labels read it:
 * from the parsed content, never through the cast's getters.
 */
const profile = (content: unknown) => ({ metadata: content }) as Profile;

const profiles = new Map<string, Profile>([
  [
    ALICE,
    profile({
      name: "alice",
      display_name: "Alice Ames",
      nip05: "alice@example.com",
    }),
  ],
  [BOB, profile({ name: "bob" })],
]);
const members = [ME, ALICE, BOB];

describe("searchTerm", () => {
  test("is the trimmed query, unless it is blank or already an identity", () => {
    expect(searchTerm(" max ", false)).toBe("max");
    expect(searchTerm("", false)).toBeNull();
    expect(searchTerm("   ", false)).toBeNull();
    expect(searchTerm(npubEncode(MAX), false)).toBeNull();
    expect(searchTerm(MAX, false)).toBeNull();
    expect(searchTerm("max@example.com", true)).toBeNull();
  });
});

describe("memberMatches", () => {
  test("finds members by display name, name, NIP-05 or key, in either case", () => {
    const by = (query: string) => memberMatches(members, profiles, query);

    expect(by("ALICE")).toEqual([ALICE]);
    expect(by("ames")).toEqual([ALICE]);
    expect(by("example.com")).toEqual([ALICE]);
    expect(by("bob")).toEqual([BOB]);
    expect(by(npubEncode(BOB).slice(0, 20))).toEqual([BOB]);
    expect(by(ME.slice(0, 16))).toEqual([ME]);
    expect(by("no one")).toEqual([]);
  });

  test("an empty query lists every member, in member order", () => {
    expect(memberMatches(members, profiles, "")).toEqual(members);
    expect(memberMatches([], profiles, "")).toEqual([]);
  });

  test("a member whose profile hasn't arrived is found only by key", () => {
    const pending = new Map<string, Profile>();

    expect(memberMatches(members, pending, "alice")).toEqual([]);
    expect(memberMatches(members, pending, ALICE)).toEqual([ALICE]);
  });
});

describe("mergeCandidates", () => {
  test("for a mention, members who match come first, then ranked people not among them", () => {
    const candidates = mergeCandidates({
      ranked: [GIGI, MAX],
      matches: [ALICE, BOB],
      members,
      invite: false,
    });

    expect(candidates).toEqual([
      { pubkey: ALICE, source: "member", member: true },
      { pubkey: BOB, source: "member", member: true },
      { pubkey: GIGI, source: "ranked", member: false },
      { pubkey: MAX, source: "ranked", member: false },
    ]);
  });

  test("for a mention, someone both ranked and a member is listed once, with the members", () => {
    const candidates = mergeCandidates({
      ranked: [MAX, ALICE],
      matches: [ALICE],
      members,
      invite: false,
    });

    expect(candidates).toEqual([
      { pubkey: ALICE, source: "member", member: true },
      { pubkey: MAX, source: "ranked", member: false },
    ]);
  });

  test("for a mention, a member the service ranked but who didn't match is still marked", () => {
    const candidates = mergeCandidates({
      ranked: [MAX, ALICE],
      matches: [BOB],
      members,
      invite: false,
    });

    expect(candidates.map(({ pubkey, member }) => [pubkey, member])).toEqual([
      [BOB, true],
      [MAX, false],
      [ALICE, true],
    ]);
  });

  test("for an invite, people to invite come first in rank order and members sit at the end", () => {
    const candidates = mergeCandidates({
      ranked: [GIGI, ALICE, MAX],
      matches: [BOB, ALICE],
      members,
      invite: true,
    });

    expect(candidates).toEqual([
      { pubkey: GIGI, source: "ranked", member: false },
      { pubkey: MAX, source: "ranked", member: false },
      { pubkey: BOB, source: "member", member: true },
      { pubkey: ALICE, source: "member", member: true },
    ]);
  });

  test("for an invite, a member the service ranked but who didn't match is still listed last", () => {
    const candidates = mergeCandidates({
      ranked: [GIGI, ALICE],
      matches: [],
      members,
      invite: true,
    });

    expect(
      candidates.map(({ pubkey, source, member }) => [pubkey, source, member]),
    ).toEqual([
      [GIGI, "ranked", false],
      [ALICE, "ranked", true],
    ]);
  });
});

describe("pickerSubmit", () => {
  // For a mention: the member first, then the ranked people.
  const candidates: ProfileCandidate[] = mergeCandidates({
    ranked: [GIGI, MAX],
    matches: [ALICE],
    members,
    invite: false,
  });
  const submit = (overrides: Partial<Parameters<typeof pickerSubmit>[0]>) =>
    pickerSubmit({
      text: "gigi",
      invite: false,
      candidates,
      index: 0,
      searchable: true,
      searched: true,
      ...overrides,
    });

  test("uses a typed key as is, whatever else is on screen", () => {
    expect(submit({ text: npubEncode(BOB) })).toEqual({
      type: "choose",
      target: BOB,
    });
    expect(submit({ text: MAX, index: 2 })).toEqual({
      type: "choose",
      target: MAX,
    });
  });

  test("takes a NIP-05 identifier only when inviting", () => {
    expect(submit({ text: "bob@example.com", invite: true })).toEqual({
      type: "choose",
      target: "bob@example.com",
    });
    // Otherwise the highlighted member is mentioned.
    expect(submit({ text: "bob@example.com", invite: false })).toEqual({
      type: "choose",
      target: ALICE,
    });
  });

  test("searches for text that hasn't been searched for yet", () => {
    expect(submit({ text: " max ", searched: false })).toEqual({
      type: "search",
      term: "max",
    });
  });

  test("doesn't search when ranked search is off, or the text is blank", () => {
    expect(submit({ text: "max", searchable: false })).toEqual({
      type: "choose",
      target: ALICE,
    });
    expect(submit({ text: "" })).toEqual({ type: "choose", target: ALICE });
  });

  test("chooses the highlighted candidate once the text has been searched", () => {
    expect(submit({ index: 1 })).toEqual({ type: "choose", target: GIGI });
    expect(submit({ index: 2 })).toEqual({ type: "choose", target: MAX });
    // An index past the end is the last candidate.
    expect(submit({ index: 99 })).toEqual({ type: "choose", target: MAX });
  });

  test("does nothing when there is nobody to choose", () => {
    expect(submit({ candidates: [], searchable: false })).toBeNull();
  });

  test("when inviting, never chooses someone already in the chat", () => {
    const inviting: ProfileCandidate[] = mergeCandidates({
      ranked: [GIGI, MAX],
      matches: [ALICE],
      members,
      invite: true,
    });

    expect(submit({ invite: true, candidates: inviting, index: 2 })).toEqual({
      type: "in-chat",
      pubkey: ALICE,
    });
    // A typed key is left to the invite, which says they are already in.
    expect(
      submit({ invite: true, candidates: inviting, text: npubEncode(ALICE) }),
    ).toEqual({ type: "choose", target: ALICE });
  });
});

describe("searchStatus", () => {
  const status = (
    search: Parameters<typeof searchStatus>[0]["search"],
    term = "max",
    providerUrl = SERVICE,
  ) => searchStatus({ providerUrl, search, term });

  test("says ranked search is off, whatever was searched before", () => {
    expect(
      status({ state: "done", term: "max", ranked: [] }, "max", ""),
    ).toEqual({ text: "Ranked search is off. /ranking turns it on." });
  });

  test("asks for a search until the typed text is the searched text", () => {
    expect(status({ state: "idle" })).toEqual({
      text: "Press enter to search",
    });
    expect(status({ state: "idle" }, "")).toEqual({
      text: "Type a name to search",
    });
    // Results for another name aren't claimed for this one.
    expect(status({ state: "done", term: "gigi", ranked: [GIGI] })).toEqual({
      text: "Press enter to search",
    });
  });

  test("describes a running, finished and failed search", () => {
    expect(status({ state: "loading", term: "max" })).toEqual({
      text: "Searching…",
    });
    expect(status({ state: "done", term: "max", ranked: [GIGI, MAX] })).toEqual(
      { text: "2 ranked results" },
    );
    expect(status({ state: "done", term: "max", ranked: [GIGI] })).toEqual({
      text: "1 ranked result",
    });
    expect(status({ state: "done", term: "max", ranked: [] })).toEqual({
      text: "No ranked matches",
    });
    expect(status({ state: "failed", term: "max" })).toEqual({
      text: "Couldn't reach the search service. Pick a member or type a key.",
      error: true,
    });
  });
});

describe("cleanText", () => {
  test("keeps one plain line: no line breaks, control or formatting characters", () => {
    expect(cleanText("  Alice\n\t Ames \u001b[31m ")).toBe("Alice Ames [31m");
    expect(cleanText("a\u202eb")).toBe("ab");
    expect(cleanText("a\u200bb")).toBe("ab");
  });

  test("cuts long text without splitting a character in two", () => {
    expect(cleanText("x".repeat(40), 5)).toBe("xxxx…");
    expect(cleanText("😀".repeat(4), 3)).toBe("😀😀…");
    expect(cleanText("short", 5)).toBe("short");
  });
});

/** A person whose kind 0 tests have Applesauce build for them. */
const signer = PrivateKeyAccount.fromKey("0b".repeat(32));
const KEY = await signer.signer.getPublicKey();

/**
 * The profile Applesauce makes of a kind 0 with `content`, exactly as the
 * app gets it from the store.
 */
async function castProfile(content: string): Promise<Profile> {
  const store = new EventStore();
  await store.add(
    await signer.signer.signEvent({
      kind: 0,
      created_at: 1,
      tags: [],
      content,
    }),
  );
  return castEvent(store.getReplaceable(0, KEY)!, Profile, store);
}

/** Values a profile's field can hold that aren't text. */
const NOT_TEXT = [123, true, {}, [], null];

describe("profileLabel", () => {
  test("names a person by NIP-05, else by name, else by a short npub", () => {
    expect(
      profileLabel(
        profile({
          display_name: "Alice Ames",
          nip05: "alice@example.com",
        }),
        ALICE,
      ),
    ).toBe("alice@example.com");
    expect(
      profileLabel(profile({ name: "bob", display_name: "Bob" }), ALICE),
    ).toBe("Bob");
    expect(profileLabel(undefined, ALICE)).toBe(npubShort(ALICE));
  });

  test("ignores a NIP-05 that isn't shaped like one", () => {
    expect(
      profileLabel(
        profile({ name: "Mallory", nip05: "https://mallory.example" }),
        ALICE,
      ),
    ).toBe("Mallory");
    expect(profileLabel(profile({ nip05: "no at sign" }), ALICE)).toBe(
      npubShort(ALICE),
    );
  });

  test("cleans and cuts what it shows", () => {
    expect(profileLabel(profile({ name: "Ad\u001b[31dmin" }), ALICE)).toBe(
      "Ad[31dmin",
    );
    expect(profileLabel(profile({ display_name: "n".repeat(40) }), ALICE)).toBe(
      `${"n".repeat(31)}…`,
    );
  });

  test("a NIP-05 that isn't text is skipped", async () => {
    // Left as it was written by Applesauce, so there for the reading.
    for (const nip05 of [0, false, null]) {
      expect(
        profileLabel(await castProfile(JSON.stringify({ nip05 })), KEY),
      ).toBe(npubShort(KEY));
      expect(
        profileLabel(
          await castProfile(JSON.stringify({ nip05, name: "Max" })),
          KEY,
        ),
      ).toBe("Max");
    }
    // The others Applesauce turns into text first. Only one that then reads
    // like a NIP-05 counts.
    expect(
      profileLabel(
        await castProfile(JSON.stringify({ nip05: ["max@payne.io"] })),
        KEY,
      ),
    ).toBe("max@payne.io");
    for (const nip05 of [123, true, {}, ["max@payne.io", "x y"]]) {
      expect(
        profileLabel(
          await castProfile(JSON.stringify({ nip05, name: "Max" })),
          KEY,
        ),
      ).toBe("Max");
      expect(
        profileLabel(await castProfile(JSON.stringify({ nip05 })), KEY),
      ).toBe(npubShort(KEY));
    }
  });

  test("a display name that isn't text is skipped", async () => {
    for (const display_name of [...NOT_TEXT, "", "   "]) {
      expect(profileLabel(profile({ display_name, name: "Max" }), ALICE)).toBe(
        "Max",
      );
      expect(
        profileLabel(profile({ display_name, nip05: "max@payne.io" }), ALICE),
      ).toBe("max@payne.io");
      expect(profileLabel(profile({ display_name }), ALICE)).toBe(
        npubShort(ALICE),
      );
    }
    // So in a profile Applesauce built.
    expect(
      profileLabel(
        await castProfile(JSON.stringify({ display_name: 123, name: "Max" })),
        KEY,
      ),
    ).toBe("Max");
    expect(
      profileLabel(
        await castProfile(JSON.stringify({ display_name: 123 })),
        KEY,
      ),
    ).toBe(npubShort(KEY));
  });

  test("a name that isn't text is skipped", async () => {
    for (const name of NOT_TEXT) {
      expect(profileLabel(profile({ name }), ALICE)).toBe(npubShort(ALICE));
      expect(profileLabel(profile({ name, display_name: "Max" }), ALICE)).toBe(
        "Max",
      );
      expect(
        profileLabel(profile({ name, nip05: "max@payne.io" }), ALICE),
      ).toBe("max@payne.io");
    }
    expect(
      profileLabel(await castProfile(JSON.stringify({ name: 123 })), KEY),
    ).toBe(npubShort(KEY));
  });

  test("a profile whose content isn't an object names by npub", async () => {
    for (const content of ["5", '"bob"', "true", "[1,2]"]) {
      const profile = await castProfile(content);
      expect(profileLabel(profile, KEY)).toBe(npubShort(KEY));
    }
  });
});

describe("profileName", () => {
  test("is the display name, else the name, else nothing", () => {
    expect(
      profileName(profile({ display_name: "Alice Ames", name: "alice" })),
    ).toBe("Alice Ames");
    expect(profileName(profile({ name: "alice" }))).toBe("alice");
    // The fields' older spellings count too, after the current ones.
    expect(profileName(profile({ displayName: "Al" }))).toBe("Al");
    expect(profileName(profile({ username: "al" }))).toBe("al");
    expect(profileName(profile({ name: "alice", username: "al" }))).toBe(
      "alice",
    );
    expect(profileName(profile({ username: 123 }))).toBe("");
    expect(profileName(profile({}))).toBe("");
    expect(profileName(undefined)).toBe("");
  });

  test("a display name that isn't text is skipped", () => {
    for (const display_name of [...NOT_TEXT, "", "   ", "\n"]) {
      expect(profileName(profile({ display_name }))).toBe("");
      expect(profileName(profile({ display_name, name: "alice" }))).toBe(
        "alice",
      );
    }
  });

  test("a name that isn't text is skipped", () => {
    for (const name of [...NOT_TEXT, "", " "]) {
      expect(profileName(profile({ name }))).toBe("");
      expect(profileName(profile({ name, display_name: "Alice" }))).toBe(
        "Alice",
      );
    }
  });

  test("says nothing for a profile whose content isn't an object", async () => {
    for (const content of ["5", '"bob"', "true", "[1,2]"])
      expect(profileName(await castProfile(content))).toBe("");
  });

  test("shows a name as one clean line, like the other labels", () => {
    expect(
      profileName(profile({ display_name: "  Alice\n\tAmes \u001b[31m" })),
    ).toBe("Alice Ames [31m");
    expect(profileName(profile({ name: " a  alice " }))).toBe("a alice");
    expect(profileName(profile({ display_name: "n".repeat(40) }))).toBe(
      `${"n".repeat(31)}…`,
    );
  });
});

describe("mentionLabel", () => {
  test("names a person by display name, else by name, else by a short npub", () => {
    expect(
      mentionLabel(
        profile({
          display_name: "Max Payne",
          name: "max",
          nip05: "max@payne.io",
        }),
        MAX,
      ),
    ).toBe("Max Payne");
    expect(mentionLabel(profile({ name: "max" }), MAX)).toBe("max");
    expect(mentionLabel(profile({ nip05: "max@payne.io" }), MAX)).toBe(
      npubShort(MAX),
    );
    expect(mentionLabel(profile({}), MAX)).toBe(npubShort(MAX));
    expect(mentionLabel(undefined, MAX)).toBe(npubShort(MAX));
  });

  test("never uses a NIP-05, where the picker's label starts with one", () => {
    const max = profile({
      name: "max",
      display_name: "Max Payne",
      nip05: "max@payne.io",
    });
    expect(profileLabel(max, MAX)).toBe("max@payne.io");
    expect(mentionLabel(max, MAX)).toBe("Max Payne");
  });

  test("reads the older spellings of the name fields, after the current ones", () => {
    expect(mentionLabel(profile({ displayName: "Max" }), MAX)).toBe("Max");
    expect(mentionLabel(profile({ username: "max" }), MAX)).toBe("max");
    expect(
      mentionLabel(
        profile({
          display_name: "Max Payne",
          displayName: "Max",
          name: "max",
          username: "mx",
        }),
        MAX,
      ),
    ).toBe("Max Payne");
    expect(
      mentionLabel(profile({ displayName: "Max", username: "mx" }), MAX),
    ).toBe("Max");
  });

  test("falls down the chain past a field that isn't text", async () => {
    expect(
      mentionLabel(
        await castProfile(JSON.stringify({ display_name: 123, name: "Max" })),
        KEY,
      ),
    ).toBe("Max");
    expect(
      mentionLabel(
        await castProfile(JSON.stringify({ display_name: 123 })),
        KEY,
      ),
    ).toBe(npubShort(KEY));
    expect(
      mentionLabel(await castProfile(JSON.stringify({ name: {} })), KEY),
    ).toBe(npubShort(KEY));
    expect(mentionLabel(await castProfile("5"), KEY)).toBe(npubShort(KEY));
  });

  test("cleans and cuts what it shows", () => {
    expect(mentionLabel(profile({ display_name: "  Max\nPayne " }), MAX)).toBe(
      "Max Payne",
    );
    expect(mentionLabel(profile({ name: "m".repeat(40) }), MAX)).toBe(
      `${"m".repeat(31)}…`,
    );
  });
});
