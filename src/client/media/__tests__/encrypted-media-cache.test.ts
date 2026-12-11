import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { describe, expect, it, vi } from "vitest";
import {
  encryptedMediaCache,
  mediaCacheKeyFromPassphrase,
  openMediaCacheBody,
  openMediaCachePayload,
  sealMediaCacheBody,
  sealMediaCachePayload,
} from "../encrypted-media-cache.js";
import type { MediaCacheBackend } from "../media-cache.js";
import { memoryMediaCache } from "../memory.js";
import { runMediaCacheConformance } from "./media-cache-conformance.js";

runMediaCacheConformance("encrypted memory", async () =>
  encryptedMediaCache(memoryMediaCache(), { key: new Uint8Array(32).fill(1) }),
);

// Format v1 vectors (design doc section 7). Confirmed by an independent
// RustCrypto implementation; the payload layer by MDK's OpenSSL writer and
// the C2SP age STREAM vectors.
const APP_KEY = hexToBytes(
  "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
);
const FILE_ID = hexToBytes("f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff");
const G = "aa".repeat(32);
const H = "bb".repeat(32);
const HEADER = "6d61726d6f746d6301f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff";
const FILE_KEY =
  "338f6d17261836933cbdd2ad1eb5074210a19ee677628690497b37a1f4c20d33";
const PAYLOAD_KEY =
  "15abdaf977836c1f3a20cf04a579ef940d245b203633a6e64d1ec0306e6d363a";
const SEGMENT = 65536;
const SEALED_SEGMENT = SEGMENT + 16;

const bytes = (length: number, f: (i: number) => number) =>
  Uint8Array.from({ length }, (_, i) => f(i) & 0xff);
const hello = utf8ToBytes("hello marmot");
const twoSegments = bytes(65537, (i) => i);
const seal = (plaintext: Uint8Array, groupId = G, hash = H) =>
  sealMediaCacheBody(APP_KEY, groupId, hash, plaintext, FILE_ID);
const open = (blob: Uint8Array, keys = [APP_KEY], groupId = G, hash = H) =>
  openMediaCacheBody(keys, groupId, hash, blob);

async function collect(stream: ReadableStream<Uint8Array>) {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** A backend that returns `blob` for every key, as a stream of `chunk`-byte pieces. */
function fixed(blob: Uint8Array, chunk = 1000): MediaCacheBackend {
  const inner = memoryMediaCache();
  return {
    ...inner,
    get: async () => blob.slice(),
    getStream: async () => {
      let offset = 0;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset >= blob.length) return controller.close();
          controller.enqueue(blob.slice(offset, (offset += chunk)));
        },
      });
    },
  };
}

