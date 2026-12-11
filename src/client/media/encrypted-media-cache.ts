/**
 * A reference implementation of encryption at rest for any media cache
 * backend, in the format of MDK's `media-store` (an age v1 STREAM payload
 * behind a fixed header), with the per-file key derived from an app key
 * instead of stored in a catalog.
 *
 * ```text
 * blob        = header || segment_0 || … || segment_n
 * header      = "marmotmc" || 0x01 || file_id (16 random bytes)          25 bytes
 * file_key    = HKDF-SHA256(ikm = app_key, salt = file_id,
 *                 info = "marmot-media-cache-v1" || 0x00 || groupId || 0x00 || hash)
 * payload_key = HKDF-SHA256(ikm = file_key, salt = header, info = "payload")
 * segment_i   = ChaCha20-Poly1305(payload_key, nonce_i).seal(plaintext[i*64KiB ..][.. 64KiB])
 * nonce_i     = 0x000000 || uint64_be(i) || (0x01 if last else 0x00)
 * ```
 *
 * `groupId` and `hash` are the entry's lowercase hex key as ASCII. Every
 * segment is full except the last, which may be full or short and is empty
 * only when the plaintext is empty.
 *
 * @module @category Client - Media Cache
 */
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { scryptAsync } from "@noble/hashes/scrypt.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes, randomBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import type { MediaCacheBackend } from "./media-cache.js";

/** Plaintext bytes per segment. */
const SEGMENT_BYTES = 64 * 1024;
/** Poly1305 tag appended to every segment. */
const TAG_BYTES = 16;
/** Bytes of every non-final sealed segment. */
const SEGMENT_CIPHERTEXT_BYTES = SEGMENT_BYTES + TAG_BYTES;
/** `"marmotmc"`. */
const MAGIC = utf8ToBytes("marmotmc");
const FORMAT_VERSION = 1;
const FILE_ID_BYTES = 16;
/** Header length; the payload starts here. */
const HEADER_BYTES = MAGIC.length + 1 + FILE_ID_BYTES;
const KEY_BYTES = 32;
const FILE_KEY_INFO = utf8ToBytes("marmot-media-cache-v1");
const PAYLOAD_KEY_INFO = utf8ToBytes("payload");

/** Options of {@link encryptedMediaCache}. */
export interface EncryptedMediaCacheOptions {
  /**
   * 32-byte app key for new writes: 32 random bytes kept in a keystore, or
   * {@link mediaCacheKeyFromPassphrase}.
   */
  key: Uint8Array;
  /** Older keys still accepted for reads (key rotation). */
  previousKeys?: Uint8Array[];
}

function assertKey(key: Uint8Array, name: string): Uint8Array {
  if (!(key instanceof Uint8Array) || key.length !== KEY_BYTES)
    throw new Error(`encryptedMediaCache: ${name} must be 32 bytes`);
  // A copy that never shares memory with the caller (Buffer#slice would).
  return new Uint8Array(key);
}

/** The header of a blob with this file id. */
function header(fileId: Uint8Array): Uint8Array {
  return concatBytes(MAGIC, Uint8Array.of(FORMAT_VERSION), fileId);
}

/** Whether `bytes` starts with a version 1 header. */
function hasHeader(bytes: Uint8Array): boolean {
  if (bytes.length < HEADER_BYTES) return false;
  for (let i = 0; i < MAGIC.length; i++)
    if (bytes[i] !== MAGIC[i]) return false;
  return bytes[MAGIC.length] === FORMAT_VERSION;
}

/** The payload key of one entry's blob under one app key. */
function payloadKey(
  appKey: Uint8Array,
  head: Uint8Array,
  groupId: string,
  hash: string,
): Uint8Array {
  const fileId = head.subarray(MAGIC.length + 1, HEADER_BYTES);
  const info = concatBytes(
    FILE_KEY_INFO,
    Uint8Array.of(0),
    utf8ToBytes(groupId),
    Uint8Array.of(0),
    utf8ToBytes(hash),
  );
  const fileKey = hkdf(sha256, appKey, fileId, info, KEY_BYTES);
  try {
    return hkdf(sha256, fileKey, head, PAYLOAD_KEY_INFO, KEY_BYTES);
  } finally {
    fileKey.fill(0);
  }
}

function nonce(index: number, last: boolean): Uint8Array {
  const bytes = new Uint8Array(12);
  new DataView(bytes.buffer).setBigUint64(3, BigInt(index));
  bytes[11] = last ? 1 : 0;
  return bytes;
}

