/**
 * A persistent media cache in a directory, for Node, Bun and Deno (with read
 * and write permission), using only `node:fs/promises`. The layout is flat
 * and scannable:
 *
 * ```text
 * <directory>/                     0700
 *   <groupIdHex>/                  0700, one per group
 *     <sha256hex>                  0600, the body (the attachment's ciphertext SHA-256 or image key)
 *     <sha256hex>.json             0600, {"v":1,"kind":…,"plaintextSha256":…,"size":n,"storedAt":ms}
 *     .<sha256hex>.<random>.tmp    an in-progress write
 * ```
 *
 * Manual cleanup is safe: `rm -r <directory>/<groupIdHex>` drops a group's
 * media, and deleting `*.tmp` files is harmless.
 *
 * @module @category Storage
 */
/// <reference types="node" />
import { constants, type Stats } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rm,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { join } from "node:path";
import {
  assertMediaCacheKey,
  isMediaCacheGroupId,
  isMediaCacheHash,
  type MediaCacheBackend,
  type MediaCacheEntry,
  type MediaCacheKind,
} from "../../client/media/media-cache.js";

/** Options of {@link fileSystemMediaCache}. */
export interface FileSystemMediaCacheOptions {
  /** The cache directory; created (mode `0700`) on first write. */
  directory: string;
}

/** A {@link MediaCacheBackend} stored in a directory. */
export interface FileSystemMediaCache extends MediaCacheBackend {
  /**
   * Path of a body on disk, for native players that need a file. The file is
   * the stored body: plaintext unless the app encrypts it itself (an
   * `encryptedMediaCache` wrapper does not expose this). It may be deleted at
   * any time with its message.
   */
  path(groupId: string, hash: string): string;
  /**
   * Removes debris: bodies without a readable sidecar, sidecars without a
   * body and temporary files older than an hour (younger ones may belong to
   * a write in progress). `client.media.sweep()` calls it.
   */
  sweep(groupId?: string): Promise<{ removed: number }>;
}

/** Leftovers younger than this may belong to a write in progress. */
const STALE_MS = 60 * 60 * 1000;
/** Sidecars are tiny; anything larger is not one. */
const MAX_SIDECAR_BYTES = 4096;
const KINDS: readonly MediaCacheKind[] = ["attachment", "group-image"];
const SIDECAR = /^([0-9a-f]{64})\.json$/;
const TEMPORARY = /^\.[0-9a-f]{64}(?:\.json)?\.[0-9a-f]{16}\.tmp$/;
/**
 * Read flags: never follow a symlink as the last path component, and never
 * block opening a FIFO (where the platform supports either).
 */
const READ_FLAGS =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

type Sidecar = Pick<
  MediaCacheEntry,
  "kind" | "plaintextSha256" | "size" | "storedAt"
>;

