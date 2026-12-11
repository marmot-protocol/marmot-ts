import { afterEach, describe, expect, test } from "bun:test";
import type { PrivateKeyAccount } from "applesauce-accounts/accounts";
import { npubEncode } from "applesauce-core/helpers/pointers";
import { deserializeApplicationData } from "@internet-privacy/marmot-ts";

import { ProfileSearch } from "../../helpers/profile-search.js";
import { npubShort } from "../../marmot/format.js";
import { kind0, live, type LiveApp } from "./live-app.js";
import {
  launch,
  people,
  rankingService,
  SERVICE,
  type TestApp,
} from "./test-app.js";

const [ME, ALICE, MAX, GIGI, BOB1, BOB2] = await Promise.all(
  [
    people.me,
    people.alice,
    people.max,
    people.gigi,
    people.bob1,
    people.bob2,
  ].map((who) => who.signer.getPublicKey()),
);

/** Alice is a member; Max declares a NIP-05; GiGi has no profile. */
const PROFILES = [
  { who: people.alice, content: { name: "alice", display_name: "Alice Ames" } },
  {
    who: people.max,
    content: { name: "max", display_name: "Max Payne", nip05: "max@payne.io" },
  },
];

const apps: TestApp[] = [];
const realApps: LiveApp[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const app of realApps.splice(0)) {
    app.controller.stop();
    await app.close();
  }
});

/** The app over the fake controller, with ranked search on unless `off`. */
async function start(
  options: {
    results?: Record<string, string[]>;
    profiles?: { who: PrivateKeyAccount; content: object }[];
    members?: PrivateKeyAccount[];
    off?: boolean;
  } = {},
) {
  const service = rankingService({ results: options.results });
  const search = new ProfileSearch({
    createClient: service.createClient,
    pubkey: ME,
    timeoutMs: 500,
  });
  if (!options.off) search.configure(SERVICE);
  const app = await launch({
    search,
    profiles: options.profiles ?? PROFILES,
    members: options.members,
  });
  apps.push(app);
  return { app, service };
}

/** The real app over the real controller, with Alice as "Alice Ames". */
async function startReal(options: { profiles?: typeof PROFILES } = {}) {
  const app = await live({
    profiles: options.profiles ?? [PROFILES[0]!],
  });
  realApps.push(app);
  return app;
}

/** The picker's rows, top to bottom: the lines that end in a row's badge. */
const rows = (frame: string) =>
  frame
    .split("\n")
    .filter((line) =>
      /\s{2}(?:member|ranked|in this chat)\s*│?\s*$/.test(line),
    );

/** Waits until `condition` holds: sending finishes after Enter returns. */
async function until(condition: () => boolean) {
  for (let i = 0; i < 200 && !condition(); i++) await Bun.sleep(2);
  expect(condition()).toBe(true);
}