describe("encryptedMediaCache format v1", () => {
  it("matches the published vectors", () => {
    const info = utf8ToBytes(`marmot-media-cache-v1\0${G}\0${H}`);
    const fileKey = hkdf(sha256, APP_KEY, FILE_ID, info, 32);
    expect(bytesToHex(fileKey)).toBe(FILE_KEY);
    expect(
      bytesToHex(
        hkdf(sha256, fileKey, hexToBytes(HEADER), utf8ToBytes("payload"), 32),
      ),
    ).toBe(PAYLOAD_KEY);

    expect(bytesToHex(seal(hello))).toBe(
      HEADER + "ac83125e027d6180d75a3fcc6757b4de17e1f81f69a8637cf38dca07",
    );
    expect(bytesToHex(seal(new Uint8Array()))).toBe(
      HEADER + "c0b46604374e14fd5918156829c7d3e5",
    );
    const two = seal(twoSegments);
    expect(two.length).toBe(65594);
    expect(bytesToHex(sha256(two))).toBe(
      "9870b85e325db8958919ddf332f3453774dbeaef2a7ecc9951ef40592f8caa8f",
    );
    expect(bytesToHex(two.subarray(-17))).toBe(
      "969bf752aa210061e1176ff70dfc3abe2a",
    );
    const full = seal(bytes(65536, (i) => i * 7));
    expect(full.length).toBe(65577);
    expect(bytesToHex(sha256(full))).toBe(
      "7d9be35d44b7f11af2b76542ea594df79d6f0ead8270dd22ad5a227960380af2",
    );
    const three = seal(bytes(200000, (i) => i * 31 + Math.floor(i / 251)));
    expect(three.length).toBe(200089);
    expect(bytesToHex(sha256(three))).toBe(
      "a908d8d7f5bf3ace3d5d0573b2b782df39a6520ac3717fd0c0d566de1376c01b",
    );
  });

  it("seals payloads byte-identically to MDK's media-store writer", () => {
    // MDK `MediaFileWriter::new(file_key = FILE_KEY, file_id = FILE_ID)`:
    // header "mdkmedia" || 1 || file id, same payload derivation.
    const header = hexToBytes("6d646b6d6564696101" + bytesToHex(FILE_ID));
    const key = hkdf(
      sha256,
      hexToBytes(FILE_KEY),
      header,
      utf8ToBytes("payload"),
      32,
    );
    const mdk = (plaintext: Uint8Array) =>
      bytesToHex(
        sha256(
          new Uint8Array([...header, ...sealMediaCachePayload(key, plaintext)]),
        ),
      );
    expect(mdk(hello)).toBe(
      "380382f88fcebad73d327f80311883ae35b63baa9d660eecf2fc4d5b7eee38f2",
    );
    expect(mdk(new Uint8Array())).toBe(
      "795f132e57cac387b78ba64d8aec80ace63c97f25a147afcacb0ce497f4df164",
    );
    expect(mdk(twoSegments)).toBe(
      "6da7eb0f9daba245d4651367436df27fc123c25ef41f9d95ecdaf8c189813772",
    );
    expect(mdk(bytes(200000, (i) => i * 31 + Math.floor(i / 251)))).toBe(
      "8e17fb952dacf0da44e1a4383019c783ca733a06900a6ce81925f768c2f183e6",
    );
  });

  it("round trips at segment boundaries", () => {
    for (const length of [
      0,
      1,
      SEGMENT - 1,
      SEGMENT,
      SEGMENT + 1,
      2 * SEGMENT,
      3 * SEGMENT + 5,
    ]) {
      const plaintext = bytes(length, (i) => i * 13);
      const blob = sealMediaCacheBody(APP_KEY, G, H, plaintext);
      const segments = Math.max(1, Math.ceil(length / SEGMENT));
      expect(blob.length).toBe(25 + length + 16 * segments);
      expect(open(blob)).toEqual(plaintext);
    }
  });

  it("uses a fresh file id, so a fresh key, per write", () => {
    const a = sealMediaCacheBody(APP_KEY, G, H, hello);
    const b = sealMediaCacheBody(APP_KEY, G, H, hello);
    expect(bytesToHex(a.subarray(9, 25))).not.toBe(
      bytesToHex(b.subarray(9, 25)),
    );
    expect(bytesToHex(a.subarray(25))).not.toBe(bytesToHex(b.subarray(25)));
  });

  it("rejects every tampered, truncated, reordered or moved blob", () => {
    const blob = seal(twoSegments);
    const flip = (at: number) => {
      const copy = blob.slice();
      copy[at]! ^= 1;
      return copy;
    };
    const first = blob.subarray(25, 25 + SEALED_SEGMENT);
    const second = blob.subarray(25 + SEALED_SEGMENT);
    const cases: Record<string, Uint8Array> = {
      magic: flip(0),
      version: flip(8),
      "file id": flip(9),
      "first segment": flip(25),
      "first tag": flip(25 + SEALED_SEGMENT - 1),
      "last segment": flip(25 + SEALED_SEGMENT),
      "last tag": flip(blob.length - 1),
      "dropped last segment": blob.subarray(0, 25 + SEALED_SEGMENT),
      "truncated last segment": blob.subarray(0, blob.length - 1),
      "header only": blob.subarray(0, 25),
      "short header": blob.subarray(0, 24),
      "appended byte": new Uint8Array([...blob, 0]),
      "appended empty segment": new Uint8Array([
        ...blob,
        ...new Uint8Array(16),
      ]),
      "swapped segments": new Uint8Array([
        ...blob.subarray(0, 25),
        ...second,
        ...first,
      ]),
    };
    for (const [name, tampered] of Object.entries(cases))
      expect(open(tampered), name).toBeUndefined();
    expect(
      open(blob, [APP_KEY], "cc".repeat(32)),
      "other group",
    ).toBeUndefined();
    expect(
      open(blob, [APP_KEY], G, "cc".repeat(32)),
      "other hash",
    ).toBeUndefined();
    expect(open(blob, [new Uint8Array(32)]), "wrong key").toBeUndefined();
    expect(open(blob, [new Uint8Array(32), APP_KEY]), "previous key").toEqual(
      twoSegments,
    );
  });

  it("rejects a final segment presented as non-final and vice versa", () => {
    const key = hexToBytes(PAYLOAD_KEY);
    // A one-segment payload of a full segment re-labelled as the first of
    // two: the final flag differs, so the first segment fails.
    const full = sealMediaCachePayload(
      key,
      bytes(SEGMENT, (i) => i),
    );
    const tail = sealMediaCachePayload(
      key,
      bytes(SEGMENT + 1, (i) => i),
    ).subarray(SEALED_SEGMENT);
    expect(
      openMediaCachePayload(key, new Uint8Array([...full, ...tail])),
    ).toBeUndefined();
    // The first segment of a two-segment payload alone is not final.
    const two = sealMediaCachePayload(
      key,
      bytes(SEGMENT + 1, (i) => i),
    );
    expect(
      openMediaCachePayload(key, two.subarray(0, SEALED_SEGMENT)),
    ).toBeUndefined();
    expect(openMediaCachePayload(key, two)).toEqual(
      bytes(SEGMENT + 1, (i) => i),
    );
  });
});

