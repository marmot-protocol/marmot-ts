import "fake-indexeddb/auto";
import { expect, it } from "vitest";
import { runMediaCacheConformance } from "../../../client/media/__tests__/media-cache-conformance.js";
import { encryptedMediaCache } from "../../../client/media/encrypted-media-cache.js";
import { indexedDBMediaCache } from "../media-cache.js";

let counter = 0;

runMediaCacheConformance("indexeddb", async () =>
  indexedDBMediaCache({ prefix: `media${counter++}` }),
);
runMediaCacheConformance("encrypted indexeddb", async () =>
  encryptedMediaCache(indexedDBMediaCache({ prefix: `media${counter++}` }), {
    key: new Uint8Array(32).fill(3),
  }),
);

const G = "ab".repeat(32);
const H = "cd".repeat(32);

it("persists across connections in its own database", async () => {
  const prefix = `media${counter++}`;
  const first = indexedDBMediaCache({ prefix });
  const body = Uint8Array.of(1, 2, 3);
  await first.put(
    {
      groupId: G,
      hash: H,
      plaintextSha256: "ee".repeat(32),
      kind: "attachment",
      size: 3,
      storedAt: 5,
    },
    body,
  );
  await first.close!();
  const second = indexedDBMediaCache({ prefix });
  expect(await second.get(G, H)).toEqual(body);
  expect(await second.list()).toEqual([
    expect.objectContaining({ groupId: G, hash: H, size: 3, storedAt: 5 }),
  ]);
  expect((await indexedDB.databases()).map((db) => db.name)).toContain(
    `${prefix}:media`,
  );
  await second.close!();
});

it("rejects keys that are not lowercase hex", async () => {
  const cache = indexedDBMediaCache({ prefix: `media${counter++}` });
  await expect(cache.get("AB", H)).rejects.toThrow(/lowercase hex/);
  await expect(cache.delete(G, "x")).rejects.toThrow(/lowercase hex/);
});
