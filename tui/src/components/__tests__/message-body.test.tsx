import { RGBA, TextAttributes, type CapturedSpan } from "@opentui/core";
import { testRender } from "@opentui/react/test-utils";
import { Profile, castEvent } from "applesauce-common/casts";
import type { PrivateKeyAccount } from "applesauce-accounts/accounts";
import { EventStore } from "applesauce-core/event-store";
import {
  naddrEncode,
  noteEncode,
  npubEncode,
} from "applesauce-core/helpers/pointers";
import { act } from "react";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import type { MarmotController } from "../../marmot/controller.js";
import { npubShort } from "../../marmot/format.js";
import { mentionLabel, profileLabel } from "../../helpers/profile-picker.js";
import { MarmotProvider } from "../../hooks/use-marmot.js";
import {
  MessageBody,
  ReaderContext,
  contentPreview,
  useContentPreview,
} from "../MessageBody.js";
import { nameColor, theme, truncate } from "../primitives.js";
import { kind0, people } from "./test-timeline.js";
import { storeProfiles } from "./test-app.js";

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

const link = (pubkey: string) => `nostr:${npubEncode(pubkey)}`;
const NOTE = noteEncode("0".repeat(64));
const NADDR = naddrEncode({ pubkey: MAX, kind: 30023, identifier: "abc" });

/** Who has which kind 0. GiGi has none. */
const PROFILES: { who: PrivateKeyAccount; content: object }[] = [
  { who: people.alice, content: { name: "alice", display_name: "Alice Ames" } },
  {
    who: people.max,
    content: { name: "max", display_name: "Max Payne", nip05: "max@payne.io" },
  },
  {
    who: people.bob1,
    content: { display_name: "Bob\n\u001b[2J(admin) " + "x".repeat(60) },
  },
  // A kind 0 with a wrongly typed name, which the shared naming rule throws on.
  { who: people.bob2, content: { display_name: 123 } },
  { who: people.me, content: { name: "me", display_name: "Me Myself" } },
];

const open: Awaited<ReturnType<typeof testRender>>[] = [];
afterEach(async () => {
  for (const ui of open.splice(0)) await ui.dispose();
});

// React warns whenever a component updates from its own async work (a profile
// being read), which no act() here can wrap.
const fail = console.error;
console.error = (...args: unknown[]) => {
  if (typeof args[0] === "string" && args[0].includes("not wrapped in act("))
    return;
  fail(...args);
};
afterAll(() => {
  console.error = fail;
});

/**
 * `content` on the first line of an otherwise empty screen, with a marker on
 * the next line. A mention is only named once its profile is read, which
 * takes a moment.
 */
async function show(
  content: string,
  options: { reader?: string; profiles?: typeof PROFILES; width?: number } = {},
) {
  const eventStore = new EventStore();
  for (const { who, content: fields } of options.profiles ?? PROFILES)
    await eventStore.add(await kind0(who, fields));
  const ui = await testRender(
    <MarmotProvider controller={{ eventStore } as unknown as MarmotController}>
      <ReaderContext.Provider value={options.reader ?? ""}>
        <box flexDirection="column">
          <MessageBody content={content} />
          <text>¶</text>
        </box>
      </ReaderContext.Provider>
    </MarmotProvider>,
    { width: options.width ?? 100, height: 6 },
  );
  open.push(ui);

  /** The screen, once its first line shows `text`. */
  const see = async (text: string) => {
    let frame = "";
    await act(async () => {
      frame = await ui.waitForFrame((screen) =>
        screen.split("\n")[0]!.includes(text),
      );
    });
    return frame.split("\n").map((row) => row.trimEnd());
  };
  return {
    ui,
    see,
    addProfile: async (who: PrivateKeyAccount, content: object) => {
      await act(async () => {
        await eventStore.add(await kind0(who, content, 2));
      });
      await act(async () => {
        await ui.flush();
      });
    },
    /** The span of the first line showing exactly `text`. */
    span: (text: string): CapturedSpan => {
      const span = ui
        .captureSpans()
        .lines[0]!.spans.find((span) => span.text === text);
      if (!span) throw new Error(`nothing on the first line shows ${text}`);
      return span;
    },
  };
}

