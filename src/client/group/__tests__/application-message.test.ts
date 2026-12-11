import { getEventHash } from "applesauce-core/helpers/event";
import {
  neventEncode,
  noteEncode,
  npubEncode,
  nprofileEncode,
} from "applesauce-core/helpers/pointers";
import { beforeAll, describe, expect, it } from "vitest";

import { testAccount } from "../../../__tests__/helpers/test-accounts.js";
import { deserializeApplicationData } from "../../../core/application-rumor.js";
import {
  createApplicationMessageIntent,
  createChatRumor,
} from "../application-message.js";

const CREATED_AT = 1_700_000_000;

describe("createChatRumor", () => {
  let author: string;
  let alice: string;
  let bob: string;

  beforeAll(async () => {
    author = await testAccount(0).signer.getPublicKey();
    alice = await testAccount(1).signer.getPublicKey();
    bob = await testAccount(2).signer.getPublicKey();
  });

  const chat = (content: string, tags?: string[][]) =>
    createChatRumor({ pubkey: author, content, tags, created_at: CREATED_AT });

  it("tags an inline npub link without rewriting the content", () => {
    const content = `hi nostr:${npubEncode(alice)}`;
    const rumor = chat(content);

    expect(rumor.tags).toEqual([["p", alice]]);
    expect(rumor.content).toBe(content);
    // The tagged rumor is still a valid application message.
    expect(
      deserializeApplicationData(createApplicationMessageIntent(rumor).payload),
    ).toEqual(rumor);
  });

  it("tags an inline nprofile link and keeps its first relay as the hint", () => {
    const withRelays = nprofileEncode({
      pubkey: alice,
      relays: ["wss://relay.example", "wss://other.example"],
    });

    expect(chat(`hi nostr:${withRelays}`).tags).toEqual([
      ["p", alice, "wss://relay.example"],
    ]);
    expect(chat(`hi nostr:${nprofileEncode({ pubkey: alice })}`).tags).toEqual([
      ["p", alice],
    ]);
  });

  it("tags each mentioned pubkey once, in order of first appearance", () => {
    const content = [
      `nostr:${npubEncode(alice)}`,
      `nostr:${npubEncode(bob)}`,
      `nostr:${npubEncode(alice)}`,
      `nostr:${nprofileEncode({ pubkey: alice, relays: ["wss://a.example"] })}`,
    ].join(" ");

    expect(chat(content).tags).toEqual([
      ["p", alice, "wss://a.example"],
      ["p", bob],
    ]);
  });

  it("ignores references that are not valid npub or nprofile links", () => {
    const valid = npubEncode(alice);
    const wrongChecksum =
      valid.slice(0, -1) + (valid.endsWith("q") ? "r" : "q");
    const mixedCase = valid.slice(0, 12).toUpperCase() + valid.slice(12);

    for (const content of [
      `nostr:${wrongChecksum}`,
      "nostr:npub1short",
      `nostr:npub1${"q".repeat(59)}`,
      "nostr:npub1",
      `nostr:${mixedCase}`,
      `nostr:${valid.slice(0, 30)}`,
      // Events and addresses are not people.
      `nostr:${noteEncode("0".repeat(64))}`,
      `nostr:${neventEncode({ id: "1".repeat(64) })}`,
    ]) {
      expect(chat(content).tags, content).toEqual([]);
    }
  });

  it("only recognises a link at the start, after whitespace, or after ' ('", () => {
    const link = `nostr:${npubEncode(alice)}`;

    expect(chat(link).tags).toEqual([["p", alice]]);
    expect(chat(`hi ${link}`).tags).toEqual([["p", alice]]);
    expect(chat(`(${link})`).tags).toEqual([]);
    expect(chat(`hi (${link})`).tags).toEqual([["p", alice]]);
    expect(chat(`x${link}`).tags).toEqual([]);
    expect(chat(`@${link}`).tags).toEqual([]);
  });

  it("keeps the tags it was given and appends the mentions", () => {
    const reply = ["q", "0".repeat(64), "", bob];
    const imeta = ["imeta", "url", "https://example.com/a.png"];
    const sent = [
      ["ms", "123"],
      ["client-message-id", "id"],
    ];
    const tags = [reply, imeta, ...sent];

    const rumor = chat(`for you nostr:${npubEncode(alice)}`, tags);

    expect(rumor.tags).toEqual([reply, imeta, ...sent, ["p", alice]]);
    // The caller's array and its tags are not mutated.
    expect(tags).toEqual([reply, imeta, ...sent]);
    // Without a mention the tags pass through with the same contents.
    expect(chat("no mentions", tags).tags).toStrictEqual(tags);
  });

  it("leaves one p tag when the caller already tagged a mentioned pubkey", () => {
    expect(chat(`nostr:${npubEncode(bob)}`, [["p", bob]]).tags).toEqual([
      ["p", bob],
    ]);
    expect(chat(`nostr:${npubEncode(alice)}`, [["p", bob]]).tags).toEqual([
      ["p", bob],
      ["p", alice],
    ]);
    // A relay hint the caller set is kept over the link's.
    expect(
      chat(
        `nostr:${nprofileEncode({ pubkey: bob, relays: ["wss://a.example"] })}`,
        [["p", bob, "wss://mine.example"]],
      ).tags,
    ).toEqual([["p", bob, "wss://mine.example"]]);
  });

  it("computes the id after tagging", () => {
    const rumor = chat(`nostr:${npubEncode(alice)}`);

    expect(rumor.id).toBe(getEventHash(rumor));
    expect(rumor.id).not.toBe(getEventHash({ ...rumor, tags: [] }));
  });

  it("leaves a message without profile links as it was", () => {
    const rumor = chat("Hello team!");

    expect(rumor).toEqual({
      id: getEventHash({
        kind: 9,
        pubkey: author,
        created_at: CREATED_AT,
        content: "Hello team!",
        tags: [],
      }),
      kind: 9,
      pubkey: author,
      created_at: CREATED_AT,
      content: "Hello team!",
      tags: [],
    });
  });
});
