import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mediaClients } from "../../__tests__/helpers/media-clients.js";
import type { MediaCacheBackend } from "../media/media-cache.js";
import { memoryMediaCache } from "../media/memory.js";
import { RumorDatabase } from "../storage/database/message-database.js";

const text = (data: Uint8Array) => new TextDecoder().decode(data);

/** Replaces a cached body with other bytes, keeping its recorded metadata. */
async function tamper(cache: MediaCacheBackend, groupId: string, hash: string) {
  const [entry] = (await cache.list(groupId)).filter((e) => e.hash === hash);
  const { lastAccessedAt: _, ...rest } = entry!;
  await cache.put(rest, new TextEncoder().encode("tampered"));
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("client.media cache", () => {
  it("caches own sends unless cache is false", async () => {
    const f = await mediaClients();
    const cached = await f.sendToB("mine");
    const groupId = f.groupA.idStr;
    expect(text((await f.a.media.get(groupId, cached.messageId))!.data)).toBe(
      "mine",
    );
    const own = await f.a.media.download(groupId, cached.messageId);
    expect(own.source).toBe("cache");
    expect(f.fetches).toHaveLength(0);

    const uncached = await f.sendToB("not kept", { cache: false });
    expect(await f.a.media.has(groupId, uncached.messageId)).toBe(false);
    const items = await f.a.media.list(groupId);
    expect(
      items.map((item) => [item.messageId, item.cached, item.size]),
    ).toEqual(
      expect.arrayContaining([
        [cached.messageId, true, 4],
        [uncached.messageId, false, undefined],
      ]),
    );
    expect(await f.a.media.usage(groupId)).toEqual({
      entries: 1,
      bytes: 4,
      byKind: {
        attachment: { entries: 1, bytes: 4 },
        "group-image": { entries: 0, bytes: 0 },
      },
    });
  });

  it("downloads on a miss and reads the cache on a hit", async () => {
    const f = await mediaClients();
    const sent = await f.sendToB();
    const groupId = f.groupB.idStr;
    expect(await f.b.media.get(groupId, sent.messageId)).toBeUndefined();
    expect((await f.b.media.list(groupId))[0]?.cached).toBe(false);

    const first = await f.b.media.download(groupId, sent.messageId);
    expect([first.source, text(first.data)]).toEqual(["network", "picture"]);
    const second = await f.b.media.download(groupId, sent.messageId);
    expect([second.source, text(second.data)]).toEqual(["cache", "picture"]);
    expect(f.fetches).toHaveLength(1);
    expect((await f.b.media.list(groupId))[0]).toMatchObject({
      cached: true,
      size: 7,
    });
    // Each caller gets its own copy.
    second.data.fill(0);
    expect(text((await f.b.media.get(groupId, sent.messageId))!.data)).toBe(
      "picture",
    );

    // cache: false downloads without storing.
    await f.b.media.delete(groupId, sent.messageId);
    const uncached = await f.b.media.download(groupId, sent.messageId, 0, {
      cache: false,
    });
    expect(uncached.source).toBe("network");
    expect(await f.b.media.has(groupId, sent.messageId)).toBe(false);
  });

  it("deletes a body that fails re-verification and downloads it again", async () => {
    const f = await mediaClients();
    const sent = await f.sendToB();
    const groupId = f.groupB.idStr;
    const hash = sent.attachments[0]!.ciphertextSha256;
    await f.b.media.download(groupId, sent.messageId);
    await tamper(f.cacheB, groupId, hash);

    expect(
      text(
        (await f.b.media.get(groupId, sent.messageId, 0, { verify: false }))!
          .data,
      ),
    ).toBe("tampered");
    expect(await f.b.media.get(groupId, sent.messageId)).toBeUndefined();
    expect(await f.cacheB.list(groupId)).toEqual([]);

    await f.b.media.download(groupId, sent.messageId);
    await tamper(f.cacheB, groupId, hash);
    const again = await f.b.media.download(groupId, sent.messageId);
    expect([again.source, text(again.data)]).toEqual(["network", "picture"]);
    expect(f.fetches).toHaveLength(3);
  });

  it("shares one transfer between concurrent downloads", async () => {
    const f = await mediaClients();
    const sent = await f.sendToB();
    const groupId = f.groupB.idStr;
    const [one, two] = await Promise.all([
      f.b.media.download(groupId, sent.messageId),
      f.b.media.download(groupId, sent.messageId),
    ]);
    expect(f.fetches).toHaveLength(1);
    expect(text(one.data)).toBe("picture");
    expect(one.data).not.toBe(two.data);
  });

  it("returns the data when the cache refuses to store it", async () => {
    const f = await mediaClients();
    const sent = await f.sendToB();
    vi.spyOn(f.cacheB, "put").mockRejectedValue(new Error("quota"));
    const result = await f.b.media.download(f.groupB.idStr, sent.messageId);
    expect(text(result.data)).toBe("picture");
    expect(await f.b.media.has(f.groupB.idStr, sent.messageId)).toBe(false);
  });

  it("does not keep media whose message is removed during the download", async () => {
    const f = await mediaClients();
    const sent = await f.sendToB();
    f.hooks.beforeFetchReturns = () =>
      new RumorDatabase(f.groupB.database).remove(sent.messageId).then(() => {
        f.hooks.beforeFetchReturns = undefined;
      });
    await expect(
      f.b.media.download(f.groupB.idStr, sent.messageId),
    ).rejects.toMatchObject({ reason: "not-found" });
    expect(await f.cacheB.list(f.groupB.idStr)).toEqual([]);
  });

  it("deletes cached media when its message is removed", async () => {
    const f = await mediaClients();
    const kept = await f.sendToB("kept");
    const removed = await f.sendToB("removed");
    const groupId = f.groupB.idStr;
    await f.b.media.download(groupId, kept.messageId);
    await f.b.media.download(groupId, removed.messageId);
    expect(await f.cacheB.list(groupId)).toHaveLength(2);

    await new RumorDatabase(f.groupB.database).remove(removed.messageId);
    await vi.waitFor(async () =>
      expect((await f.cacheB.list(groupId)).map((e) => e.hash)).toEqual([
        kept.attachments[0]!.ciphertextSha256,
      ]),
    );
    // The sender's cache follows the sender's own deletion too.
    await new RumorDatabase(f.groupA.database).remove(kept.messageId);
    await vi.waitFor(async () =>
      expect(
        (await f.cacheA.list(f.groupA.idStr)).map((e) => e.hash),
      ).not.toContain(kept.attachments[0]!.ciphertextSha256),
    );
  });

  it("deletes media of a message that expired while the client was stopped", async () => {
    const f = await mediaClients();
    const sent = await f.sendToB();
    const groupId = f.groupB.idStr;
    await f.b.media.download(groupId, sent.messageId);
    await f.groupB.database.transaction(async (tx) => {
      const row = await tx.messages.get(sent.messageId);
      await tx.messages.put({ ...row!, expiresAt: "1" });
    });
    const b = f.restartB();
    const group = await b.groups.get(groupId);
    await group.session.readyForHistory();
    expect(await group.database.messages.get(sent.messageId)).toBeUndefined();
    await vi.waitFor(async () =>
      expect(await f.cacheB.list(groupId)).toEqual([]),
    );
  });

  it("sweeps media left behind by a crash at start-up", async () => {
    const f = await mediaClients();
    const sent = await f.sendToB();
    const groupId = f.groupB.idStr;
    await f.b.media.download(groupId, sent.messageId);
    // Crash simulation: the message and its references are gone, the body
    // is not; a group that no longer exists left media too.
    await f.groupB.database.transaction(async (tx) => {
      await tx.mediaSecretRefs.clear();
      await tx.messages.delete(sent.messageId);
    });
    const orphan = "ab".repeat(32);
    const body = new TextEncoder().encode("orphan");
    await f.cacheB.put(
      {
        groupId: orphan,
        hash: "cd".repeat(32),
        plaintextSha256: bytesToHex(sha256(body)),
        kind: "attachment",
        size: body.length,
        storedAt: Date.now(),
      },
      body,
    );
    const b = f.restartB();
    expect((await b.media.usage()).entries).toBe(0);
    expect(await f.cacheB.groups()).toEqual([]);
  });

  it("deletes media removed while a group reopens in the same process", async () => {
    const f = await mediaClients();
    const sent = await f.sendToB();
    const groupId = f.groupB.idStr;
    await f.b.media.download(groupId, sent.messageId);
    await f.b.groups.unload(groupId);
    // Expires while unloaded; the reload deletes the row during hydration.
    const database = await f.databaseB.groups.open(groupId);
    await database.transaction(async (tx) => {
      const row = await tx.messages.get(sent.messageId);
      await tx.messages.put({ ...row!, expiresAt: "1" });
    });
    const group = await f.b.groups.get(groupId);
    await group.session.readyForHistory();
    await vi.waitFor(async () =>
      expect(await f.cacheB.list(groupId)).toEqual([]),
    );
  });

  it("deletes a body whose message is removed while its download is in flight", async () => {
    const f = await mediaClients();
    const sent = await f.sendToB();
    const groupId = f.groupB.idStr;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    f.hooks.beforeFetchReturns = () => gate;
    const download = f.b.media.download(groupId, sent.messageId);
    await vi.waitFor(() => expect(f.fetches).toHaveLength(1));
    const removal = new RumorDatabase(f.groupB.database).remove(sent.messageId);
    release();
    await removal;
    await download.catch(() => undefined);
    await vi.waitFor(async () =>
      expect(await f.cacheB.list(groupId)).toEqual([]),
    );
  });

  it("applies each caller's byte limit to a shared download", async () => {
    const f = await mediaClients();
    const sent = await f.sendToB();
    const groupId = f.groupB.idStr;
    const [large, small] = await Promise.allSettled([
      f.b.media.download(groupId, sent.messageId),
      f.b.media.download(groupId, sent.messageId, 0, { maxBytes: 17 }),
    ]);
    expect(f.fetches).toHaveLength(1);
    expect(large.status).toBe("fulfilled");
    expect(small).toMatchObject({
      status: "rejected",
      reason: expect.objectContaining({
        message: expect.stringMatching(/byte limit/),
      }),
    });
  });

  it("applies the caller's byte limit to a cache hit", async () => {
    const f = await mediaClients();
    const sent = await f.sendToB();
    const groupId = f.groupB.idStr;
    // "picture" is 7 bytes: 23 encrypted.
    await f.b.media.download(groupId, sent.messageId);
    await expect(
      f.b.media.download(groupId, sent.messageId, 0, { maxBytes: 22 }),
    ).rejects.toThrow(/byte limit/);
    await expect(
      f.b.media.download(groupId, sent.messageId, 0, { maxBytes: 16 }),
    ).rejects.toThrow(/Invalid media transfer limits/);
    await expect(
      f.b.media.download(groupId, sent.messageId, 0, { timeoutMs: 0 }),
    ).rejects.toThrow(/Invalid media transfer limits/);
    const hit = await f.b.media.download(groupId, sent.messageId, 0, {
      maxBytes: 23,
    });
    expect(hit.source).toBe("cache");
    expect(f.fetches).toHaveLength(1);
  });

  it("does not let another message's hash claim evict a valid body", async () => {
    const f = await mediaClients();
    const sent = await f.sendToB();
    const groupId = f.groupB.idStr;
    await f.b.media.download(groupId, sent.messageId);
    const hash = sent.attachments[0]!.ciphertextSha256;
    const store = f.b.groups.mediaStore;
    expect(await store.read(groupId, hash, "00".repeat(32))).toBeUndefined();
    expect(await f.cacheB.list(groupId)).toHaveLength(1);
    expect(text((await f.b.media.get(groupId, sent.messageId))!.data)).toBe(
      "picture",
    );
  });

  it("sweeps group images other than the current one", async () => {
    const f = await mediaClients();
    const body = new TextEncoder().encode("old image");
    await f.cacheB.put(
      {
        groupId: f.groupB.idStr,
        hash: "ef".repeat(32),
        plaintextSha256: bytesToHex(sha256(body)),
        kind: "group-image",
        size: body.length,
        storedAt: Date.now(),
      },
      body,
    );
    expect(await f.b.media.sweep(f.groupB.id)).toEqual({ removed: 1 });
    expect(await f.cacheB.list(f.groupB.idStr)).toEqual([]);
  });

  it("runs the backend's own sweep for debris", async () => {
    const f = await mediaClients();
    await f.b.media.sweep();
    const sweep = vi.fn(async () => ({ removed: 2 }));
    f.cacheB.sweep = sweep;
    expect(await f.b.media.sweep(f.groupB.id)).toEqual({ removed: 2 });
    expect(sweep).toHaveBeenCalledWith(f.groupB.idStr);
    expect(await f.b.media.sweep()).toEqual({ removed: 2 });
    expect(sweep).toHaveBeenLastCalledWith(undefined);
    // A failing backend sweep does not stop reconciliation.
    sweep.mockRejectedValueOnce(new Error("disk"));
    expect(await f.b.media.sweep()).toEqual({ removed: 0 });
  });

  it("clears a group's media when it is destroyed", async () => {
    const f = await mediaClients();
    const sent = await f.sendToB();
    await f.b.media.download(f.groupB.idStr, sent.messageId);
    expect(await f.cacheA.groups()).toEqual([f.groupA.idStr]);
    await f.b.groups.destroy(f.groupB.id);
    expect(await f.cacheB.groups()).toEqual([]);
  });

  it("evicts by age, size and selection, sparing live object URLs", async () => {
    const f = await mediaClients();
    const groupId = f.groupB.idStr;
    const sent = [];
    for (const name of ["one", "two", "three", "four"]) {
      const message = await f.sendToB(name);
      await f.b.media.download(groupId, message.messageId);
      sent.push(message);
    }
    const hashes = sent.map((m) => m.attachments[0]!.ciphertextSha256);
    // "one" is the least recently used; "four" has a live URL.
    const url = await f.b.media.objectUrl(groupId, sent[3]!.messageId);
    expect(
      await f.b.media.evict({
        select: (entries) =>
          entries.filter((e) => e.hash === hashes[2] || e.hash === hashes[3]),
      }),
    ).toEqual({ removed: 1, bytes: 5 });
    expect(await f.b.media.evict({ maxBytes: 4 })).toEqual({
      removed: 1,
      bytes: 3,
    });
    expect((await f.cacheB.list(groupId)).map((e) => e.hash).sort()).toEqual(
      [hashes[1]!, hashes[3]!].sort(),
    );
    // A read can land in the same millisecond as the eviction, and `<` then
    // keeps it. Move the clock past every read before evicting by age.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 1000 });
    expect(await f.b.media.evict({ olderThan: 0 })).toEqual({
      removed: 1,
      bytes: 3,
    });
    url!.release();
    expect(await f.b.media.evict({ olderThan: 0 })).toEqual({
      removed: 1,
      bytes: 4,
    });
  });
});

describe("client.media object URLs", () => {
  function stubUrls() {
    let next = 0;
    const created = vi
      .spyOn(URL, "createObjectURL")
      .mockImplementation(() => `blob:test/${next++}`);
    const revoked = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => undefined);
    return { created, revoked };
  }

  it("shares one URL per body and revokes it with the last handle", async () => {
    const { created, revoked } = stubUrls();
    const f = await mediaClients();
    const sent = await f.sendToB();
    const groupId = f.groupB.idStr;
    expect(await f.b.media.objectUrl(groupId, sent.messageId)).toBeUndefined();
    await f.b.media.download(groupId, sent.messageId);
    const one = await f.b.media.objectUrl(groupId, sent.messageId);
    const two = await f.b.media.objectUrl(groupId, sent.messageId);
    expect(created).toHaveBeenCalledTimes(1);
    expect(created.mock.calls[0]![0]).toMatchObject({ type: "text/plain" });
    expect(one!.url).toBe(two!.url);
    one!.release();
    one!.release();
    expect(revoked).not.toHaveBeenCalled();
    two![Symbol.dispose]();
    expect(revoked).toHaveBeenCalledWith(one!.url);
  });

  it("revokes URLs when the body is deleted, the message removed or the client disposed", async () => {
    const { revoked } = stubUrls();
    const f = await mediaClients();
    const groupId = f.groupB.idStr;
    const deleted = await f.sendToB("deleted");
    const removed = await f.sendToB("removed");
    const disposed = await f.sendToB("disposed");
    for (const m of [deleted, removed, disposed])
      await f.b.media.download(groupId, m.messageId);
    const urls = await Promise.all(
      [deleted, removed, disposed].map((m) =>
        f.b.media.objectUrl(groupId, m.messageId),
      ),
    );

    await f.b.media.delete(groupId, deleted.messageId);
    expect(revoked).toHaveBeenCalledWith(urls[0]!.url);
    await new RumorDatabase(f.groupB.database).remove(removed.messageId);
    await vi.waitFor(() => expect(revoked).toHaveBeenCalledWith(urls[1]!.url));
    f.b.dispose();
    expect(revoked).toHaveBeenCalledWith(urls[2]!.url);
    // Late releases are harmless.
    for (const url of urls) url!.release();
    expect(revoked).toHaveBeenCalledTimes(3);
  });

  it("creates no URL for a body deleted while it was read", async () => {
    const { created } = stubUrls();
    const f = await mediaClients();
    const sent = await f.sendToB();
    const groupId = f.groupB.idStr;
    await f.b.media.download(groupId, sent.messageId);
    const store = f.b.groups.mediaStore;
    const hash = sent.attachments[0]!.ciphertextSha256;
    const url = await store.objectUrl(groupId, hash, async () => {
      await store.delete(groupId, hash);
      return new Blob(["picture"]);
    });
    expect(url).toBeUndefined();
    expect(created).not.toHaveBeenCalled();
  });

  it("refuses object URLs where the runtime has none", async () => {
    const f = await mediaClients();
    const sent = await f.sendToB();
    const original = URL.createObjectURL;
    try {
      (URL as { createObjectURL?: unknown }).createObjectURL = undefined;
      expect(f.b.media.objectUrlsSupported).toBe(false);
      await expect(
        f.b.media.objectUrl(f.groupB.idStr, sent.messageId),
      ).rejects.toThrow(/not supported/);
      // Everything else still works.
      expect(
        text((await f.b.media.download(f.groupB.idStr, sent.messageId)).data),
      ).toBe("picture");
      expect(
        await f.b.media.getBlob(f.groupB.idStr, sent.messageId),
      ).toBeInstanceOf(Blob);
    } finally {
      URL.createObjectURL = original;
    }
  });
});

describe("client.media streams", () => {
  it("streams a cached body", async () => {
    const f = await mediaClients();
    const sent = await f.sendToB();
    await f.b.media.download(f.groupB.idStr, sent.messageId);
    const stream = await f.b.media.getStream(f.groupB.idStr, sent.messageId);
    const body = new Uint8Array(await new Response(stream).arrayBuffer());
    expect(text(body)).toBe("picture");
  });

  it("uses a custom cache backend", async () => {
    const f = await mediaClients();
    const sent = await f.sendToB();
    const cache = memoryMediaCache({ maxBytes: 3 });
    const b = f.restartB(cache);
    const result = await b.media.download(f.groupB.idStr, sent.messageId);
    expect(text(result.data)).toBe("picture");
    // Too large for this cache: not stored.
    expect(await cache.list()).toEqual([]);
    expect(b.media.cache).toBe(cache);
  });
});
