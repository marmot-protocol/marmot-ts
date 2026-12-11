/** @module @category Client - Media Cache */
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { logger } from "../../utils/debug.js";
import {
  assertMediaCacheKey,
  type MediaCacheBackend,
  type MediaCacheEntry,
  type MediaCacheKind,
} from "./media-cache.js";
import { ObjectUrls, type MediaObjectUrl } from "./object-urls.js";

const log = logger.extend("media-cache");

/**
 * The client's media cache: one backend plus the object URLs handed out for
 * its bodies, shared by `client.media` and every group's image service.
 * Validates keys, verifies reads, treats failed writes as "not cached" and
 * revokes a body's object URLs whenever the body is deleted.
 *
 * @internal
 */
export class MediaCacheStore {
  readonly backend: MediaCacheBackend;
  readonly urls = new ObjectUrls();

  constructor(backend: MediaCacheBackend) {
    this.backend = backend;
  }

  /**
   * The body, verified against `plaintextSha256` unless `verify` is false. A
   * body that does not match is deleted and reads as a miss; so does a
   * backend read error.
   */
  async read(
    groupId: string,
    hash: string,
    plaintextSha256: string,
    verify = true,
  ): Promise<Uint8Array | undefined> {
    assertMediaCacheKey(groupId, hash);
    let body: Uint8Array | undefined;
    try {
      body = await this.backend.get(groupId, hash);
    } catch (error) {
      log("cache read failed: %O", error);
      return undefined;
    }
    if (!body) return undefined;
    const expected = plaintextSha256.toLowerCase();
    if (verify && bytesToHex(sha256(body)) !== expected) {
      body.fill(0);
      // Delete only a body that no longer matches what it was stored as
      // (corruption). Another message claiming the same ciphertext with a
      // different plaintext hash just misses: it must not evict a valid body.
      const entry = await this.entry(groupId, hash).catch(() => undefined);
      if (!entry || entry.plaintextSha256 === expected) {
        log("cached body %s failed verification; deleting it", hash);
        await this.delete(groupId, hash).catch((error: unknown) =>
          log("deleting a corrupt body failed: %O", error),
        );
      }
      return undefined;
    }
    void this.backend.touch?.(groupId, hash, Date.now()).catch(() => undefined);
    return body;
  }

  /** The body as a stream, unverified. */
  async stream(
    groupId: string,
    hash: string,
  ): Promise<ReadableStream<Uint8Array> | undefined> {
    assertMediaCacheKey(groupId, hash);
    try {
      if (this.backend.getStream)
        return await this.backend.getStream(groupId, hash);
      const body = await this.backend.get(groupId, hash);
      if (!body) return undefined;
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(body);
          controller.close();
        },
      });
    } catch (error) {
      log("cache stream failed: %O", error);
      return undefined;
    }
  }

  /** Stores a verified plaintext body. Returns false when it was not stored. */
  async write(
    groupId: string,
    hash: string,
    kind: MediaCacheKind,
    body: Uint8Array,
    plaintextSha256 = bytesToHex(sha256(body)),
  ): Promise<boolean> {
    assertMediaCacheKey(groupId, hash);
    try {
      await this.backend.put(
        {
          groupId,
          hash,
          plaintextSha256: plaintextSha256.toLowerCase(),
          kind,
          size: body.length,
          storedAt: Date.now(),
        },
        body,
      );
      return true;
    } catch (error) {
      log("cache write failed; not cached: %O", error);
      return false;
    }
  }

  /** Metadata of one group's entries, or every entry. */
  async list(groupId?: string): Promise<MediaCacheEntry[]> {
    if (groupId !== undefined) assertMediaCacheKey(groupId);
    return this.backend.list(groupId);
  }

  /** One entry's metadata. */
  async entry(
    groupId: string,
    hash: string,
  ): Promise<MediaCacheEntry | undefined> {
    return (await this.list(groupId)).find((entry) => entry.hash === hash);
  }

  /** Deletes a body and revokes its object URLs. */
  async delete(groupId: string, hash: string): Promise<void> {
    assertMediaCacheKey(groupId, hash);
    this.urls.revoke(groupId, hash);
    await this.backend.delete(groupId, hash);
  }

  /** Deletes one group's bodies, or all, and revokes their object URLs. */
  async clear(groupId?: string): Promise<void> {
    if (groupId !== undefined) assertMediaCacheKey(groupId);
    this.urls.revokeAll(groupId);
    await this.backend.clear(groupId);
  }

  /** A shared object URL for a cached body; undefined when not cached. */
  objectUrl(
    groupId: string,
    hash: string,
    blob: () => Promise<Blob | undefined>,
  ): Promise<MediaObjectUrl | undefined> {
    assertMediaCacheKey(groupId, hash);
    const pin = this.backend.pin?.bind(this.backend);
    return this.urls.acquire(
      groupId,
      hash,
      blob,
      pin ? () => pin(groupId, hash) : undefined,
    );
  }

  /** Revokes every object URL (client disposal). */
  dispose(): void {
    this.urls.dispose();
  }
}
