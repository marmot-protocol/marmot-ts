import { afterEach, describe, expect, test } from "bun:test";
import type { PrivateKeyAccount } from "applesauce-accounts/accounts";
import { npubEncode } from "applesauce-core/helpers/pointers";

import { ProfileSearch } from "../../helpers/profile-search.js";
import { npubShort } from "../../marmot/format.js";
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

/** Who the fake service ranks best for each name, best first. */
const RANKED = { max: [MAX, GIGI], gigi: [GIGI, MAX], twins: [BOB1, BOB2] };

/** Alice is a member; Max declares a NIP-05; GiGi has no profile. */
const PROFILES = [
  { who: people.alice, content: { name: "alice", display_name: "Alice Ames" } },
  {
    who: people.max,
    content: { name: "max", display_name: "Max Payne", nip05: "max@payne.io" },
  },
];

const apps: TestApp[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

/** The app, with ranked search on at `service` unless `off` is set. */
async function start(
  options: {
    service?: ReturnType<typeof rankingService>;
    profiles?: { who: PrivateKeyAccount; content: object }[];
    off?: boolean;
  } = {},
) {
  const service = options.service ?? rankingService({ results: RANKED });
  const search = new ProfileSearch({
    createClient: service.createClient,
    pubkey: ME,
    timeoutMs: 500,
  });
  if (!options.off) search.configure(SERVICE);
  const app = await launch({ search, profiles: options.profiles ?? PROFILES });
  apps.push(app);
  return { app, service, search };
}

/** The rows naming `label`, as lines of the screen. */
const rows = (frame: string, label: string) =>
  frame
    .split("\n")
    .filter((line) => line.includes(label) && line.includes("ranked"));

describe("/invite with a name", () => {
  for (const query of ["max", "gigi"]) {
    test(`/invite ${query} opens the picker with ranked people, best first`, async () => {
      const { app, service } = await start();
      await app.type(`/invite ${query}`);
      await app.press.enter();

      const frame = await app.see("2 ranked results");
      expect(frame).toContain("Invite to Friends");
      expect(frame).toContain("Who would you like to invite?");
      const label = (pubkey: string) =>
        pubkey === MAX ? "max@payne.io" : npubShort(pubkey);
      const [best, next] = RANKED[query as keyof typeof RANKED];
      expect(frame.indexOf(label(best!))).toBeLessThan(
        frame.indexOf(label(next!)),
      );
      expect(rows(frame, label(best!))).toHaveLength(1);
      expect(rows(frame, label(next!))).toHaveLength(1);
      expect(service.calls).toEqual([{ client: SERVICE, query }]);
      // Nothing is invited until a person is chosen and confirmed.
      expect(app.lookup).not.toHaveBeenCalled();
    });
  }

  test("a person with a NIP-05 is named by it, and one without by a short npub", async () => {
    const { app } = await start();
    await app.type("/invite max");
    await app.press.enter();

    const frame = await app.see("2 ranked results");
    expect(rows(frame, "max@payne.io")).toHaveLength(1);
    expect(rows(frame, npubShort(GIGI))).toHaveLength(1);
  });

  test("people who share a NIP-05 are both listed, told apart by npub", async () => {
    const { app } = await start({
      profiles: [
        { who: people.bob1, content: { nip05: "bob@example.com" } },
        { who: people.bob2, content: { nip05: "bob@example.com" } },
      ],
    });
    await app.type("/invite twins");
    await app.press.enter();

    const frame = await app.see("2 ranked results");
    expect(rows(frame, "bob@example.com")).toHaveLength(2);
    expect(frame).toContain(npubShort(BOB1, 16));
    expect(frame).toContain(npubShort(BOB2, 16));
  });

  test("profile text is shown without control characters", async () => {
    const { app } = await start({
      service: rankingService({ results: { bob: [BOB1] } }),
      profiles: [
        { who: people.bob1, content: { display_name: "Bob \u001b[2Jover" } },
      ],
    });
    await app.type("/invite bob");
    await app.press.enter();

    const frame = await app.see("1 ranked result");
    expect(rows(frame, "Bob [2Jover")).toHaveLength(1);
  });

  test("choosing a person goes on to the invite, which still asks for confirmation", async () => {
    const { app } = await start();
    await app.type("/invite max");
    await app.press.enter();

    // The best-ranked person is highlighted, with the full key in the footer.
    const top = await app.see("2 ranked results");
    expect(top).toContain(npubEncode(MAX));
    expect(top).not.toContain(npubEncode(GIGI));
    await app.press.down();
    const moved = await app.see(npubEncode(GIGI));
    expect(moved).not.toContain(npubEncode(MAX));
    await app.press.enter();

    expect(app.lookup).toHaveBeenCalledTimes(1);
    expect(app.lookup).toHaveBeenCalledWith(GIGI, expect.any(Function));
    await app.see("to Friends?");
    expect(app.invite).not.toHaveBeenCalled();

    await app.press.enter();
    expect(app.invite).toHaveBeenCalledTimes(1);
  });

  test("Esc in the picker leaves nothing changed", async () => {
    const { app } = await start();
    await app.type("/invite max");
    await app.press.enter();
    await app.see("2 ranked results");

    await app.press.escape();
    expect(app.lookup).not.toHaveBeenCalled();
    expect(app.invite).not.toHaveBeenCalled();
    expect(app.frame()).not.toContain("Who would you like to invite?");
    // The app carries on as before.
    await app.type("/invite gigi");
    await app.press.enter();
    await app.see("2 ranked results");
  });

  test("Esc at the confirmation doesn't invite", async () => {
    const { app } = await start();
    await app.type("/invite gigi");
    await app.press.enter();
    await app.see("2 ranked results");
    await app.press.enter();
    await app.see("to Friends?");

    await app.press.escape();
    expect(app.invite).not.toHaveBeenCalled();
  });
});

describe("typed identities", () => {
  test("/invite with an npub goes straight to the invite", async () => {
    const { app, service } = await start();
    await app.type(`/invite ${npubEncode(GIGI)}`);
    await app.press.enter();

    await app.see("to Friends?");
    expect(service.calls).toEqual([]);
    expect(app.lookup).toHaveBeenCalledWith(GIGI, expect.any(Function));
  });

  test("/invite with name@domain goes straight to the invite", async () => {
    const { app, service } = await start();
    await app.type("/invite bob@example.com");
    await app.press.enter();

    await app.see("to Friends?");
    expect(service.calls).toEqual([]);
    expect(app.lookup).toHaveBeenCalledWith(
      "bob@example.com",
      expect.any(Function),
    );
  });

  test("/invite alone opens the picker, where a typed key still works", async () => {
    const { app, service } = await start({ off: true });
    await app.type("/invite");
    await app.press.enter();
    const open = await app.see("Who would you like to invite?");
    expect(open).toContain("Ranked search is off");

    await app.type(npubEncode(GIGI));
    await app.press.enter();
    await app.see("to Friends?");
    expect(service.calls).toEqual([]);
    expect(app.lookup).toHaveBeenCalledWith(GIGI, expect.any(Function));
  });
});

describe("when the service can't be reached", () => {
  test("members are listed as already in the chat, and typed keys still work", async () => {
    const { app } = await start({
      service: rankingService({ unreachable: true }),
    });
    await app.type("/invite ames");
    await app.press.enter();

    const frame = await app.see("Couldn't reach the search service");
    expect(frame).toMatch(/Alice Ames\s+in this chat/);
    await app.press.enter();
    expect(app.lookup).not.toHaveBeenCalled();
    await app.see("Alice Ames is already in this chat.");

    await app.press.escape();
    await app.type(`/invite ${npubEncode(GIGI)}`);
    await app.press.enter();
    await app.see("to Friends?");
    expect(app.lookup).toHaveBeenCalledWith(GIGI, expect.any(Function));
  });

  test("with ranked search off, a member is listed as already in the chat", async () => {
    const { app, service } = await start({ off: true });
    await app.type("/invite ames");
    await app.press.enter();

    const frame = await app.see("Ranked search is off");
    expect(frame).toMatch(/Alice Ames\s+in this chat/);
    expect(service.calls).toEqual([]);
    await app.press.enter();
    expect(app.lookup).not.toHaveBeenCalled();
  });
});

describe("mentions", () => {
  test("Tab after an @name finds people outside this chat and only adds a mention", async () => {
    const { app } = await start();
    await app.type("hey @gigi");
    expect(app.frame()).toContain("mention someone");
    await app.press.tab();

    const picker = await app.see("2 ranked results");
    expect(picker).toContain("Mention someone");
    await app.press.enter();

    // The mention replaces the typed name, and nobody is invited.
    const draft = await app.see(npubEncode(GIGI));
    expect(draft).not.toContain("Mention someone");
    expect(draft).toContain(`hey nostr:${npubEncode(GIGI)}`);
    expect(app.lookup).not.toHaveBeenCalled();
    expect(app.invite).not.toHaveBeenCalled();
    expect(app.send).not.toHaveBeenCalled();

    await app.press.enter();
    expect(app.send).toHaveBeenCalledTimes(1);
    expect(app.send).toHaveBeenCalledWith(
      `hey nostr:${npubEncode(GIGI)}`,
      undefined,
    );
    expect(app.lookup).not.toHaveBeenCalled();
  });

  test("/mention opens the same picker", async () => {
    const { app } = await start();
    await app.type("/mention gigi");
    await app.press.enter();
    await app.see("2 ranked results");

    await app.press.down();
    await app.press.enter();
    await app.see(`nostr:${npubEncode(MAX)}`);
    await app.press.enter();
    expect(app.send).toHaveBeenCalledWith(
      `nostr:${npubEncode(MAX)}`,
      undefined,
    );
    expect(app.lookup).not.toHaveBeenCalled();
  });

  test("Esc keeps the message as typed", async () => {
    const { app } = await start();
    await app.type("hey @gigi");
    await app.press.tab();
    await app.see("2 ranked results");

    await app.press.escape();
    expect(app.frame()).toContain("hey @gigi");
    expect(app.send).not.toHaveBeenCalled();
  });

  test("with ranked search off, a member is mentioned by name", async () => {
    const { app, service } = await start({ off: true });
    await app.type("hey @al");
    await app.press.tab();
    await app.see("Ranked search is off");
    await app.see("Alice Ames");

    await app.press.enter();
    await app.see(`hey nostr:${npubEncode(ALICE)}`);
    expect(service.calls).toEqual([]);
  });

  test("with ranked search off, a typed key is mentioned as is", async () => {
    const { app, service } = await start({ off: true });
    await app.type(`hey @${npubEncode(GIGI)}`);
    await app.press.tab();
    await app.see("Ranked search is off");

    await app.press.enter();
    await app.see(`hey nostr:${npubEncode(GIGI)}`);
    expect(service.calls).toEqual([]);
  });
});
