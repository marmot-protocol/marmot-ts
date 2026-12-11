import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import {
  naddrEncode,
  neventEncode,
  noteEncode,
  nprofileEncode,
  npubEncode,
} from "applesauce-core/helpers/pointers";
import { tagPubkeyMentions } from "applesauce-core/operations/content";

import { copyMessageText } from "./copy-message.js";
import {
  chunkContent,
  mentionedPubkeys,
  type ContentChunk,
} from "./message-content.js";

const key = (label: string) => createHash("sha256").update(label).digest("hex");
const ALICE = key("alice");
const BOB = key("bob");
const npub = npubEncode(ALICE);
const nprofile = nprofileEncode({
  pubkey: BOB,
  relays: ["wss://relay.example"],
});
const note = noteEncode("0".repeat(64));
const nevent = neventEncode({
  id: "1".repeat(64),
  relays: ["wss://r.example"],
});
const naddr = naddrEncode({ pubkey: BOB, kind: 30023, identifier: "abc" });
const broken = npub.slice(0, -1) + (npub.endsWith("q") ? "r" : "q");

const text = (value: string): ContentChunk => ({ kind: "text", text: value });
const mention = (pubkey: string): ContentChunk => ({ kind: "mention", pubkey });
const link = (value: string): ContentChunk => ({ kind: "link", text: value });

/** The pubkeys the library gives a `p` tag for `content`. */
function tagged(content: string): string[] {
  const draft = tagPubkeyMentions()({
    kind: 9,
    created_at: 1,
    content,
    tags: [],
  });
  if (draft instanceof Promise) throw new Error("expected a draft");
  return draft.tags.filter((tag) => tag[0] === "p").map((tag) => tag[1]);
}