/** Sealed length of a plaintext: header plus one tag per segment. */
function blobBytes(plaintextBytes: number): number {
  const segments = Math.max(1, Math.ceil(plaintextBytes / SEGMENT_BYTES));
  return HEADER_BYTES + plaintextBytes + segments * TAG_BYTES;
}

/**
 * Segment count and plaintext length of a payload, or undefined when no
 * valid blob has this payload length.
 */
function layout(
  payloadBytes: number,
): { segments: number; plaintextBytes: number } | undefined {
  if (payloadBytes < TAG_BYTES) return undefined;
  const segments = Math.ceil(payloadBytes / SEGMENT_CIPHERTEXT_BYTES);
  const last = payloadBytes - (segments - 1) * SEGMENT_CIPHERTEXT_BYTES;
  // A final segment shorter than a tag cannot exist; an empty final segment
  // is only valid as the sole segment of an empty plaintext.
  if (last < TAG_BYTES || (last === TAG_BYTES && segments > 1))
    return undefined;
  return { segments, plaintextBytes: payloadBytes - segments * TAG_BYTES };
}

/**
 * Seals a plaintext into an age STREAM payload under `payloadKey`.
 *
 * @internal Exported for format tests.
 */
export function sealMediaCachePayload(
  payloadKey: Uint8Array,
  plaintext: Uint8Array,
): Uint8Array {
  const payload = new Uint8Array(blobBytes(plaintext.length) - HEADER_BYTES);
  const segments = Math.max(1, Math.ceil(plaintext.length / SEGMENT_BYTES));
  for (let i = 0; i < segments; i++) {
    const sealed = chacha20poly1305(
      payloadKey,
      nonce(i, i === segments - 1),
    ).encrypt(plaintext.subarray(i * SEGMENT_BYTES, (i + 1) * SEGMENT_BYTES));
    payload.set(sealed, i * SEGMENT_CIPHERTEXT_BYTES);
    sealed.fill(0);
  }
  return payload;
}

/**
 * Seals a body for the entry `(groupId, hash)`.
 *
 * @internal Exported for tests; `fileId` is random unless given.
 */
export function sealMediaCacheBody(
  appKey: Uint8Array,
  groupId: string,
  hash: string,
  plaintext: Uint8Array,
  fileId: Uint8Array = randomBytes(FILE_ID_BYTES),
): Uint8Array {
  if (fileId.length !== FILE_ID_BYTES) throw new Error("Invalid file id");
  const head = header(fileId);
  const key = payloadKey(appKey, head, groupId, hash);
  try {
    return concatBytes(head, sealMediaCachePayload(key, plaintext));
  } finally {
    key.fill(0);
  }
}

/** Opens one segment, or undefined when it fails authentication. */
function openSegment(
  key: Uint8Array,
  index: number,
  last: boolean,
  sealed: Uint8Array,
): Uint8Array | undefined {
  try {
    return chacha20poly1305(key, nonce(index, last)).decrypt(sealed);
  } catch {
    return undefined;
  }
}

/**
 * The payload key among `appKeys` that opens the first segment, with that
 * segment's plaintext, or undefined when none does.
 */
function selectKey(
  appKeys: readonly Uint8Array[],
  head: Uint8Array,
  groupId: string,
  hash: string,
  first: Uint8Array,
  last: boolean,
): { key: Uint8Array; plaintext: Uint8Array } | undefined {
  for (const appKey of appKeys) {
    const key = payloadKey(appKey, head, groupId, hash);
    const plaintext = openSegment(key, 0, last, first);
    if (plaintext) return { key, plaintext };
    key.fill(0);
  }
  return undefined;
}

/**
 * Opens an age STREAM payload under `payloadKey`; undefined when its length
 * is invalid or any segment fails authentication.
 *
 * @internal Exported for format tests.
 */
export function openMediaCachePayload(
  payloadKey: Uint8Array,
  payload: Uint8Array,
): Uint8Array | undefined {
  const shape = layout(payload.length);
  if (!shape) return undefined;
  const plaintext = new Uint8Array(shape.plaintextBytes);
  for (let i = 0; i < shape.segments; i++) {
    const opened = openSegment(
      payloadKey,
      i,
      i === shape.segments - 1,
      payload.subarray(
        i * SEGMENT_CIPHERTEXT_BYTES,
        (i + 1) * SEGMENT_CIPHERTEXT_BYTES,
      ),
    );
    if (!opened) {
      plaintext.fill(0);
      return undefined;
    }
    plaintext.set(opened, i * SEGMENT_BYTES);
    opened.fill(0);
  }
  return plaintext;
}

