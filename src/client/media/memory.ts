/** @module @category Client - Media Cache */
import type { MediaCacheBackend, MediaCacheEntry } from "./media-cache.js";

/** Options of {@link memoryMediaCache}. */
export interface MemoryMediaCacheOptions {
  /** Total attachment bytes kept, default 64 MiB. `Infinity` disables the limit. */
  maxBytes?: number;
  /** Attachment entries kept, default unlimited. */
  maxEntries?: number;
  /** Largest single body stored, default `maxBytes`; larger puts reject. */
  maxEntryBytes?: number;
  /**
   * Chooses which attachments to drop when a put leaves the cache over a
   * limit. Receives the evictable entries (attachments not pinned by a live
   * object URL, excluding the body just stored), oldest access first, and by
   * how much the cache is over. Limits count stored bytes, which exceed the
   * entries' plaintext `size` when the cache is wrapped (for example by
   * `encryptedMediaCache`, 16 bytes per 64 KiB plus 25). Whatever it leaves over the limit is evicted
   * least-recently-used. Default: least-recently-used.
   */
  evict?: (
    entries: MediaCacheEntry[],
    over: { bytes: number; entries: number },
  ) => MediaCacheEntry[];
}

/** Default byte limit: 64 MiB. */
const DEFAULT_MEMORY_MEDIA_CACHE_BYTES = 64 * 1024 * 1024;

function limit(value: number | undefined, fallback: number, name: string) {
  const result = value ?? fallback;
  if (
    result !== Infinity &&
    (!Number.isSafeInteger(result) || result < 0 || Number.isNaN(result))
  )
    throw new Error(`memoryMediaCache: invalid ${name}`);
  return result;
}

type Stored = { entry: MediaCacheEntry; body: Uint8Array };

/**
 * An in-memory media cache, the client default. Attachments are bounded by
 * `maxBytes` (64 MiB) and `maxEntries` and evicted least-recently-used, or by
 * a custom `evict` policy; group images (at most one per group) are not
 * counted. Bodies pinned by a live object URL are not evicted until
 * released. Deleted and evicted bodies are overwritten with zeros.
 */
export function memoryMediaCache(
  options: MemoryMediaCacheOptions = {},
): MediaCacheBackend {
  const maxBytes = limit(
    options.maxBytes,
    DEFAULT_MEMORY_MEDIA_CACHE_BYTES,
    "maxBytes",
  );
  const maxEntries = limit(options.maxEntries, Infinity, "maxEntries");
  const maxEntryBytes = limit(options.maxEntryBytes, maxBytes, "maxEntryBytes");
  const groups = new Map<string, Map<string, Stored>>();
  /** Live pins per `<groupId>:<hash>`, independent of the stored body. */
  const pins = new Map<string, number>();
  const pinned = (entry: MediaCacheEntry) =>
    (pins.get(`${entry.groupId}:${entry.hash}`) ?? 0) > 0;
  // Clock for access order: monotonic even within one millisecond.
  let clock = 0;
  const tick = (at = Date.now()) => (clock = Math.max(clock + 1e-3, at));

  const remove = (groupId: string, hash: string) => {
    const group = groups.get(groupId);
    const stored = group?.get(hash);
    if (!group || !stored) return;
    stored.body.fill(0);
    group.delete(hash);
    if (!group.size) groups.delete(groupId);
  };

  const enforce = (keep: Stored) => {
    const attachments = [...groups.values()]
      .flatMap((group) => [...group.values()])
      .filter((stored) => stored.entry.kind === "attachment");
    let bytes = attachments.reduce((sum, s) => sum + s.body.length, 0);
    let entries = attachments.length;
    const over = () => bytes > maxBytes || entries > maxEntries;
    if (!over()) return;
    const candidates = attachments
      .filter((stored) => stored !== keep && !pinned(stored.entry))
      .sort((a, b) => a.entry.lastAccessedAt - b.entry.lastAccessedAt);
    const drop = (stored: Stored) => {
      if (!candidates.includes(stored)) return;
      candidates.splice(candidates.indexOf(stored), 1);
      bytes -= stored.body.length;
      entries--;
      remove(stored.entry.groupId, stored.entry.hash);
    };
    if (options.evict) {
      const chosen = options.evict(
        candidates.map((stored) => ({ ...stored.entry })),
        {
          bytes: Math.max(0, bytes - maxBytes),
          entries: Math.max(0, entries - maxEntries),
        },
      );
      for (const victim of chosen) {
        const stored = groups.get(victim.groupId)?.get(victim.hash);
        if (stored) drop(stored);
      }
    }
    while (over() && candidates.length) drop(candidates[0]!);
  };

  return {
    async get(groupId, hash) {
      const stored = groups.get(groupId)?.get(hash);
      if (!stored) return undefined;
      stored.entry.lastAccessedAt = tick();
      return stored.body.slice();
    },
    async getStream(groupId, hash) {
      const body = await this.get(groupId, hash);
      if (!body) return undefined;
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(body);
          controller.close();
        },
      });
    },
    async put(entry, body) {
      if (body.length > maxEntryBytes)
        throw new Error("Media body exceeds the cache's entry limit");
      const previous = groups.get(entry.groupId)?.get(entry.hash);
      const stored: Stored = {
        // `size` stays the caller's plaintext size (a wrapping backend
        // stores a larger body); limits count the stored bytes.
        entry: { ...entry, lastAccessedAt: tick() },
        body: body.slice(),
      };
      if (previous) previous.body.fill(0);
      let group = groups.get(entry.groupId);
      if (!group) groups.set(entry.groupId, (group = new Map()));
      group.set(entry.hash, stored);
      enforce(stored);
    },
    async delete(groupId, hash) {
      remove(groupId, hash);
    },
    async list(groupId) {
      const selected =
        groupId === undefined
          ? [...groups.values()]
          : [groups.get(groupId) ?? new Map<string, Stored>()];
      return selected.flatMap((group) =>
        [...group.values()].map((stored) => ({ ...stored.entry })),
      );
    },
    async groups() {
      return [...groups.keys()];
    },
    async clear(groupId) {
      for (const id of groupId === undefined ? [...groups.keys()] : [groupId])
        for (const hash of [...(groups.get(id)?.keys() ?? [])])
          remove(id, hash);
    },
    async touch(groupId, hash, at) {
      const stored = groups.get(groupId)?.get(hash);
      if (stored) stored.entry.lastAccessedAt = tick(at);
    },
    async estimate() {
      let usage = 0;
      for (const group of groups.values())
        for (const stored of group.values()) usage += stored.body.length;
      return { usage };
    },
    pin(groupId, hash) {
      const key = `${groupId}:${hash}`;
      pins.set(key, (pins.get(key) ?? 0) + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const left = pins.get(key)! - 1;
        if (left > 0) pins.set(key, left);
        else pins.delete(key);
      };
    },
  };
}
