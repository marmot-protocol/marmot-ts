import { npubEncode } from "applesauce-core/helpers/pointers";
import { afterEach, describe, expect, test } from "bun:test";

import { ProfileSearch } from "../../helpers/profile-search.js";
import type { ChatMessage } from "../../marmot/controller.js";
import { npubShort } from "../../marmot/format.js";
import {
  launch,
  people,
  rankingService,
  SERVICE,
  type TestApp,
} from "./test-app.js";
import { message, openTimeline, type Timeline } from "./test-timeline.js";

const [ME, ALICE, BOB1, BOB2] = await Promise.all(
  [people.me, people.alice, people.bob1, people.bob2].map((who) =>
    who.signer.getPublicKey(),
  ),
);

const pickers: TestApp[] = [];
const timelines: Timeline[] = [];
afterEach(async () => {
  for (const app of pickers.splice(0)) await app.close();
  for (const app of timelines.splice(0)) await app.close();
});

/** The chat list is this wide; the conversation takes the rest. */
const SIDEBAR = 30;

/** The conversation's rows: no chat list, scrollbar or padding. */
function conversation(frame: string): string[] {
  return frame.split("\n").map((row) => row.slice(SIDEBAR, -1).trim());
}

/** The picker's rows, top to bottom: the lines that end in a row's badge. */
const pickerRows = (frame: string) =>
  frame
    .split("\n")
    .filter((line) =>
      /\s{2}(?:member|ranked|in this chat)\s*│?\s*$/.test(line),
    );

/** The time an author's header shows for a message sent then. */
const clock = (sent: ChatMessage) =>
  new Date(sent.createdAt * 1000).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  });

describe("names in the picker", () => {
  test("lists by npub a ranked person whose kind 0 is filled in wrongly", async () => {
    const service = rankingService({ results: { bob: [BOB1] } });
    const search = new ProfileSearch({
      createClient: service.createClient,
      pubkey: ME,
      timeoutMs: 500,
    });
    search.configure(SERVICE);
    const app = await launch({
      search,
      profiles: [{ who: people.bob1, content: { display_name: 123 } }],
    });
    pickers.push(app);
    await app.type("/invite bob");
    await app.press.enter();

    const frame = await app.see("1 ranked result");
    expect(pickerRows(frame)).toHaveLength(1);
    expect(pickerRows(frame)[0]).toContain(npubShort(BOB1));
    expect(pickerRows(frame)[0]).not.toContain("123");
  });

  test("a member whose kind 0 is filled in wrongly is found by key, and the others by name", async () => {
    const app = await launch({
      search: new ProfileSearch({ pubkey: ME, timeoutMs: 500 }),
      members: [people.me, people.alice, people.bob1],
      profiles: [
        { who: people.alice, content: { display_name: "Alice Ames" } },
        { who: people.bob1, content: { display_name: true, name: 42 } },
      ],
    });
    pickers.push(app);

    await app.type("hey @al");
    await app.press.tab();
    expect(pickerRows(await app.see("Alice Ames"))).toHaveLength(1);
    await app.press.escape();

    // Nothing in his profile can be searched, so only his key finds him.
    await app.press.escape();
    await app.type(`hey @${npubEncode(BOB1).slice(0, 20)}`);
    await app.press.tab();
    const byKey = pickerRows(await app.see(npubShort(BOB1)));
    expect(byKey).toHaveLength(1);
    expect(byKey[0]).toContain(npubShort(BOB1));
  });
});

describe("names in the timeline", () => {
  test("shows an author's name as one clean row", async () => {
    const first = message({
      id: "n1",
      author: BOB2,
      ago: 300,
      content: "the message itself",
    });
    const second = message({
      id: "n2",
      author: BOB2,
      ago: 200,
      content: "and",
    });
    const app = await openTimeline({
      profiles: [
        {
          who: people.bob2,
          content: {
            display_name: "  Eve\n\t\u001b[2J(admin) " + "x".repeat(60),
          },
        },
      ],
      messages: [first, second],
    });
    timelines.push(app);

    const frame = await app.see("Eve [2J(admin)");
    const rows = conversation(frame);
    const header = rows.findIndex((row) => row.includes("Eve [2J(admin)"));
    // The name takes the one row a header has, with the time at its end.
    expect(rows[header]).toBe(
      `Eve [2J(admin) ${"x".repeat(16)}…  ${clock(first)}`,
    );
    expect(rows[header + 1]).toBe("the message itself");
    expect(rows.filter((row) => row.includes("[2J(admin)"))).toHaveLength(1);
    // The chat list names her the same way.
    const list = frame.split("\n").map((row) => row.slice(0, SIDEBAR).trim());
    expect(list).toContain(`Eve [2J(admin) ${"x".repeat(10)}…`);
  });

  test("names an author by npub when their kind 0 is filled in wrongly", async () => {
    const fromBob1 = message({
      id: "w1",
      author: BOB1,
      ago: 300,
      content: "one",
    });
    const fromBob2 = message({
      id: "w2",
      author: BOB2,
      ago: 200,
      content: "two",
    });
    const app = await openTimeline({
      profiles: [
        { who: people.bob1, content: { display_name: 123 } },
        { who: people.bob2, content: { display_name: true, name: 42 } },
      ],
      messages: [fromBob1, fromBob2],
    });
    timelines.push(app);

    const rows = conversation(await app.see("two"));
    expect(rows).toContain(`${npubShort(BOB1)}  ${clock(fromBob1)}`);
    expect(rows).toContain(`${npubShort(BOB2)}  ${clock(fromBob2)}`);
  });

  test("quotes 'someone' when a reply's `q` tag gives no usable pubkey", async () => {
    // Whoever sent the reply wrote its `q` tag, and the quoted message is
    // not among those loaded.
    const notLoaded = "ff".repeat(32);
    const replies = [
      {
        ...message({ id: "q1", author: ALICE, ago: 300, content: "one" }),
        replyToId: notLoaded,
      },
      {
        ...message({ id: "q2", author: ALICE, ago: 200, content: "two" }),
        replyToId: notLoaded,
        replyToPubkey: "not-a-key",
      },
      {
        ...message({ id: "q3", author: ALICE, ago: 100, content: "three" }),
        replyToId: notLoaded,
        replyToPubkey: BOB1.toUpperCase(),
      },
    ];
    const app = await openTimeline({
      profiles: [
        { who: people.alice, content: { display_name: "Alice Ames" } },
        { who: people.bob1, content: { display_name: "Bob" } },
      ],
      messages: replies,
    });
    timelines.push(app);

    const rows = conversation(await app.see("three"));
    expect(rows.filter((row) => row.startsWith("↳ replying to"))).toEqual([
      "↳ replying to someone",
      "↳ replying to someone",
      "↳ replying to Bob",
    ]);
  });
});
