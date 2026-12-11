import { RGBA, TextAttributes } from "@opentui/core";
import { PrivateKeyAccount } from "applesauce-accounts/accounts";
import { noteEncode, npubEncode } from "applesauce-core/helpers/pointers";
import { afterEach, describe, expect, mock, test } from "bun:test";

import type { ChatMessage } from "../../marmot/controller.js";
import { npubShort } from "../../marmot/format.js";
import { nameColor, theme } from "../primitives.js";
import type { Timeline } from "./test-timeline.js";

// The real copy would overwrite this machine's clipboard.
const copied: string[] = [];
mock.module("../../helpers/clipboard.js", () => ({
  copyToClipboard: async (text: string) => {
    copied.push(text);
    return true;
  },
}));
const { message, openTimeline, people } = await import("./test-timeline.js");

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

/** Someone whose kind 0 gives only a name, no display name. */
const carol = PrivateKeyAccount.fromKey("08".repeat(32));
const CAROL = await carol.signer.getPublicKey();
const link = (pubkey: string) => `nostr:${npubEncode(pubkey)}`;
const NOTE = noteEncode("0".repeat(64));
const SHORT = npubShort(GIGI);

/** Who has which kind 0. GiGi has none. */
const PROFILES = [
  { who: people.alice, content: { name: "alice", display_name: "Alice Ames" } },
  {
    who: people.max,
    content: { name: "max", display_name: "Max Payne", nip05: "max@payne.io" },
  },
  { who: people.me, content: { name: "me", display_name: "Me Myself" } },
  {
    who: people.bob1,
    content: { display_name: "Bob\n\u001b[2J(admin) " + "x".repeat(60) },
  },
  // A kind 0 with a wrongly typed display name, which is skipped.
  { who: people.bob2, content: { display_name: 123 } },
  { who: carol, content: { name: "carol" } },
];

const CONVERSATION = [
  message({
    id: "m1",
    author: ALICE,
    ago: 600,
    content: `hi ${link(MAX)} and bare ${npubEncode(GIGI)}`,
  }),
  message({
    id: "m2",
    author: MAX,
    ago: 500,
    content: `you there ${link(ME)}?`,
  }),
  message({ id: "m3", author: GIGI, ago: 400, content: `see nostr:${NOTE}` }),
  message({
    id: "m4",
    author: BOB1,
    ago: 300,
    content: `from bob1 ${link(BOB1)} / bob2 ${link(BOB2)}`,
  }),
  message({
    id: "m5",
    author: MAX,
    ago: 200,
    content: `quoting ${link(ALICE)}`,
    replyTo: message({ id: "m1", author: ALICE, content: "" }),
  }),
  message({
    id: "m5b",
    author: ALICE,
    ago: 150,
    content: `welcome ${link(CAROL)}`,
  }),
  message({
    id: "m6",
    author: MAX,
    ago: 100,
    content: `ping ${link(ALICE)} and ${link(GIGI)}`,
  }),
];