const hex = (color: string) => RGBA.fromHex(color);

describe("MessageBody", () => {
  test("shows a person's link as their name, in their colour", async () => {
    const body = await show(`hi ${link(ALICE)} there`);
    const rows = await body.see("@Alice Ames");

    expect(rows[0]).toBe("hi @Alice Ames there");
    expect(body.span("@Alice Ames").fg.equals(hex(nameColor(ALICE)))).toBe(
      true,
    );
  });

  test("shows a person's display name, else a short npub without a profile", async () => {
    // Max's profile declares a NIP-05 too. A mention doesn't use it.
    const body = await show(`${link(MAX)} ${link(ALICE)} ${link(GIGI)}`);
    const rows = await body.see(`@${npubShort(GIGI)}`);

    expect(rows[0]).toBe(`@Max Payne @Alice Ames @${npubShort(GIGI)}`);
  });

  test("uses the name when the profile has no display name", async () => {
    const body = await show(`hey ${link(ALICE)}`, {
      profiles: [{ who: people.alice, content: { name: "alice" } }],
    });

    expect((await body.see("@alice"))[0]).toBe("hey @alice");
  });

  test("reads the older spellings of those two fields", async () => {
    const body = await show(`${link(ALICE)} ${link(MAX)}`, {
      profiles: [
        { who: people.alice, content: { displayName: "Alice" } },
        { who: people.max, content: { username: "max" } },
      ],
    });

    expect((await body.see("@max"))[0]).toBe("@Alice @max");
  });

  test("highlights a mention of the reader", async () => {
    const body = await show(`you there ${link(ME)}?`, { reader: ME });
    await body.see("@Me Myself");
    const mine = body.span("@Me Myself");

    expect(mine.bg.equals(hex(theme.highlight))).toBe(true);
    expect(mine.fg.equals(hex(theme.bg))).toBe(true);
    expect(mine.attributes & TextAttributes.BOLD).toBe(TextAttributes.BOLD);

    // Someone else reading the same message sees a name like any other.
    const theirs = await show(`you there ${link(ME)}?`, { reader: ALICE });
    await theirs.see("@Me Myself");
    expect(theirs.span("@Me Myself").fg.equals(hex(nameColor(ME)))).toBe(true);
  });

  test("keeps a link to an event as it was written, as a link", async () => {
    const content = `see nostr:${NOTE} and ${NADDR}.`;
    const body = await show(content, { width: 200 });
    const rows = await body.see(NADDR);

    expect(rows[0]).toBe(content);
    expect(body.span(`nostr:${NOTE}`).fg.equals(hex(theme.accent))).toBe(true);
  });

  test("shows profile text as one line without control characters", async () => {
    const body = await show(`from ${link(BOB1)}`);

    // The newline became a space, the escape sequence is gone, and a long
    // name ends with an ellipsis rather than running on.
    // (The marker is on the next row: the name added none of its own.)
    expect((await body.see("@Bob [2J(admin)")).slice(0, 2)).toEqual([
      `from @Bob [2J(admin) ${"x".repeat(16)}…`,
      "¶",
    ]);
  });

  test("names a person by their npub when their profile is malformed", async () => {
    const body = await show(`from ${link(BOB2)}`);

    expect((await body.see(`@${npubShort(BOB2)}`))[0]).toBe(
      `from @${npubShort(BOB2)}`,
    );
  });

  test("names a person once their profile arrives", async () => {
    const body = await show(`hey ${link(GIGI)}`, {
      profiles: PROFILES.slice(0, 2),
    });
    expect((await body.see(`@${npubShort(GIGI)}`))[0]).toBe(
      `hey @${npubShort(GIGI)}`,
    );

    await body.addProfile(people.gigi, {
      name: "gigi",
      display_name: "GiGi G",
    });
    expect((await body.see("@GiGi G"))[0]).toBe("hey @GiGi G");
  });

  test("draws a message without links exactly as it was", async () => {
    const contents = [
      "plain message, no links",
      "line one\nline two 😀 日本語 e\u0301",
      "nostr: is a protocol. npub1 is an encoding",
      `oops nostr:${npubEncode(ALICE).slice(0, -1) + "q"}`,
      "  spaced   out\ttext  ",
    ];
    const eventStore = new EventStore();
    const ui = await testRender(
      <MarmotProvider
        controller={{ eventStore } as unknown as MarmotController}
      >
        <box flexDirection="column">
          {contents.map((content, index) => (
            <box key={index} flexDirection="column">
              <MessageBody content={content} />
              {/* What the timeline drew before. */}
              <text fg={theme.text} selectable>
                {content}
              </text>
            </box>
          ))}
        </box>
      </MarmotProvider>,
      { width: 100, height: 40 },
    );
    open.push(ui);
    await act(async () => {
      await ui.flush();
    });

    // Each message is followed by its plain text: same rows, same styles.
    const rows = ui
      .captureCharFrame()
      .split("\n")
      .map((row) => row.trimEnd());
    const lines = ui.captureSpans().lines;
    let row = 0;
    for (const content of contents) {
      const count = content.split("\n").length;
      for (let i = 0; i < count; i++) {
        expect(rows[row + count + i]).toBe(rows[row + i]);
        expect(style(lines[row + count + i]!)).toEqual(style(lines[row + i]!));
      }
      row += 2 * count;
    }
  });
});