function isNotFound(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function randomName(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** `lstat`, or undefined when the path does not exist. */
async function lstatOrMissing(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

/** Opens a regular file for reading without following a final symlink. */
async function openRegular(path: string): Promise<FileHandle | undefined> {
  // Skip anything that is not a regular file before opening it (a FIFO would
  // block); the `fstat` below covers a swap in between.
  if (!(await lstatOrMissing(path))?.isFile()) return undefined;
  let handle: FileHandle;
  try {
    handle = await open(path, READ_FLAGS);
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (isNotFound(error) || code === "ELOOP") return undefined;
    throw error;
  }
  try {
    if ((await handle.stat()).isFile()) return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
  await handle.close();
  return undefined;
}

/** Reads a whole regular file into a fresh `Uint8Array`, at most `limit` bytes. */
async function readRegular(
  path: string,
  limit = Infinity,
): Promise<Uint8Array | undefined> {
  const handle = await openRegular(path);
  if (!handle) return undefined;
  try {
    const { size } = await handle.stat();
    if (size > limit) return undefined;
    const bytes = new Uint8Array(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(
        bytes,
        offset,
        size - offset,
        offset,
      );
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return offset === size ? bytes : bytes.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

function parseSidecar(bytes: Uint8Array | undefined): Sidecar | undefined {
  if (!bytes) return undefined;
  try {
    const value = JSON.parse(new TextDecoder().decode(bytes)) as Record<
      string,
      unknown
    >;
    if (
      value.v !== 1 ||
      !KINDS.includes(value.kind as MediaCacheKind) ||
      typeof value.plaintextSha256 !== "string" ||
      !isMediaCacheHash(value.plaintextSha256) ||
      !Number.isSafeInteger(value.size) ||
      (value.size as number) < 0 ||
      !Number.isSafeInteger(value.storedAt)
    )
      return undefined;
    return {
      kind: value.kind as MediaCacheKind,
      plaintextSha256: value.plaintextSha256,
      size: value.size as number,
      storedAt: value.storedAt as number,
    };
  } catch {
    return undefined;
  }
}

/** Names in a directory, or none when it does not exist. */
async function names(path: string): Promise<string[]> {
  try {
    return await readdir(path);
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
}

/** Whether `path` is a real directory (not a symlink to one). */
async function isDirectory(path: string): Promise<boolean> {
  return (await lstatOrMissing(path))?.isDirectory() ?? false;
}

/**
 * Unlinks `path` only if it is still the file judged by `seen` (same inode
 * and modification time), so a file replaced by a concurrent write is kept.
 */
async function unlinkIfUnchanged(path: string, seen: Stats): Promise<boolean> {
  const now = await lstatOrMissing(path);
  if (!now || now.ino !== seen.ino || now.mtimeMs !== seen.mtimeMs)
    return false;
  return unlinkIfPresent(path);
}

async function unlinkIfPresent(path: string): Promise<boolean> {
  try {
    await unlink(path);
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

/** Best-effort directory fsync so renames survive a crash (POSIX only). */
async function syncDirectory(path: string): Promise<void> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(path, constants.O_RDONLY);
    await handle.sync();
  } catch {
    // Not supported on this platform or runtime.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Writes `bytes` to `target` through a private temporary file in the same
 * directory, synced before it is renamed into place.
 */
async function writeAtomic(
  directory: string,
  hash: string,
  target: string,
  bytes: Uint8Array,
  suffix = "",
): Promise<void> {
  const temporary = join(directory, `.${hash}${suffix}.${randomName()}.tmp`);
  let handle: FileHandle | undefined;
  try {
    handle = await open(temporary, "wx", 0o600);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesWritten } = await handle.write(
        bytes,
        offset,
        bytes.length - offset,
      );
      offset += bytesWritten;
    }
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporary, target);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

/**
 * A persistent {@link MediaCacheBackend} in `directory`, one subdirectory per
 * group and one file per body plus a small JSON sidecar of metadata (see the
 * module docs for the layout). Files are private (`0600`, directories
 * `0700`); writes go to a temporary file that is synced and renamed, the
 * sidecar before the body, so a visible body always has metadata.
 * `lastAccessedAt` is the body's modification time, set by `touch`.
 *
 * Only names the cache writes are ever read or deleted: other names,
 * symlinks and non-regular files are ignored and never followed, so the
 * directory can also hold the app's own files (such as a key salt).
 * Nothing is evicted automatically: call `client.media.evict()`. Bodies are
 * stored as given (plaintext unless wrapped with `encryptedMediaCache`).
 */
/** A body's last access (its mtime) in whole milliseconds. */
function accessedAt(stats: { mtimeMs: number }): number {
  return Math.round(stats.mtimeMs);
}

export function fileSystemMediaCache(
  options: FileSystemMediaCacheOptions,
): FileSystemMediaCache {
  const root = options.directory;
  if (typeof root !== "string" || !root)
    throw new Error("fileSystemMediaCache: directory is required");
  const groupDir = (groupId: string) => join(root, groupId);
  const bodyPath = (groupId: string, hash: string) => join(root, groupId, hash);
  const sidecarPath = (groupId: string, hash: string) =>
    join(root, groupId, `${hash}.json`);

  /** Cache groups: lowercase hex names of real directories. */
  const groupDirs = async () => {
    const found: string[] = [];
    for (const name of await names(root))
      if (isMediaCacheGroupId(name) && (await isDirectory(groupDir(name))))
        found.push(name);
    return found;
  };

  const entry = async (
    groupId: string,
    hash: string,
  ): Promise<MediaCacheEntry | undefined> => {
    const stats = await lstatOrMissing(bodyPath(groupId, hash));
    if (!stats?.isFile()) return undefined;
    const sidecar = parseSidecar(
      await readRegular(sidecarPath(groupId, hash), MAX_SIDECAR_BYTES),
    );
    if (!sidecar) return undefined;
    return { groupId, hash, ...sidecar, lastAccessedAt: accessedAt(stats) };
  };

  const listGroup = async (groupId: string) => {
    if (!(await isDirectory(groupDir(groupId)))) return [];
    const hashes = (await names(groupDir(groupId))).filter(isMediaCacheHash);
    const entries = await Promise.all(
      hashes.map((hash) => entry(groupId, hash)),
    );
    return entries.filter((e): e is MediaCacheEntry => e !== undefined);
  };

  const sweepGroup = async (groupId: string, now: number) => {
    const directory = groupDir(groupId);
    if (!(await isDirectory(directory))) return 0;
    const present = await names(directory);
    const bodies = new Set(present.filter(isMediaCacheHash));
    let removed = 0;
    for (const name of present) {
      const path = join(directory, name);
      const stats = await lstatOrMissing(path);
      if (!stats?.isFile()) continue;
      const stale = now - stats.mtimeMs > STALE_MS;
      const sidecarOf = SIDECAR.exec(name)?.[1];
      if (TEMPORARY.test(name)) {
        if (stale && (await unlinkIfUnchanged(path, stats))) removed++;
      } else if (sidecarOf !== undefined) {
        // A sidecar lands before its body: only an old one is an orphan, and
        // only while its body is still absent.
        if (
          !bodies.has(sidecarOf) &&
          stale &&
          !(await lstatOrMissing(bodyPath(groupId, sidecarOf))) &&
          (await unlinkIfUnchanged(path, stats))
        )
          removed++;
      } else if (bodies.has(name)) {
        // A body without readable metadata is corrupt; a body replaced since
        // it was judged is kept.
        const sidecar = parseSidecar(
          await readRegular(sidecarPath(groupId, name), MAX_SIDECAR_BYTES),
        );
        if (!sidecar && (await unlinkIfUnchanged(path, stats))) removed++;
      }
    }
    return removed;
  };

  return {
    path(groupId, hash) {
      assertMediaCacheKey(groupId, hash);
      return bodyPath(groupId, hash);
    },
    async get(groupId, hash) {
      assertMediaCacheKey(groupId, hash);
      if (!(await isDirectory(groupDir(groupId)))) return undefined;
      return readRegular(bodyPath(groupId, hash));
    },
    async getStream(groupId, hash) {
      assertMediaCacheKey(groupId, hash);
      if (!(await isDirectory(groupDir(groupId)))) return undefined;
      const handle = await openRegular(bodyPath(groupId, hash));
      if (!handle) return undefined;
      let position = 0;
      let closed = false;
      const close = async () => {
        if (closed) return;
        closed = true;
        await handle.close().catch(() => undefined);
      };
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const chunk = new Uint8Array(64 * 1024);
            const { bytesRead } = await handle.read(
              chunk,
              0,
              chunk.length,
              position,
            );
            if (!bytesRead) {
              await close();
              controller.close();
              return;
            }
            position += bytesRead;
            controller.enqueue(chunk.subarray(0, bytesRead));
          } catch (error) {
            await close();
            controller.error(error);
          }
        },
        cancel: close,
      });
    },
    async put(entry, body) {
      const { groupId, hash } = entry;
      assertMediaCacheKey(groupId, hash);
      await mkdir(root, { recursive: true, mode: 0o700 });
      const directory = groupDir(groupId);
      if (await mkdir(directory, { recursive: true, mode: 0o700 }))
        await syncDirectory(root);
      if (!(await isDirectory(directory)))
        throw new Error("Media cache group path is not a directory");
      const sidecar = JSON.stringify({
        v: 1,
        kind: entry.kind,
        plaintextSha256: entry.plaintextSha256,
        size: entry.size,
        storedAt: entry.storedAt,
      });
      // Sidecar first, made durable before the body lands: a visible body
      // always has metadata, also after a crash.
      await writeAtomic(
        directory,
        hash,
        sidecarPath(groupId, hash),
        new TextEncoder().encode(sidecar),
        ".json",
      );
      await syncDirectory(directory);
      await writeAtomic(directory, hash, bodyPath(groupId, hash), body);
      await syncDirectory(directory);
    },
    async delete(groupId, hash) {
      assertMediaCacheKey(groupId, hash);
      await unlinkIfPresent(bodyPath(groupId, hash));
      await unlinkIfPresent(sidecarPath(groupId, hash));
    },
    async list(groupId) {
      if (groupId !== undefined) {
        assertMediaCacheKey(groupId);
        return listGroup(groupId);
      }
      return (await Promise.all((await groupDirs()).map(listGroup))).flat();
    },
    async groups() {
      const found: string[] = [];
      for (const groupId of await groupDirs())
        if ((await names(groupDir(groupId))).some(isMediaCacheHash))
          found.push(groupId);
      return found;
    },
    async clear(groupId) {
      if (groupId !== undefined) assertMediaCacheKey(groupId);
      // Only group directories: the root may hold the app's own files.
      for (const id of groupId === undefined ? await groupDirs() : [groupId])
        await rm(groupDir(id), { recursive: true, force: true });
    },
    async touch(groupId, hash, at) {
      assertMediaCacheKey(groupId, hash);
      // Through a handle opened without following symlinks; only forward.
      const handle = await openRegular(bodyPath(groupId, hash));
      if (!handle) return;
      try {
        if (accessedAt(await handle.stat()) >= at) return;
        // utimes takes seconds as a double, and runtimes read the time back
        // truncated (Deno) or with float error (Bun); a quarter-millisecond
        // margin makes `accessedAt` return exactly `at` everywhere.
        const seconds = (at + 0.25) / 1000;
        await handle.utimes(seconds, seconds);
      } finally {
        await handle.close();
      }
    },
    async sweep(groupId) {
      if (groupId !== undefined) assertMediaCacheKey(groupId);
      const now = Date.now();
      let removed = 0;
      for (const id of groupId === undefined ? await groupDirs() : [groupId])
        removed += await sweepGroup(id, now);
      return { removed };
    },
  };
}
