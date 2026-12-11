import { testRender } from "@opentui/react/test-utils";
import { PrivateKeyAccount } from "applesauce-accounts/accounts";
import { EventStore } from "applesauce-core/event-store";
import { act } from "react";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import {
  kind0,
  people,
  storeProfiles,
} from "../../components/__tests__/test-app.js";
import type { MarmotController } from "../../marmot/controller.js";
import { npubShort } from "../../marmot/format.js";
import { MarmotProvider } from "../use-marmot.js";
import { useDisplayName, useProfiles } from "../use-profile.js";

const ALICE = await people.alice.signer.getPublicKey();
const BOB = await people.bob1.signer.getPublicKey();
/** For a person who has no kind 0 at all. */
const NO_PROFILE = "<none>";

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

/** A person of their own, identified by the byte their key repeats. */
const person = (byte: string) => PrivateKeyAccount.fromKey(byte.repeat(32));

/** A kind 0 `who` signs with `content`, as it is written. */
const signed = (who: PrivateKeyAccount, content: string) =>
  who.signer.signEvent({ kind: 0, created_at: 1, tags: [], content });

/**
 * A case for {@link useDisplayName}: what someone's kind 0 says and the name
 * the hook should give them. `content` is signed as written, so it can be
 * anything that parses, not only an object.
 */
type Case = {
  id: string;
  who: PrivateKeyAccount;
  content: string;
  /** The name the hook should show; their short npub when left out. */
  name?: string;
};

/** Draws `cases`, one row each, and checks every row says what it should. */
async function names(cases: Case[]) {
  const eventStore = new EventStore();
  const pubkeys = new Map<string, string>();
  for (const { id, who, content } of cases) {
    pubkeys.set(id, await who.signer.getPublicKey());
    if (content !== NO_PROFILE)
      await eventStore.add(await signed(who, content));
  }
  const controller = { eventStore } as unknown as MarmotController;

  function Row(props: { id: string }) {
    const pubkey = pubkeys.get(props.id)!;
    return (
      <text>{`${props.id}: ${useDisplayName(pubkey, npubShort(pubkey))}`}</text>
    );
  }
  function Rows() {
    return (
      <MarmotProvider controller={controller}>
        <box flexDirection="column">
          {cases.map(({ id }) => (
            <Row key={id} id={id} />
          ))}
        </box>
      </MarmotProvider>
    );
  }

  const ui = await testRender(<Rows />, {
    width: 120,
    height: cases.length + 2,
  });
  open.push(ui);
  const expected = cases.map(
    ({ id, name }) => `${id}: ${name ?? npubShort(pubkeys.get(id)!)}`,
  );
  let frame = "";
  await act(async () => {
    frame = await ui.waitForFrame((screen) =>
      expected.every((row) => screen.includes(row)),
    );
  });
  const rows = frame.split("\n").map((row) => row.trimEnd());
  // Row for row, so one case can't hide behind another's name.
  expect(rows.slice(0, cases.length)).toEqual(expected);
}

/** The lines of the screen, without their padding. */
const lines = (frame: string) => frame.split("\n").map((row) => row.trimEnd());