/** A line's spans as text and style. */
const style = (line: { spans: CapturedSpan[] }) =>
  line.spans.map((span) => ({
    text: span.text,
    fg: span.fg.toString(),
    bg: span.bg.toString(),
    attributes: span.attributes,
  }));

describe("contentPreview", () => {
  const label = (pubkey: string) =>
    pubkey === MAX ? "Max Payne" : "Alice Ames";
  const NAME = "@Max Payne";

  test("is truncate() for a message without links to people", () => {
    for (const content of [
      "plain message",
      "line one\nline two",
      "  spaced   out\ttext  ",
      "x".repeat(80),
      "",
      `see nostr:${NOTE}`,
    ])
      for (const max of [26, 50, 60])
        expect(contentPreview(content, max, label)).toBe(
          truncate(content, max),
        );
  });

  test("names people", () => {
    expect(contentPreview(`hi ${link(MAX)}`, 60, label)).toBe(`hi ${NAME}`);
    expect(contentPreview(`a\n${link(MAX)}\nb ${link(ALICE)}`, 60, label)).toBe(
      "a @Max Payne b @Alice Ames",
    );
  });

  test("cuts the text after the names where truncate would", () => {
    const content = `one ${link(MAX)} two ${link(ALICE)} ${"x".repeat(80)}`;
    const preview = contentPreview(content, 60, label);

    expect(preview).toBe(`one ${NAME} two @Alice Ames ${"x".repeat(28)}…`);
    expect(preview.length).toBe(60);
  });

  test("never cuts a name", () => {
    // Fifty-five characters, a space, the name, then " tail".
    const content = `${"x".repeat(55)} ${link(MAX)} tail`;
    const x = "x".repeat(55);

    // Until the whole name fits, the line ends before it.
    expect(contentPreview(content, 54, label)).toBe(`${"x".repeat(53)}…`);
    expect(contentPreview(content, 55, label)).toBe(`${"x".repeat(54)}…`);
    // (The name is 10 characters, so it fits from 66 on.)
    for (const max of [56, 57, 58, 59, 60, 61, 65])
      expect(contentPreview(content, max, label)).toBe(`${x}…`);

    // The name fits exactly, leaving no room for an ellipsis: the line ends
    // with the name rather than a character short of it.
    expect(contentPreview(content, 66, label)).toBe(`${x} ${NAME}`);
    // One character of room is an ellipsis; more is text.
    expect(contentPreview(content, 67, label)).toBe(`${x} ${NAME}…`);
    expect(contentPreview(content, 68, label)).toBe(`${x} ${NAME} …`);
    expect(contentPreview(content, 71, label)).toBe(`${x} ${NAME} tail`);
  });

  test("ends a line of names rather than halving one", () => {
    // Two names, then " end".
    const content = `${link(MAX)} ${link(ALICE)} end`;
    const full = `${NAME} @Alice Ames`;

    // A name too long for the whole line is all there is to show, cut.
    expect(contentPreview(content, 9, label)).toBe("@Max Pay…");
    expect(contentPreview(content, 10, label)).toBe(NAME);
    // The ellipsis takes the space after the first name, not the name.
    expect(contentPreview(content, 11, label)).toBe(`${NAME}…`);
    for (const max of [12, 15, 20, 21])
      expect(contentPreview(content, max, label)).toBe(`${NAME}…`);
    // Both names fit exactly at 22, which again leaves no room for "…".
    expect(contentPreview(content, 22, label)).toBe(full);
    expect(contentPreview(content, 23, label)).toBe(`${full}…`);
    expect(contentPreview(content, 24, label)).toBe(`${full} …`);
    expect(contentPreview(content, 25, label)).toBe(`${full} e…`);
    expect(contentPreview(content, 26, label)).toBe(`${full} end`);
  });
});

