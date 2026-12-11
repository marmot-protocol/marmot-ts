import { describe, expect, it } from "vitest";
import type { MediaCacheEntry } from "../media-cache.js";
import { memoryMediaCache } from "../memory.js";
import { runMediaCacheConformance } from "./media-cache-conformance.js";

runMediaCacheConformance("memory", async () => memoryMediaCache());

const G = "aa".repeat(32);
const H = (n: number) => n.toString(16).padStart(2, "0").repeat(32);
const put = (
  cache: ReturnType<typeof memoryMediaCache>,
  n: number,
  size: number,
  kind: MediaCacheEntry["kind"] = "attachment",
) =>
  cache.put(
    {
      groupId: G,
      hash: H(n),
      plaintextSha256: "ee".repeat(32),
      kind,
      size,
      storedAt: Date.now(),
    },
    new Uint8Array(size).fill(n),
  );
const hashes = async (cache: ReturnType<typeof memoryMediaCache>) =>
  (await cache.list(G)).map((e) => e.hash).sort();

describe("memoryMediaCache", () => {
  it("defaults to 64 MiB", async () => {
    const cache = memoryMediaCache();
    await expect(put(cache, 1, 64 * 1024 * 1024 + 1)).rejects.toThrow(
      /entry limit/,
    );
  });

  it("evicts the least recently used attachments over maxBytes", async () => {
    const cache = memoryMediaCache({ maxBytes: 10 });
    await put(cache, 1, 4);
    await put(cache, 2, 4);
    await cache.get(G, H(1));
    await put(cache, 3, 4);
    expect(await hashes(cache)).toEqual([H(1), H(3)]);
  });

  it("evicts over maxEntries and ignores group images", async () => {
    const cache = memoryMediaCache({ maxEntries: 2, maxBytes: 8 });
    await put(cache, 9, 8, "group-image");
    await put(cache, 1, 1);
    await put(cache, 2, 1);
    await put(cache, 3, 1);
    expect(await hashes(cache)).toEqual([H(2), H(3), H(9)]);
  });

  it("refuses bodies over maxEntryBytes", async () => {
    const cache = memoryMediaCache({ maxEntryBytes: 2 });
    await expect(put(cache, 1, 3)).rejects.toThrow();
    expect(await cache.list()).toEqual([]);
  });

  it("asks a custom policy, then falls back to least recently used", async () => {
    const seen: { entries: string[]; over: unknown }[] = [];
    const cache = memoryMediaCache({
      maxBytes: 4,
      evict: (entries, over) => {
        seen.push({ entries: entries.map((e) => e.hash), over });
        // Prefer the newest older entry.
        return entries.slice(-1);
      },
    });
    await put(cache, 1, 2);
    await put(cache, 2, 2);
    await put(cache, 3, 2);
    expect(seen).toEqual([
      { entries: [H(1), H(2)], over: { bytes: 2, entries: 0 } },
    ]);
    expect(await hashes(cache)).toEqual([H(1), H(3)]);
    // A policy that picks nothing still ends within the limit.
    const lazy = memoryMediaCache({ maxBytes: 4, evict: () => [] });
    await put(lazy, 1, 2);
    await put(lazy, 2, 2);
    await put(lazy, 3, 2);
    expect(await hashes(lazy)).toEqual([H(2), H(3)]);
  });

  it("does not evict pinned bodies until released", async () => {
    const cache = memoryMediaCache({ maxBytes: 4 });
    await put(cache, 1, 2);
    const release = cache.pin!(G, H(1));
    await put(cache, 2, 2);
    await put(cache, 3, 2);
    expect(await hashes(cache)).toEqual([H(1), H(3)]);
    release();
    release();
    await put(cache, 4, 2);
    expect(await hashes(cache)).toEqual([H(3), H(4)]);
  });

  it("zero-fills deleted, cleared and evicted bodies", async () => {
    const stored: Uint8Array[] = [];
    const cache = memoryMediaCache({ maxBytes: 2 });
    const original = Uint8Array.prototype.slice;
    Uint8Array.prototype.slice = function (...args) {
      const copy = original.apply(this, args);
      stored.push(copy);
      return copy;
    };
    try {
      await put(cache, 1, 2);
      await put(cache, 2, 2);
    } finally {
      Uint8Array.prototype.slice = original;
    }
    await cache.delete(G, H(2));
    expect(stored.every((b) => b.every((v) => v === 0))).toBe(true);
  });

  it("reports usage", async () => {
    const cache = memoryMediaCache();
    await put(cache, 1, 3);
    await put(cache, 2, 2, "group-image");
    expect(await cache.estimate!()).toEqual({ usage: 5 });
  });
});
