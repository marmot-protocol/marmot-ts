/**
 * The media cache backend contract: a small async store of decrypted,
 * verified media bodies, namespaced by group.
 *
 * @module @category Client - Media Cache
 */

/** What a cached body is: a message attachment or a group image. */
export type MediaCacheKind = "attachment" | "group-image";

/** Metadata of one cached body. Nothing about the content beyond its hashes. */
export interface MediaCacheEntry {
  /** Hex MLS group id, lowercase. */
  groupId: string;
  /**
   * Lowercase hex identity of the body: the attachment's ciphertext SHA-256
   * (its reference and Blossom address), or the group image hash.
   */
  hash: string;
  /** Lowercase hex SHA-256 of the cached plaintext, checked on every read. */
  plaintextSha256: string;
  kind: MediaCacheKind;
  /** Plaintext bytes. */
  size: number;
  /** Unix milliseconds when the body was stored. */
  storedAt: number;
  /** Unix milliseconds of the last read, best effort. */
  lastAccessedAt: number;
}

/**
 * Where `client.media` keeps decrypted media. The library validates `groupId`
 * and `hash` as lowercase hex before every call, so a backend may use them as
 * names. Backends never see filenames, MIME types, captions or senders.
 *
 * Bodies are plaintext of private messages: protect a persistent backend like
 * the database, or wrap it in an encrypting backend.
 */
export interface MediaCacheBackend {
  /** The body, or undefined when absent. */
  get(groupId: string, hash: string): Promise<Uint8Array | undefined>;
  /** Optional streaming read; the library falls back to `get()`. */
  getStream?(
    groupId: string,
    hash: string,
  ): Promise<ReadableStream<Uint8Array> | undefined>;
  /**
   * Stores or atomically replaces a body; resolves once durable. May reject
   * (quota, size limit): callers treat a rejection as "not cached".
   */
  put(
    entry: Omit<MediaCacheEntry, "lastAccessedAt">,
    body: Uint8Array,
  ): Promise<void>;
  /** Idempotent; resolves only once the body is gone. */
  delete(groupId: string, hash: string): Promise<void>;
  /** Metadata only, never bodies. Every group's entries when omitted. */
  list(groupId?: string): Promise<MediaCacheEntry[]>;
  /** Groups holding at least one entry. */
  groups(): Promise<string[]>;
  /** Deletes one group's entries, or every entry. */
  clear(groupId?: string): Promise<void>;
  /** Records a read for eviction ordering. */
  touch?(groupId: string, hash: string, at: number): Promise<void>;
  /** Storage usage and quota, when the backend can tell. */
  estimate?(): Promise<{ usage?: number; quota?: number }>;
  /**
   * Keeps a body from automatic eviction (not from deletion) until the
   * returned function is called. Used while an object URL for it is live.
   */
  pin?(groupId: string, hash: string): () => void;
  /**
   * Removes the backend's own debris (interrupted writes, orphaned metadata,
   * corrupt bodies) for one group or all. Called by `client.media.sweep()`
   * and the start-up and group-open sweeps; must never remove a complete
   * entry or a write in progress.
   */
  sweep?(groupId?: string): Promise<{ removed: number }>;
  close?(): Promise<void>;
}

const HEX = /^[0-9a-f]+$/;
const HASH = /^[0-9a-f]{64}$/;

/** Whether `value` is a lowercase hex group id. */
export function isMediaCacheGroupId(value: string): boolean {
  return value.length > 0 && value.length % 2 === 0 && HEX.test(value);
}

/** Whether `value` is a lowercase hex SHA-256. */
export function isMediaCacheHash(value: string): boolean {
  return HASH.test(value);
}

/** Throws unless the key is a lowercase hex group id and SHA-256. */
export function assertMediaCacheKey(groupId: string, hash?: string): void {
  if (!isMediaCacheGroupId(groupId))
    throw new Error("Media cache group id must be lowercase hex");
  if (hash !== undefined && !isMediaCacheHash(hash))
    throw new Error("Media cache hash must be a lowercase hex SHA-256");
}