describe("useContentPreview", () => {
  test("names people from their profiles, and is truncate() otherwise", async () => {
    const eventStore = new EventStore();
    for (const { who, content } of PROFILES)
      await eventStore.add(await kind0(who, content));
    const cases = {
      mentioned: `hi ${link(MAX)} and ${link(ALICE)}`,
      missing: `hey ${link(GIGI)}`,
      plain: "line one\nline two, no links",
      link: `see nostr:${NOTE}`,
    };
    function Row(props: { name: string; content: string }) {
      const preview = useContentPreview(props.content, 60);
      return <text>{`${props.name}: ${preview}`}</text>;
    }
    const ui = await testRender(
      <MarmotProvider
        controller={{ eventStore } as unknown as MarmotController}
      >
        <box flexDirection="column">
          {Object.entries(cases).map(([name, content]) => (
            <Row key={name} name={name} content={content} />
          ))}
        </box>
      </MarmotProvider>,
      { width: 110, height: 6 },
    );
    open.push(ui);

    let frame = "";
    await act(async () => {
      frame = await ui.waitForFrame((screen) =>
        screen.includes("mentioned: hi @Max Payne and @Alice Ames"),
      );
    });
    const rows = frame.split("\n").map((row) => row.trimEnd());
    expect(rows[0]).toBe("mentioned: hi @Max Payne and @Alice Ames");
    expect(rows[1]).toBe(`missing: hey @${npubShort(GIGI)}`);
    expect(rows[2]).toBe(`plain: ${truncate(cases.plain!, 60)}`);
    expect(rows[3]).toBe(`link: ${truncate(cases.link!, 60)}`);
  });
});

describe("how a mention is named", () => {
  test("is a person's display name, where the picker starts with their NIP-05", async () => {
    const eventStore = new EventStore();
    await storeProfiles(eventStore, [
      {
        who: people.alice,
        content: { name: "alice", display_name: "Alice Ames" },
      },
      {
        who: people.max,
        content: {
          name: "max",
          display_name: "Max Payne",
          nip05: "max@payne.io",
        },
      },
      // A kind 0 whose display name has the wrong type.
      { who: people.bob2, content: { display_name: 123 } },
    ]);
    const profileOf = (pubkey: string) =>
      castEvent(eventStore.getReplaceable(0, pubkey)!, Profile, eventStore);
    const alice = profileOf(ALICE);
    const max = profileOf(MAX);
    const bob = profileOf(BOB2);

    expect(mentionLabel(max, MAX)).toBe("Max Payne");
    expect(profileLabel(max, MAX)).toBe("max@payne.io");
    expect(mentionLabel(alice, ALICE)).toBe("Alice Ames");
    expect(mentionLabel(bob, BOB2)).toBe(npubShort(BOB2));
    expect(mentionLabel(undefined, GIGI)).toBe(npubShort(GIGI));
  });
});