/**
 * Opens a blob of the entry `(groupId, hash)` with the first key that
 * authenticates its first segment; undefined for a wrong key, a foreign,
 * tampered or truncated blob.
 *
 * @internal Exported for tests.
 */
export function openMediaCacheBody(
  appKeys: readonly Uint8Array[],
  groupId: string,
  hash: string,
  blob: Uint8Array,
): Uint8Array | undefined {
  if (!hasHeader(blob)) return undefined;
  const payload = blob.subarray(HEADER_BYTES);
  const shape = layout(payload.length);
  if (!shape) return undefined;
  const selected = selectKey(
    appKeys,
    blob.subarray(0, HEADER_BYTES),
    groupId,
    hash,
    payload.subarray(0, SEGMENT_CIPHERTEXT_BYTES),
    shape.segments === 1,
  );
  if (!selected) return undefined;
  selected.plaintext.fill(0);
  try {
    return openMediaCachePayload(selected.key, payload);
  } finally {
    selected.key.fill(0);
  }
}

/** Reads a byte stream in pieces of at least `n` bytes (fewer only at its end). */
class StreamBuffer {
  #chunks: Uint8Array[] = [];
  #length = 0;
  #done = false;
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  constructor(reader: ReadableStreamDefaultReader<Uint8Array>) {
    this.#reader = reader;
  }

  /** Buffers until at least `n` bytes are held or the stream ends. */
  async fill(n: number): Promise<number> {
    while (this.#length < n && !this.#done) {
      const { value, done } = await this.#reader.read();
      if (done) this.#done = true;
      else if (value.length) {
        this.#chunks.push(value);
        this.#length += value.length;
      }
    }
    return this.#length;
  }

  /** Removes and returns the first `n` buffered bytes. */
  take(n: number): Uint8Array {
    const all =
      this.#chunks.length === 1
        ? this.#chunks[0]!
        : concatBytes(...this.#chunks);
    const taken = all.slice(0, n);
    const rest = all.subarray(n);
    this.#chunks = rest.length ? [rest] : [];
    this.#length = rest.length;
    return taken;
  }

  cancel(): void {
    void this.#reader.cancel().catch(() => undefined);
  }
}

/**
 * Decrypts a blob stream segment by segment. The header and first segment
 * are authenticated before this resolves (undefined on failure); a later
 * segment that fails makes the stream error.
 */
async function decryptStream(
  appKeys: readonly Uint8Array[],
  groupId: string,
  hash: string,
  source: ReadableStream<Uint8Array>,
): Promise<ReadableStream<Uint8Array> | undefined> {
  const input = new StreamBuffer(source.getReader());
  // A segment is final when nothing follows it, so one byte past it is read.
  const nextSegment = async (index: number) => {
    const held = await input.fill(SEGMENT_CIPHERTEXT_BYTES + 1);
    const last = held <= SEGMENT_CIPHERTEXT_BYTES;
    // Same rules as `layout()`: a final segment holds a tag, and only a sole
    // segment may be empty.
    if (last && (held < TAG_BYTES || (held === TAG_BYTES && index > 0)))
      return undefined;
    return {
      sealed: input.take(Math.min(held, SEGMENT_CIPHERTEXT_BYTES)),
      last,
    };
  };
  const miss = () => {
    input.cancel();
    return undefined;
  };
  try {
    if ((await input.fill(HEADER_BYTES)) < HEADER_BYTES) return miss();
    const head = input.take(HEADER_BYTES);
    if (!hasHeader(head)) return miss();
    const first = await nextSegment(0);
    if (!first) return miss();
    const selected = selectKey(
      appKeys,
      head,
      groupId,
      hash,
      first.sealed,
      first.last,
    );
    if (!selected) return miss();
    const payloadKey = selected.key;
    let pending: Uint8Array | undefined = selected.plaintext;
    let index = 0;
    let finished = first.last;
    const wipe = () => {
      pending?.fill(0);
      pending = undefined;
      payloadKey.fill(0);
    };
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          if (pending) {
            controller.enqueue(pending);
            pending = undefined;
            if (finished) {
              wipe();
              controller.close();
            }
            return;
          }
          const next = await nextSegment(++index);
          const opened =
            next && openSegment(payloadKey, index, next.last, next.sealed);
          if (!next || !opened)
            throw new Error("Encrypted media cache body failed authentication");
          finished = next.last;
          controller.enqueue(opened);
          if (finished) {
            wipe();
            controller.close();
          }
        } catch (error) {
          wipe();
          input.cancel();
          controller.error(error);
        }
      },
      cancel() {
        wipe();
        input.cancel();
      },
    });
  } catch {
    // The inner stream failed: a read error reads as a miss.
    return miss();
  }
}