describe("encryptedMediaCache", () => {
  const entry = (body: Uint8Array) => ({
    groupId: G,
    hash: H,
    plaintextSha256: bytesToHex(sha256(body)),
    kind: "attachment" as const,
    size: body.length,
    storedAt: 1,
  });

  it("never hands plaintext to the inner backend and keeps metadata", async () => {
    const inner = memoryMediaCache();
    const put = vi.spyOn(inner, "put");
    const cache = encryptedMediaCache(inner, { key: APP_KEY });
    const body = bytes(100_000, (i) => i * 3);
    await cache.put(entry(body), body);
    const stored = put.mock.calls[0]![1];
    expect(stored.length).toBe(25 + 100_000 + 32);
    expect(bytesToHex(stored).includes(bytesToHex(body.subarray(0, 32)))).toBe(
      false,
    );
    expect(await inner.list(G)).toEqual([
      expect.objectContaining({
        size: 100_000,
        plaintextSha256: entry(body).plaintextSha256,
      }),
    ]);
    expect(await cache.get(G, H)).toEqual(body);
    expect(await collect((await cache.getStream!(G, H))!)).toEqual(body);
  });

  it("reads with previous keys and misses with an unknown key", async () => {
    const inner = memoryMediaCache();
    const oldKey = new Uint8Array(32).fill(7);
    await encryptedMediaCache(inner, { key: oldKey }).put(entry(hello), hello);
    const rotated = encryptedMediaCache(inner, {
      key: APP_KEY,
      previousKeys: [oldKey],
    });
    expect(await rotated.get(G, H)).toEqual(hello);
    expect(await collect((await rotated.getStream!(G, H))!)).toEqual(hello);
    const other = encryptedMediaCache(inner, { key: APP_KEY });
    expect(await other.get(G, H)).toBeUndefined();
    expect(await other.getStream!(G, H)).toBeUndefined();
    // A read error never deletes.
    expect(await inner.list(G)).toHaveLength(1);
  });

  it("streams multi-segment bodies from any chunking", async () => {
    for (const length of [0, 1, SEGMENT, SEGMENT + 1, 3 * SEGMENT + 5]) {
      const plaintext = bytes(length, (i) => i * 11);
      const blob = seal(plaintext);
      for (const chunk of [1 + (length % 7), 4096, SEALED_SEGMENT, 1 << 20]) {
        if (chunk === 1 + (length % 7) && length > SEGMENT) continue;
        const stream = await encryptedMediaCache(fixed(blob, chunk), {
          key: APP_KEY,
        }).getStream!(G, H);
        expect(await collect(stream!), `${length}/${chunk}`).toEqual(plaintext);
      }
    }
  });

  it("streams from get() when the inner backend cannot stream", async () => {
    const inner = memoryMediaCache();
    const cache = encryptedMediaCache(
      { ...inner, getStream: undefined },
      { key: APP_KEY },
    );
    await cache.put(entry(twoSegments), twoSegments);
    expect(await collect((await cache.getStream!(G, H))!)).toEqual(twoSegments);
  });

  it("misses on a bad first segment and errors on a bad later one", async () => {
    const blob = seal(bytes(3 * SEGMENT, (i) => i));
    const key = { key: APP_KEY };
    const badFirst = blob.slice();
    badFirst[30]! ^= 1;
    expect(
      await encryptedMediaCache(fixed(badFirst), key).getStream!(G, H),
    ).toBeUndefined();
    expect(
      await encryptedMediaCache(fixed(blob.subarray(0, 25)), key).getStream!(
        G,
        H,
      ),
    ).toBeUndefined();
    expect(
      await encryptedMediaCache(fixed(blob.subarray(0, 40)), key).getStream!(
        G,
        H,
      ),
    ).toBeUndefined();

    const badLater = blob.slice();
    badLater[25 + 2 * SEALED_SEGMENT]! ^= 1;
    const truncated = blob.subarray(0, 25 + 2 * SEALED_SEGMENT);
    const reordered = new Uint8Array([
      ...blob.subarray(0, 25 + SEALED_SEGMENT),
      ...blob.subarray(25 + 2 * SEALED_SEGMENT),
      ...blob.subarray(25 + SEALED_SEGMENT, 25 + 2 * SEALED_SEGMENT),
    ]);
    const trailingTag = new Uint8Array([...blob, ...new Uint8Array(16)]);
    for (const tampered of [badLater, truncated, reordered, trailingTag]) {
      const stream = await encryptedMediaCache(fixed(tampered, 5000), key)
        .getStream!(G, H);
      expect(stream).toBeDefined();
      await expect(collect(stream!)).rejects.toThrow(/authentication/);
    }
  });

  it("delegates metadata, pins and management", async () => {
    const inner = memoryMediaCache();
    const cache = encryptedMediaCache(inner, { key: APP_KEY });
    expect(typeof cache.pin).toBe("function");
    expect(
      encryptedMediaCache(
        { ...inner, pin: undefined, touch: undefined },
        { key: APP_KEY },
      ).pin,
    ).toBeUndefined();
    const pin = vi.spyOn(inner, "pin");
    cache.pin!(G, H)();
    expect(pin).toHaveBeenCalledWith(G, H);
  });

  it("wipes its key copies on close and refuses later use", async () => {
    const key = APP_KEY.slice();
    const cache = encryptedMediaCache(memoryMediaCache(), { key });
    await cache.put(entry(hello), hello);
    key.fill(0);
    // The wrapper holds its own copy.
    expect(await cache.get(G, H)).toEqual(hello);
    await cache.close!();
    await expect(cache.get(G, H)).rejects.toThrow(/closed/);
    await expect(cache.put(entry(hello), hello)).rejects.toThrow(/closed/);
  });

  it("requires 32-byte keys", () => {
    const inner = memoryMediaCache();
    expect(() =>
      encryptedMediaCache(inner, { key: new Uint8Array(16) }),
    ).toThrow(/32 bytes/);
    expect(() =>
      encryptedMediaCache(inner, {
        key: APP_KEY,
        previousKeys: [new Uint8Array(31)],
      }),
    ).toThrow(/32 bytes/);
  });
});

describe("mediaCacheKeyFromPassphrase", () => {
  it("derives the published vector", async () => {
    const salt = hexToBytes("0102030405060708090a0b0c0d0e0f10");
    expect(
      bytesToHex(
        await mediaCacheKeyFromPassphrase("correct horse battery staple", salt),
      ),
    ).toBe("d4b00c81da2c68a7ca5db0a13521c942c2287ff8b30befb8e9d8db0bf649a491");
    // NFKC: a precomposed and a decomposed "é" derive the same key.
    expect(await mediaCacheKeyFromPassphrase("café", salt)).toEqual(
      await mediaCacheKeyFromPassphrase("café", salt),
    );
    await expect(
      mediaCacheKeyFromPassphrase("x", new Uint8Array(8)),
    ).rejects.toThrow(/salt/);
  });
});