const apps: Timeline[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

async function start(messages = CONVERSATION, profiles = PROFILES) {
  const app = await openTimeline({ messages, profiles });
  apps.push(app);
  return app;
}

/** The chat list is this wide; the conversation takes the rest. */
const SIDEBAR = 30;

/** The conversation's part of the first row that shows `text`. */
function row(frame: string, text: string): string {
  const found = frame.split("\n").find((line) => line.includes(text));
  if (found === undefined)
    throw new Error(`no row shows ${JSON.stringify(text)}`);
  // The last column is the timeline's scrollbar.
  return found.slice(SIDEBAR, -1).trim();
}

/** What the chat list shows, row by row. */
function chatList(frame: string): string[] {
  return frame.split("\n").map((line) => line.slice(0, SIDEBAR).trimEnd());
}

describe("mentions in the timeline", () => {
  test("a person's link reads as their name, in the colour their messages are named in", async () => {
    const app = await start();
    const frame = await app.see("hi @Max Payne");

    expect(row(frame, "hi @")).toBe(`hi @Max Payne and bare @${SHORT}`);
    // The keys are gone from the screen; an event link keeps its text.
    expect(frame).not.toContain(npubEncode(MAX));
    expect(frame).not.toContain(npubEncode(GIGI));
    // Max's profile declares a NIP-05. The picker's rows start with it; a
    // mention inside a message never does.
    expect(frame).not.toContain("max@payne.io");
    expect(row(frame, "see nostr:")).toContain(`see nostr:${NOTE}`);

    // The same colour as the header of Max's own messages.
    const mention = app
      .spansOf("hi @")
      .find((span) => span.text === "@Max Payne");
    const header = app
      .spansOf("Max Payne  ")
      .find((span) => span.text === "Max Payne");
    expect(mention!.fg.equals(header!.fg)).toBe(true);
    expect(mention!.fg.equals(RGBA.fromHex(nameColor(MAX)))).toBe(true);
  });

  test("a mention uses the name when the profile has no display name", async () => {
    const app = await start();
    const frame = await app.see("welcome @carol");

    expect(row(frame, "welcome @carol")).toBe("welcome @carol");
  });

  test("a mention of the reader is highlighted", async () => {
    const app = await start();
    await app.see("@Me Myself");

    const mine = app
      .spansOf("you there")
      .find((span) => span.text === "@Me Myself");
    expect(mine!.bg.equals(RGBA.fromHex(theme.highlight))).toBe(true);
    expect(mine!.attributes & TextAttributes.BOLD).toBe(TextAttributes.BOLD);
  });

  test("profile text is shown as one line without control characters", async () => {
    const app = await start();
    const frame = await app.see("@Bob [2J(admin)");

    // A newline in a name adds no row, an escape sequence leaves no trace,
    // and a profile with a wrongly typed name falls back to the npub.
    const rows = frame.split("\n");
    const at = rows.findIndex((line) => line.includes("from bob1"));
    expect(rows[at]!.slice(SIDEBAR, -1).trim()).toBe(
      `from bob1 @Bob [2J(admin) ${"x".repeat(16)}… / bob2 @${npubShort(BOB2)}`,
    );
    // The name added no row of its own to the message.
    expect(rows[at + 1]!.slice(SIDEBAR).trim()).toBe("");
  });

  test("a name appears when its profile arrives", async () => {
    const app = await start(CONVERSATION, PROFILES.slice(0, 2));
    const before = await app.see(`and bare @${SHORT}`);
    expect(row(before, "hi @")).toContain(`hi @Max Payne and bare @${SHORT}`);

    await app.addProfile(people.gigi, { name: "gigi", display_name: "GiGi G" });
    expect(row(await app.see("@GiGi G"), "hi @")).toContain("and bare @GiGi G");
  });

  test("a reply is quoted with names, not keys", async () => {
    const app = await start();
    const frame = await app.see("quoting @Alice Ames");

    expect(row(frame, "↳ Alice Ames:")).toBe(
      `↳ Alice Ames: hi @Max Payne and bare @${SHORT}`,
    );
    expect(row(frame, "quoting @")).toContain("quoting @Alice Ames");
  });

  test("the reply banner shows names", async () => {
    const app = await start();
    await app.see("hi @Max Payne");

    // Up on an empty message box picks the newest message; five more reach
    // the first one.
    for (let i = 0; i < CONVERSATION.length; i++) await app.press.up();
    await app.press.enter();

    expect(
      row(await app.see("↳ Replying to Alice Ames"), "↳ Replying to"),
    ).toContain(`↳ Replying to Alice Ames: hi @Max Payne and bare @${SHORT}`);
  });

  test("the chat list shows names", async () => {
    const app = await start();
    const frame = await app.see("ping @Alice");

    // The row is 26 characters wide, so the name is cut like any text there.
    expect(chatList(frame)).toContain(" Max Payne: ping @Alice Am…");
  });
});

describe("copying a message", () => {
  test("c copies the message as it was written", async () => {
    const app = await start();
    await app.see("ping @Alice");
    const newest = CONVERSATION.at(-1)!;

    await app.press.up();
    expect(row(app.frame(), "enter reply")).toContain("c copy");
    await app.press.key("c");

    expect(copied).toEqual([newest.content]);
    expect(app.logs.map((log) => log.text)).toEqual(["Copied message"]);
    // Picking a message is over, as after any other action on it.
    expect(app.frame()).not.toContain("choose message");
    copied.length = 0;
  });

  test("a message that is only a file has nothing to copy", async () => {
    const file: ChatMessage = {
      ...message({ id: "f1", author: ALICE, ago: 50, content: "" }),
      attachments: [
        {
          id: "a1",
          index: 0,
          filename: "photo.png",
          mediaType: "image/png",
          status: "pending",
        },
      ],
    };
    const app = await start([...CONVERSATION, file]);
    await app.see("photo.png");

    await app.press.up();
    await app.press.key("c");

    expect(copied).toEqual([]);
    expect(app.logs).toEqual([]);
  });

  test("Ctrl+C doesn't copy", async () => {
    const app = await start();
    await app.see("ping @Alice");

    await app.press.up();
    await app.press.key("c", true);

    expect(copied).toEqual([]);
  });

  test("nothing is copied while a dialog is open", async () => {
    const app = await start();
    await app.see("ping @Alice");

    await app.press.up();
    await app.press.key("k", true);
    await app.see("Keyboard shortcuts");
    await app.press.key("c");

    expect(copied).toEqual([]);
  });
});

describe("a message without links", () => {
  const PLAIN = [
    message({
      id: "p1",
      author: ALICE,
      ago: 300,
      content: "plain message, no links",
    }),
    message({
      id: "p2",
      author: ALICE,
      ago: 240,
      content: "line one\nline two 😀 日本語",
    }),
    message({
      id: "p3",
      author: MAX,
      ago: 120,
      content: "replying",
      replyTo: message({ id: "p1", author: ALICE, content: "" }),
    }),
  ];

  test("reads as it did before", async () => {
    const app = await start(PLAIN);
    const frame = await app.see("plain message, no links");
    const rows = frame.split("\n").map((line) => line.slice(SIDEBAR).trim());

    expect(rows).toEqual(
      expect.arrayContaining([
        "plain message, no links",
        "line one",
        "line two 😀 日本語",
        "↳ Alice Ames: plain message, no links",
        "replying",
      ]),
    );
    expect(chatList(frame)).toContain(" Max Payne: replying");
    expect(frame).not.toContain("@");
    expect(frame).not.toContain("nostr:");

    const clock = new Date(PLAIN[0]!.createdAt * 1000).toLocaleTimeString(
      undefined,
      { hour: "2-digit", minute: "2-digit" },
    );
    expect(rows).toContain(`Alice Ames  ${clock}`);
  });
});