/**
 * Wraps a media cache backend so bodies are encrypted at rest: segmented
 * ChaCha20-Poly1305 in the MDK `media-store` format (see the module docs),
 * keyed per body from `key`, the entry's `(groupId, hash)` and a random file
 * id. Metadata (hashes, kind, plaintext size, times) stays readable and
 * content-free.
 *
 * Reads authenticate every segment; a wrong key or a foreign, tampered,
 * truncated or moved body reads as a miss (and `client.media` downloads it
 * again while its message is stored). The wrapper never deletes on a read
 * error. Streams decrypt segment by segment; their first segment is
 * authenticated before the stream is returned and a later failing segment
 * errors the stream.
 *
 * Rotation: pass the new key as `key` and old ones in `previousKeys`. Old
 * bodies stay readable until they are deleted with their messages or the
 * cache is cleared; nothing is re-encrypted. Losing every key loses only
 * cache contents. Metadata is not authenticated and every key in
 * `previousKeys` can still write a body that reads back as valid, so drop a
 * compromised key (and clear the cache) instead of keeping it for reads.
 *
 * The wrapper keeps copies of the keys and wipes them on `close()`, after
 * which reads and writes reject. A stream the caller abandons without
 * cancelling keeps its segment key until it is garbage collected.
 */
export function encryptedMediaCache(
  inner: MediaCacheBackend,
  options: EncryptedMediaCacheOptions,
): MediaCacheBackend {
  const writeKey = assertKey(options.key, "key");
  const readKeys = [
    writeKey,
    ...(options.previousKeys ?? []).map((key) =>
      assertKey(key, "previous key"),
    ),
  ];
  let closed = false;
  const open = () => {
    if (closed) throw new Error("encryptedMediaCache is closed");
  };
  const wrapped: MediaCacheBackend = {
    async get(groupId, hash) {
      open();
      const blob = await inner.get(groupId, hash);
      open();
      return blob && openMediaCacheBody(readKeys, groupId, hash, blob);
    },
    async getStream(groupId, hash) {
      open();
      let source: ReadableStream<Uint8Array> | undefined;
      if (inner.getStream) source = await inner.getStream(groupId, hash);
      else {
        const blob = await inner.get(groupId, hash);
        if (blob)
          source = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(blob);
              controller.close();
            },
          });
      }
      open();
      return source && decryptStream(readKeys, groupId, hash, source);
    },
    async put(entry, body) {
      open();
      await inner.put(
        entry,
        sealMediaCacheBody(writeKey, entry.groupId, entry.hash, body),
      );
    },
    delete: (groupId, hash) => inner.delete(groupId, hash),
    list: (groupId) => inner.list(groupId),
    groups: () => inner.groups(),
    clear: (groupId) => inner.clear(groupId),
  };
  if (inner.touch)
    wrapped.touch = (groupId, hash, at) => inner.touch!(groupId, hash, at);
  if (inner.estimate) wrapped.estimate = () => inner.estimate!();
  if (inner.pin) wrapped.pin = (groupId, hash) => inner.pin!(groupId, hash);
  if (inner.sweep) wrapped.sweep = (groupId) => inner.sweep!(groupId);
  wrapped.close = async () => {
    closed = true;
    for (const key of readKeys) key.fill(0);
    await inner.close?.();
  };
  return wrapped;
}

/**
 * Derives a 32-byte media cache key from a passphrase with scrypt (`N = 2^17`,
 * `r = 8`, `p = 1`; about 128 MiB and half a second). The passphrase is
 * NFKC-normalized and UTF-8 encoded. Generate `salt` once with
 * `crypto.getRandomValues(new Uint8Array(16))` and store it next to the
 * cache; it is not secret.
 */
export async function mediaCacheKeyFromPassphrase(
  passphrase: string,
  salt: Uint8Array,
): Promise<Uint8Array> {
  if (!(salt instanceof Uint8Array) || salt.length < 16)
    throw new Error(
      "mediaCacheKeyFromPassphrase: salt must be at least 16 bytes",
    );
  const encoded = utf8ToBytes(passphrase.normalize("NFKC"));
  try {
    return await scryptAsync(encoded, salt, {
      N: 2 ** 17,
      r: 8,
      p: 1,
      dkLen: KEY_BYTES,
    });
  } finally {
    encoded.fill(0);
  }
}