describe("useDisplayName", () => {
  test("shows the display name, else the name, else the fallback", async () => {
    await names([
      {
        id: "display name",
        who: person("20"),
        content: JSON.stringify({ display_name: "Alice Ames", name: "alice" }),
        name: "Alice Ames",
      },
      {
        id: "name only",
        who: person("21"),
        content: JSON.stringify({ name: "bob" }),
        name: "bob",
      },
      {
        // The fields' older spellings count too.
        id: "older spellings",
        who: person("2f"),
        content: JSON.stringify({ displayName: "Al", username: "al" }),
        name: "Al",
      },
      {
        id: "username only",
        who: person("36"),
        content: JSON.stringify({ username: "al" }),
        name: "al",
      },
      { id: "no kind 0", who: person("22"), content: NO_PROFILE },
      { id: "empty kind 0", who: person("23"), content: "{}" },
    ]);
  });

  test("skips a display name that isn't text", async () => {
    await names([
      {
        id: "number, with a name",
        who: person("24"),
        content: JSON.stringify({ display_name: 123, name: "Max" }),
        name: "Max",
      },
      {
        id: "true",
        who: person("25"),
        content: JSON.stringify({ display_name: true }),
      },
      {
        id: "object",
        who: person("26"),
        content: JSON.stringify({
          display_name: { a: 1 },
          nip05: "max@payne.io",
        }),
      },
      {
        id: "array",
        who: person("27"),
        content: JSON.stringify({ display_name: ["Alice"] }),
      },
      {
        id: "blank, with a name",
        who: person("28"),
        content: JSON.stringify({ display_name: "   ", name: "alice" }),
        name: "alice",
      },
      {
        id: "a line break only",
        who: person("29"),
        content: JSON.stringify({ display_name: "\n" }),
      },
    ]);
  });

  test("skips a name that isn't text", async () => {
    await names([
      {
        id: "number",
        who: person("2a"),
        content: JSON.stringify({ name: 42 }),
      },
      {
        id: "object",
        who: person("2b"),
        content: JSON.stringify({ name: { a: 1 }, display_name: null }),
      },
      {
        id: "true",
        who: person("2c"),
        content: JSON.stringify({ name: true }),
      },
      {
        id: "number, with a display name",
        who: person("2d"),
        content: JSON.stringify({ name: 123, display_name: "Alice" }),
        name: "Alice",
      },
      {
        id: "padded",
        who: person("2e"),
        content: JSON.stringify({ name: "  alice  " }),
        name: "alice",
      },
    ]);
  });

  test("a NIP-05 that isn't text, or isn't a NIP-05, changes no name", async () => {
    // The hook reads no NIP-05, so one filled in wrongly can't stop it.
    for (const [index, nip05] of [
      0,
      false,
      null,
      123,
      "no at sign",
      {},
    ].entries())
      await names([
        {
          id: "with a name",
          who: person(`3${index}`),
          content: JSON.stringify({ nip05, name: "Max" }),
          name: "Max",
        },
        {
          id: "alone",
          who: person(`4${index}`),
          content: JSON.stringify({ nip05 }),
        },
      ]);
  });

  test("names nobody whose kind 0 isn't an object", async () => {
    await names([
      { id: "the number 5", who: person("50"), content: "5" },
      { id: "a string", who: person("51"), content: '"bob"' },
      { id: "true", who: person("52"), content: "true" },
      { id: "an array", who: person("53"), content: "[1,2]" },
      { id: "not JSON", who: person("54"), content: "not json at all" },
    ]);
  });

  test("shows a name as one clean line", async () => {
    await names([
      {
        id: "clean",
        who: person("60"),
        content: JSON.stringify({
          display_name: "  Eve\n\t\u001b[2J(admin) " + "x".repeat(60),
        }),
        name: `Eve [2J(admin) ${"x".repeat(16)}…`,
      },
      {
        id: "just short enough",
        who: person("61"),
        content: JSON.stringify({ display_name: "n".repeat(32) }),
        name: "n".repeat(32),
      },
      {
        id: "one too long",
        who: person("62"),
        content: JSON.stringify({ display_name: "n".repeat(33) }),
        name: `${"n".repeat(31)}…`,
      },
      {
        id: "only a space",
        who: person("63"),
        content: JSON.stringify({ name: " " }),
      },
    ]);
  });

  test("falls back for a pubkey that isn't a key, and finds one written in capitals", async () => {
    const eventStore = new EventStore();
    await storeProfiles(eventStore, [
      { who: people.alice, content: { display_name: "Alice Ames" } },
      { who: people.bob1, content: { display_name: "Bob" } },
    ]);
    const controller = { eventStore } as unknown as MarmotController;
    function Inside() {
      const found = useProfiles(["", "not-a-key", BOB, ALICE]);
      return (
        <box flexDirection="column">
          <text>{`empty: ${useDisplayName("", "someone")}`}</text>
          <text>{`junk: ${useDisplayName("not-a-key", "someone")}`}</text>
          <text>{`too short: ${useDisplayName("ab".repeat(31), "someone")}`}</text>
          <text>{`padded: ${useDisplayName(` ${ALICE} `, "someone")}`}</text>
          <text>{`capitals: ${useDisplayName(BOB.toUpperCase(), "someone")}`}</text>
          <text>{`useProfiles: ${[...found.keys()].length} of 4`}</text>
        </box>
      );
    }
    function Rows() {
      return (
        <MarmotProvider controller={controller}>
          <Inside />
        </MarmotProvider>
      );
    }
    const ui = await testRender(<Rows />, { width: 60, height: 8 });
    open.push(ui);
    let frame = "";
    await act(async () => {
      frame = await ui.waitForFrame((screen) =>
        screen.includes("capitals: Bob"),
      );
    });
    expect(lines(frame).slice(0, 6)).toEqual([
      "empty: someone",
      "junk: someone",
      "too short: someone",
      "padded: someone",
      "capitals: Bob",
      "useProfiles: 2 of 4",
    ]);
  });

  test("shows a name once its kind 0 arrives", async () => {
    const who = person("70");
    const pubkey = await who.signer.getPublicKey();
    const eventStore = new EventStore();
    const controller = { eventStore } as unknown as MarmotController;
    function Row() {
      return (
        <text>{`late: ${useDisplayName(pubkey, npubShort(pubkey))}`}</text>
      );
    }
    const ui = await testRender(
      <MarmotProvider controller={controller}>
        <Row />
      </MarmotProvider>,
      { width: 60, height: 4 },
    );
    open.push(ui);
    await act(async () => {
      await ui.flush();
    });
    expect(lines(ui.captureCharFrame())[0]).toBe(`late: ${npubShort(pubkey)}`);

    await act(async () => {
      await eventStore.add(
        await kind0(who, { display_name: "Late Arrival" }, 2),
      );
      await ui.waitForFrame((screen) => screen.includes("Late Arrival"));
    });
    expect(lines(ui.captureCharFrame())[0]).toBe("late: Late Arrival");
  });
});