describe("mentioning a member", () => {
  test("members who match come first, with the cursor on the first of them", async () => {
    const { app } = await start({ results: { alice: [GIGI] } });
    await app.type("hey @alice");
    await app.press.tab();

    const picker = await app.see("1 ranked result");
    expect(picker.indexOf("Alice Ames")).toBeLessThan(
      picker.indexOf(npubShort(GIGI)),
    );
    // The footer names the highlighted row.
    expect(picker).toContain(npubEncode(ALICE));
    expect(picker).not.toContain(npubEncode(GIGI));
    // Opening the picker asks for members' profiles to be refreshed.
    expect(app.refresh).toHaveBeenCalledWith([ME, ALICE]);

    await app.press.enter();
    const draft = await app.see(`hey nostr:${npubEncode(ALICE)}`);
    expect(draft).not.toContain("Mention someone");
    expect(app.lookup).not.toHaveBeenCalled();
    expect(app.invite).not.toHaveBeenCalled();
    expect(app.send).not.toHaveBeenCalled();

    await app.press.enter();
    expect(app.send).toHaveBeenCalledWith(
      `hey nostr:${npubEncode(ALICE)}`,
      undefined,
    );
    expect(app.lookup).not.toHaveBeenCalled();
  });

  test("someone both a member and ranked is listed once, with the members", async () => {
    const { app } = await start({ results: { alice: [MAX, ALICE] } });
    await app.type("hey @alice");
    await app.press.tab();

    const picker = await app.see("2 ranked results");
    expect(rows(picker)).toHaveLength(2);
    expect(picker.indexOf("Alice Ames")).toBeLessThan(
      picker.indexOf("max@payne.io"),
    );
  });

  test("/mention finds a member by name", async () => {
    const { app } = await start();
    await app.type("/mention ames");
    await app.press.enter();
    await app.see("Alice Ames");

    await app.press.enter();
    await app.see(`nostr:${npubEncode(ALICE)}`);
    expect(app.lookup).not.toHaveBeenCalled();
    expect(app.invite).not.toHaveBeenCalled();
  });

  test("a wrong character in a name still finds the member", async () => {
    const { app, service } = await start({ off: true });
    await app.type("hey @alis");
    await app.press.tab();
    await app.see("Alice Ames");

    await app.press.enter();
    await app.see(`hey nostr:${npubEncode(ALICE)}`);
    expect(service.calls).toEqual([]);
  });

  test("a member is found by NIP-05", async () => {
    const { app } = await start({
      off: true,
      profiles: [
        {
          who: people.alice,
          content: { display_name: "Alice Ames", nip05: "alice@example.com" },
        },
      ],
    });
    await app.type("hey @example");
    await app.press.tab();
    await app.see("alice@example.com");

    await app.press.enter();
    await app.see(`hey nostr:${npubEncode(ALICE)}`);
  });

  test("a member without a profile is found by the start of their npub", async () => {
    const { app } = await start({ off: true, profiles: [] });
    await app.type(`hey @${npubEncode(ALICE).slice(0, 20)}`);
    await app.press.tab();
    const picker = await app.see(npubShort(ALICE));
    expect(rows(picker)).toHaveLength(1);

    await app.press.enter();
    await app.see(`hey nostr:${npubEncode(ALICE)}`);
  });

  test("a member without a profile is found by the start of their hex key", async () => {
    const { app } = await start({ off: true, profiles: [] });
    await app.type(`hey @${ALICE.slice(0, 10)}`);
    await app.press.tab();
    const picker = await app.see(npubShort(ALICE));
    expect(rows(picker)).toHaveLength(1);

    await app.press.enter();
    await app.see(`hey nostr:${npubEncode(ALICE)}`);
  });

  test("members who share a NIP-05 are both listed, told apart by npub", async () => {
    const { app } = await start({
      off: true,
      members: [people.me, people.bob1, people.bob2],
      profiles: [
        { who: people.bob1, content: { nip05: "bob@example.com" } },
        { who: people.bob2, content: { nip05: "bob@example.com" } },
      ],
    });
    await app.type("hey @bob");
    await app.press.tab();

    const picker = await app.see("bob@example.com");
    expect(rows(picker)).toHaveLength(2);
    expect(picker).toContain(npubShort(BOB1, 16));
    expect(picker).toContain(npubShort(BOB2, 16));

    await app.press.enter();
    await app.see(`hey nostr:${npubEncode(BOB1)}`);
  });

  test("a member who changed their profile is found by the new name", async () => {
    const app = await startReal();
    await app.type("hey @cooper");
    await app.press.tab();
    await app.see("Ranked search is off");

    await app.eventStore.add(
      await kind0(people.alice, { display_name: "Alice Cooper" }, 2),
    );
    await app.see("Alice Cooper");

    await app.press.enter();
    await app.see(`hey nostr:${npubEncode(ALICE)}`);
  });
});