describe("chunkContent", () => {
  test("splits the text around a person's link", () => {
    expect(chunkContent(`hi nostr:${npub} there`)).toEqual([
      text("hi "),
      mention(ALICE),
      text(" there"),
    ]);
  });

  test("reads every spelling of a person's link, as the library does", () => {
    expect(chunkContent(`my key is ${npub}`)).toEqual([
      text("my key is "),
      mention(ALICE),
    ]);
    expect(chunkContent(`NOSTR:${npub.toUpperCase()}`)).toEqual([
      mention(ALICE),
    ]);
    expect(chunkContent(`hey nostr:${nprofile}, look`)).toEqual([
      text("hey "),
      mention(BOB),
      text(", look"),
    ]);
    // At the start, after whitespace, after a newline or after " (".
    for (const around of ["", "thanks ", "(\n", "thanks ("]) {
      const chunks = chunkContent(`${around}nostr:${npub}!`) ?? [];
      expect(
        chunks.some(
          (chunk) => chunk.kind === "mention" && chunk.pubkey === ALICE,
        ),
      ).toBe(true);
    }
  });

  test("needs no text before or after a link, and finds two in a row", () => {
    expect(chunkContent(`nostr:${npub}`)).toEqual([mention(ALICE)]);
    expect(chunkContent(`hi nostr:${npub}`)).toEqual([
      text("hi "),
      mention(ALICE),
    ]);
    // Only punctuation, or nothing at all, between them.
    expect(chunkContent(`nostr:${npub}, nostr:${npub}`)).toEqual([
      mention(ALICE),
      text(", "),
      mention(ALICE),
    ]);
    // A link glued to a second one no longer decodes, here as in the
    // library's tags: Applesauce reads the first letters of the second as
    // part of the first, and finds the checksum wrong.
    expect(tagged(`nostr:${npub}${npub}`)).toEqual([]);
    expect(chunkContent(`nostr:${npub}${npub}`)).toBeUndefined();
  });

  test("keeps a link to an event as it was written", () => {
    expect(chunkContent(`see nostr:${note}`)).toEqual([
      text("see "),
      link(`nostr:${note}`),
    ]);
    expect(chunkContent(`see ${nevent} and nostr:${naddr}.`)).toEqual([
      text("see "),
      link(nevent),
      text(" and "),
      link(`nostr:${naddr}`),
      text("."),
    ]);
  });

  test("leaves what isn't a link as text", () => {
    const npubLike = "nostr:" + npub;
    for (const content of [
      "just words",
      "",
      "nostr: is a protocol and npub1 is an encoding",
      `oops nostr:${broken}`,
      "nostr:npub1short",
      `"${npubLike}"`,
      `@${npubLike}`,
      `(${npubLike})`,
      `x${npubLike}`,
      `https://example.com/?u=${npubLike}`,
      `https://njump.me/${npub}`,
    ])
      expect(chunkContent(content)).toBeUndefined();

    // A link glued to letters from the key's alphabet doesn't decode.
    expect(tagged(`nostr:${npub}see`)).toEqual([]);
    expect(chunkContent(`nostr:${npub}see`)).toBeUndefined();
  });

  test("shows exactly the people the library tags, and no others", () => {
    const contents = [
      `hi nostr:${npub}`,
      `my key is ${npub}`,
      `NOSTR:${npub.toUpperCase()}`,
      `hey nostr:${nprofile}, look`,
      `thanks (nostr:${npub}) a lot`,
      `one nostr:${npub} two nostr:${nprofile} three nostr:${npub}`,
      "nostr:" + npub,
      `oops nostr:${broken}`,
      `"${npub}"`,
      `@${npub}`,
      `x${npub}`,
      `https://example.com/?u=nostr:${npub}`,
      "plain",
    ];
    for (const content of contents)
      expect(mentioned(chunkContent(content))).toEqual(tagged(content));

    // The one place they differ: the library also tags the author of an
    // `naddr` link, which names an event and is shown as one here.
    expect(tagged(`read nostr:${naddr}`)).toEqual([BOB]);
    expect(mentioned(chunkContent(`read nostr:${naddr}`))).toEqual([]);
  });

  test("splits each message once", () => {
    const content = `hi nostr:${npub}`;
    const first = chunkContent(content);
    expect(chunkContent(content)).toBe(first);
    expect(chunkContent(`${content}.`)).not.toBe(first);
    expect(chunkContent("plain")).toBe(chunkContent("plain"));
  });

  test("is still right for a message that fell out of the cache", () => {
    const early = `early nostr:${npub}`;
    const expected = chunkContent(early);
    for (let i = 0; i < 2000; i++)
      chunkContent(`filler ${i} nostr:${nprofile} ${npub}`);
    expect(chunkContent(early)).toEqual(expected);
    // Nothing is held for the fillers after they were split again.
    expect(chunkContent("filler 0 nostr:" + nprofile)).toBeDefined();
  });
});

describe("mentionedPubkeys", () => {
  test("lists each person once, in order of first appearance", () => {
    const chunks = chunkContent(
      `nostr:${nprofile} and nostr:${npub}, again nostr:${npub} and nostr:${note} and nostr:${nprofile}`,
    );
    expect(mentionedPubkeys(chunks!)).toEqual([BOB, ALICE]);
    expect(mentionedPubkeys(chunkContent(`see ${note}`)!)).toEqual([]);
  });
});

describe("copyMessageText", () => {
  test("copies the message as it was written, mentions included", async () => {
    const content = `hi nostr:${npub} and ${nprofile}, see ${note}`;
    const copied: string[] = [];
    const copy = async (value: string) => {
      copied.push(value);
      return true;
    };

    expect(await copyMessageText({ content }, copy)).toBe(true);
    expect(copied).toEqual([content]);
  });

  test("copies nothing when the message has no text", async () => {
    let calls = 0;
    const copy = async () => {
      calls++;
      return true;
    };

    expect(await copyMessageText({ content: "" }, copy)).toBe(false);
    expect(calls).toBe(0);
  });
});

function mentioned(chunks: ReturnType<typeof chunkContent>): string[] {
  return chunks ? mentionedPubkeys(chunks) : [];
}
