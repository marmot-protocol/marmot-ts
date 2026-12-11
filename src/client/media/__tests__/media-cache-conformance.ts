/**
 * Conformance tests for {@link MediaCacheBackend} implementations. Call from
 * a vitest file with a factory that returns a fresh, empty backend each time.
 *
 * ```ts
 * import { runMediaCacheConformance } from "./media-cache-conformance.js";
 * runMediaCacheConformance("my backend", async () => myBackend());
 * ```
 *
 * @module @category Client - Media Cache
 */
import { describe, expect, it } from "vitest";
import type { MediaCacheBackend, MediaCacheEntry } from "../media-cache.js";

const G1 = "aa".repeat(32);
const G2 = "bb".repeat(32);
const H = (n: number) => n.toString(16).padStart(2, "0").repeat(32);

function entry(
  groupId: string,
  hash: string,
  body: Uint8Array,
  kind: MediaCacheEntry["kind"] = "attachment",
): Omit<MediaCacheEntry, "lastAccessedAt"> {
  return {
    groupId,
    hash,
    plaintextSha256: "ee".repeat(32),
    kind,
    size: body.length,
    storedAt: 1_000,
  };
}

const body = (...values: number[]) => Uint8Array.from(values);

async function read(stream: ReadableStream<Uint8Array> | undefined) {
  if (!stream) return undefined;
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export function runMediaCacheConformance(
  name: string,
  create: () => Promise<MediaCacheBackend>,
): void {
  describe(`${name} media cache conformance`, () => {
    it("puts, gets, streams and lists metadata", async () => {
      const cache = await create();
      await cache.put(entry(G1, H(1), body(1, 2, 3)), body(1, 2, 3));
      await cache.put(entry(G1, H(2), body(4), "group-image"), body(4));
      await cache.put(entry(G2, H(1), body(5, 6)), body(5, 6));
      expect(await cache.get(G1, H(1))).toEqual(body(1, 2, 3));
      expect(await cache.get(G1, H(9))).toBeUndefined();
      expect(await cache.get(G2, H(2))).toBeUndefined();
      if (cache.getStream) {
        expect(await read(await cache.getStream(G2, H(1)))).toEqual(body(5, 6));
        expect(await cache.getStream(G2, H(9))).toBeUndefined();
      }
      const listed = await cache.list(G1);
      expect(
        listed
          .map(({ groupId, hash, kind, size, plaintextSha256, storedAt }) => ({
            groupId,
            hash,
            kind,
            size,
            plaintextSha256,
            storedAt,
          }))
          .sort((a, b) => a.hash.localeCompare(b.hash)),
      ).toEqual([
        { ...entry(G1, H(1), body(1, 2, 3)) },
        { ...entry(G1, H(2), body(4), "group-image") },
      ]);
      for (const e of listed) expect(typeof e.lastAccessedAt).toBe("number");
      expect(await cache.list()).toHaveLength(3);
      expect((await cache.groups()).sort()).toEqual([G1, G2]);
      expect(await cache.list("cc".repeat(32))).toEqual([]);
    });

    it("returns bodies the caller may change", async () => {
      const cache = await create();
      const original = body(1, 2, 3);
      await cache.put(entry(G1, H(1), original), original);
      original.fill(0);
      const read = (await cache.get(G1, H(1)))!;
      expect(read).toEqual(body(1, 2, 3));
      read.fill(9);
      expect(await cache.get(G1, H(1))).toEqual(body(1, 2, 3));
    });

    it("replaces a body atomically", async () => {
      const cache = await create();
      await cache.put(entry(G1, H(1), body(1)), body(1));
      await cache.put(entry(G1, H(1), body(2, 2)), body(2, 2));
      expect(await cache.get(G1, H(1))).toEqual(body(2, 2));
      expect(await cache.list(G1)).toEqual([
        expect.objectContaining({ hash: H(1), size: 2 }),
      ]);
    });

    it("deletes idempotently and clears per group or entirely", async () => {
      const cache = await create();
      await cache.put(entry(G1, H(1), body(1)), body(1));
      await cache.put(entry(G1, H(2), body(2)), body(2));
      await cache.put(entry(G2, H(1), body(3)), body(3));
      await cache.delete(G1, H(1));
      await cache.delete(G1, H(1));
      await cache.delete(G2, H(9));
      expect(await cache.get(G1, H(1))).toBeUndefined();
      expect(await cache.list(G1)).toHaveLength(1);
      await cache.clear(G1);
      expect(await cache.list(G1)).toEqual([]);
      expect(await cache.groups()).toEqual([G2]);
      await cache.clear();
      expect(await cache.list()).toEqual([]);
      expect(await cache.groups()).toEqual([]);
    });

    it("records access times", async () => {
      const cache = await create();
      if (!cache.touch) return;
      await cache.put(entry(G1, H(1), body(1)), body(1));
      const before = (await cache.list(G1))[0]!.lastAccessedAt;
      await cache.touch(G1, H(1), before + 60_000);
      expect((await cache.list(G1))[0]!.lastAccessedAt).toBeGreaterThanOrEqual(
        before + 60_000,
      );
      await cache.touch(G1, H(9), 0);
    });
  });
}
