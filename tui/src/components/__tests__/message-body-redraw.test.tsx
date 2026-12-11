import { testRender } from "@opentui/react/test-utils";
import { EventStore } from "applesauce-core/event-store";
import { npubEncode } from "applesauce-core/helpers/pointers";
import { act, useState } from "react";
import { afterAll, expect, mock, test } from "bun:test";

// The real hook, captured before it is wrapped for counting.
import * as actual from "../../hooks/use-profile.js";
import type { MarmotController } from "../../marmot/controller.js";
import { MarmotProvider } from "../../hooks/use-marmot.js";

const original = { ...actual };

/** Every render of a mention names the pubkey it looks up. */
const renders: string[] = [];
mock.module("../../hooks/use-profile.js", () => ({
  ...original,
  useProfile: (pubkey: string) => {
    renders.push(pubkey);
    return original.useProfile(pubkey);
  },
}));
afterAll(() => {
  mock.module("../../hooks/use-profile.js", () => original);
});

const { MessageBody, ReaderContext } = await import("../MessageBody.js");
const { people } = await import("./test-timeline.js");

const [ALICE, MAX] = await Promise.all(
  [people.alice, people.max].map((who) => who.signer.getPublicKey()),
);
const link = (pubkey: string) => `nostr:${npubEncode(pubkey)}`;

test("a profile update redraws only that person's mentions", async () => {
  const eventStore = new EventStore();
  for (const [who, fields] of [
    [people.alice, { display_name: "Alice Ames" }],
    [people.max, { display_name: "Max Payne" }],
  ] as const)
    await eventStore.add(
      await who.signer.signEvent({
        kind: 0,
        created_at: 1,
        tags: [],
        content: JSON.stringify(fields),
      }),
    );

  // A long history: for each person, as many unrelated messages as theirs.
  const MENTIONS = 60;
  const messages = [
    ...Array.from({ length: MENTIONS }, (_, i) => `plain ${i}`),
    ...Array.from({ length: MENTIONS }, (_, i) => `for max ${i} ${link(MAX)}`),
    ...Array.from(
      { length: MENTIONS },
      (_, i) => `for alice ${i} ${link(ALICE)}`,
    ),
    ...Array.from(
      { length: MENTIONS },
      (_, i) => `both ${i} ${link(ALICE)} ${link(MAX)}`,
    ),
  ];
  // The app hands React one controller for the whole session. A new object
  // each render would change the context above every mention and, React
  // being what it is, redraw them all whatever they are memoised against.
  const controller = { eventStore } as unknown as MarmotController;
  let setReader: (pubkey: string) => void = () => {};
  function Timeline() {
    const [reader, set] = useState("");
    setReader = set;
    return (
      <MarmotProvider controller={controller}>
        <ReaderContext.Provider value={reader}>
          <box flexDirection="column">
            {messages.map((content, index) => (
              <MessageBody key={index} content={content} />
            ))}
          </box>
        </ReaderContext.Provider>
      </MarmotProvider>
    );
  }
  const ui = await testRender(<Timeline />, { width: 120, height: 400 });
  const fail = console.error;
  console.error = (...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].includes("not wrapped in act("))
      return;
    fail(...args);
  };
  try {
    await act(async () => {
      await ui.waitForFrame((screen) =>
        screen.includes("for max 0 @Max Payne"),
      );
    });
    const mentionsOf = (pubkey: string) =>
      messages.filter((content) => content.includes(link(pubkey))).length;
    expect(mentionsOf(MAX)).toBe(2 * MENTIONS);
    expect(mentionsOf(ALICE)).toBe(2 * MENTIONS);

    // Redrawing the whole timeline, as every new message makes it redraw,
    // reaches no mention: each is drawn from what it already has.
    renders.length = 0;
    await act(async () => {
      setReader("someone else");
      await ui.flush();
    });
    expect(renders).toEqual([]);

    // One person changes their name. Their mentions are redrawn, once each,
    // and nobody else's are.
    renders.length = 0;
    await act(async () => {
      await eventStore.add(
        await people.max.signer.signEvent({
          kind: 0,
          created_at: 2,
          tags: [],
          content: JSON.stringify({ display_name: "Max Marchetti" }),
        }),
      );
      await ui.waitForFrame((screen) =>
        screen.includes("for max 0 @Max Marchetti"),
      );
    });
    expect(renders.filter((pubkey) => pubkey === MAX)).toHaveLength(
      2 * MENTIONS,
    );
    expect(renders.filter((pubkey) => pubkey === ALICE)).toEqual([]);
  } finally {
    await ui.dispose();
    console.error = fail;
  }
});
