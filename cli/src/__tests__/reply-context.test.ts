import { expect, it } from "vitest";
import { replyContext } from "../reply-context.js";

it("resolves quoted authors only from a retained chat, ignoring forged author hints", async () => {
  const id = "1".repeat(64);
  const tags = [["q", id, "", "2".repeat(64)]];
  const parent = {
    id,
    pubkey: "3".repeat(64),
    kind: 9,
    tags: [],
    content: "parent",
    createdAt: 10,
  };
  expect(await replyContext(tags, { get: async () => parent })).toEqual({
    replyTo: { messageId: id, author: parent.pubkey, preview: "parent" },
  });
  for (const row of [
    undefined,
    { ...parent, kind: 7 },
    { ...parent, expiresAt: "1" },
  ])
    expect(await replyContext(tags, { get: async () => row })).toEqual({
      replyTo: { messageId: id },
    });
});