describe("inviting", () => {
  test("someone already in the chat is listed last, marked, and can't be chosen", async () => {
    const { app } = await start({ results: { alice: [GIGI] } });
    await app.type("/invite alice");
    await app.press.enter();

    const picker = await app.see("1 ranked result");
    expect(picker.indexOf(npubShort(GIGI))).toBeLessThan(
      picker.indexOf("Alice Ames"),
    );
    expect(picker).toMatch(/Alice Ames\s+in this chat/);
    expect(picker).not.toMatch(/Alice Ames\s+member/);
    // The cursor starts on someone who can be invited.
    expect(picker).toContain(npubEncode(GIGI));
    expect(picker).not.toContain(npubEncode(ALICE));

    await app.press.down();
    await app.see(npubEncode(ALICE));
    await app.press.enter();
    await app.see("Alice Ames is already in this chat.");
    expect(app.lookup).not.toHaveBeenCalled();
    expect(app.invite).not.toHaveBeenCalled();

    // The note goes away once the text changes.
    await app.type("s");
    expect(app.frame()).not.toContain("already in this chat");
  });

  test("when only members match, Enter says why and nothing is sent to invite", async () => {
    const { app } = await start({ off: true });
    await app.type("/invite ames");
    await app.press.enter();
    await app.see("Ranked search is off");

    await app.press.enter();
    await app.see("Alice Ames is already in this chat.");
    expect(app.lookup).not.toHaveBeenCalled();
    expect(app.invite).not.toHaveBeenCalled();

    await app.press.escape();
    expect(app.frame()).not.toContain("Who would you like to invite?");
  });
});

describe("the message a mention is sent in", () => {
  test("a mentioned member is tagged on the rumor, and nobody is invited", async () => {
    const app = await startReal();
    await app.type("hey @al");
    await app.press.tab();
    await app.see("Alice Ames");
    await app.press.enter();
    await app.see(`hey nostr:${npubEncode(ALICE)}`);

    await app.press.enter();
    await until(() => app.sent.length === 1);

    const rumor = deserializeApplicationData(app.sent[0]!);
    expect(rumor.pubkey).toBe(ME);
    expect(rumor.content).toBe(`hey nostr:${npubEncode(ALICE)}`);
    expect(rumor.tags).toEqual([["p", ALICE]]);
    // Mentioning is not inviting: no lookup, no NIP-05 resolution, no commit.
    expect(app.requests).toEqual([]);
    expect(app.identities).toEqual([]);
    expect(app.commits()).toBe(0);
    expect(
      app.controller.getSnapshot().groups[0]?.info.members.pubkeys,
    ).toEqual([ME, ALICE]);
  });

  test("/mention tags the rumor the same way", async () => {
    const app = await startReal();
    await app.type("/mention al");
    await app.press.enter();
    await app.see("Alice Ames");
    await app.press.enter();
    await app.see(`nostr:${npubEncode(ALICE)}`);

    await app.press.enter();
    await until(() => app.sent.length === 1);
    expect(deserializeApplicationData(app.sent[0]!).tags).toEqual([
      ["p", ALICE],
    ]);
    expect(app.requests).toEqual([]);
    expect(app.commits()).toBe(0);
  });

  test("mentioning someone outside the chat tags them without inviting", async () => {
    const app = await startReal();
    await app.type(`hey @${npubEncode(GIGI)}`);
    await app.press.tab();
    await app.press.enter();
    await app.see(`hey nostr:${npubEncode(GIGI)}`);

    await app.press.enter();
    await until(() => app.sent.length === 1);
    expect(deserializeApplicationData(app.sent[0]!).tags).toEqual([
      ["p", GIGI],
    ]);
    expect(app.requests).toEqual([]);
    expect(app.identities).toEqual([]);
    expect(app.commits()).toBe(0);
    expect(
      app.controller.getSnapshot().groups[0]?.info.members.pubkeys,
    ).toEqual([ME, ALICE]);
  });
});
