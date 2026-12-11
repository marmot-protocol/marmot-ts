/**
 * Reads ClientState bytes written by ts-mls 2.0.0-rc.14 (marmot-ts 0.8 and
 * 0.9) so groups stored before the ts-mls 2.0.0 upgrade keep loading.
 *
 * The two layouts differ in one place only: every retained out-of-order
 * message key (`GenerationSecret.unusedGenerations`, in the current secret
 * tree and in each retained epoch's tree) was stored as the generation's
 * ratchet secret, while ts-mls 2.0.0 stores the AEAD key and nonce derived
 * from it. Every other field is byte-identical, so this module walks the
 * length-prefixed layout, copies everything else verbatim, and replaces each
 * retained secret with its key and nonce. The result is then decoded by the
 * regular ts-mls decoder, which validates it as usual.
 *
 * Derivation is synchronous (`@noble/hashes`) so `deserializeClientState`
 * stays synchronous for its many callers.
 *
 * @module
 */
import { expand } from "@noble/hashes/hkdf.js";
import { sha256, sha384, sha512 } from "@noble/hashes/sha2.js";
import type { CHash } from "@noble/hashes/utils.js";

type HashFn = CHash;

/**
 * KDF hash and AEAD key length of every ts-mls ciphersuite (all of their
 * AEADs use a 12-byte nonce). Names are not a reliable guide: the ML-KEM-512
 * and ML-KEM-768 suites use HKDF-SHA512 and AES-256. A test checks this table
 * against `getCiphersuiteImpl` for every suite ts-mls defines.
 */
const SUITE_PARAMS: Readonly<
  Record<number, { hash: HashFn; keyLength: number }>
> = {
  0x0001: { hash: sha256, keyLength: 16 },
  0x0002: { hash: sha256, keyLength: 16 },
  0x0003: { hash: sha256, keyLength: 32 },
  0x0004: { hash: sha512, keyLength: 32 },
  0x0005: { hash: sha512, keyLength: 32 },
  0x0006: { hash: sha512, keyLength: 32 },
  0x0007: { hash: sha384, keyLength: 32 },
  0xf007: { hash: sha512, keyLength: 32 },
  0xf008: { hash: sha512, keyLength: 32 },
  0xf009: { hash: sha512, keyLength: 32 },
  0xf00a: { hash: sha512, keyLength: 32 },
  0xf00b: { hash: sha512, keyLength: 32 },
  0xf00c: { hash: sha512, keyLength: 32 },
  0xf00d: { hash: sha512, keyLength: 32 },
  0xf00e: { hash: sha512, keyLength: 32 },
  0xf00f: { hash: sha512, keyLength: 32 },
  0xf010: { hash: sha512, keyLength: 32 },
  0xf011: { hash: sha512, keyLength: 32 },
  0xf012: { hash: sha512, keyLength: 32 },
  0xf013: { hash: sha256, keyLength: 16 },
  0xf014: { hash: sha256, keyLength: 32 },
  0xf015: { hash: sha256, keyLength: 16 },
  0xf016: { hash: sha256, keyLength: 32 },
  0xf017: { hash: sha256, keyLength: 32 },
  0xf018: { hash: sha256, keyLength: 32 },
};

/** AEAD nonce length shared by every ts-mls ciphersuite. */
export const LEGACY_NONCE_LENGTH = 12;

/** The KDF hash output length and AEAD key length for a ciphersuite, or undefined. */
export function legacySuiteParams(
  cipherSuite: number,
): { hashLength: number; keyLength: number } | undefined {
  const params = SUITE_PARAMS[cipherSuite];
  return params
    ? { hashLength: params.hash.outputLen, keyLength: params.keyLength }
    : undefined;
}

class LegacyStateError extends Error {}

/** MLS variable-length integer prefix (RFC 9420 §2.1.2), minimal encoding. */
function encodeLength(length: number): Uint8Array {
  if (length < 0x40) return Uint8Array.of(length);
  if (length < 0x4000)
    return Uint8Array.of(0x40 | (length >> 8), length & 0xff);
  if (length < 0x40000000)
    return Uint8Array.of(
      0x80 | (length >>> 24),
      (length >>> 16) & 0xff,
      (length >>> 8) & 0xff,
      length & 0xff,
    );
  throw new LegacyStateError("length too large");
}

function concat(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function withLength(body: Uint8Array): Uint8Array {
  return concat([encodeLength(body.length), body]);
}

function uint32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
}

/** `ExpandWithLabel(secret, label, uint32(generation), length)` (RFC 9420 §9.1). */
function deriveTreeSecret(
  hash: HashFn,
  secret: Uint8Array,
  label: string,
  generation: number,
  length: number,
): Uint8Array {
  const info = concat([
    Uint8Array.of(length >> 8, length & 0xff),
    withLength(new TextEncoder().encode(`MLS 1.0 ${label}`)),
    withLength(uint32(generation)),
  ]);
  return expand(hash, secret, info, length);
}

class Reader {
  offset: number;
  constructor(
    readonly bytes: Uint8Array,
    offset = 0,
    readonly end = bytes.length,
  ) {
    this.offset = offset;
  }

  take(length: number): Uint8Array {
    if (length < 0 || this.offset + length > this.end)
      throw new LegacyStateError("truncated");
    const out = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return out;
  }

  uint16(): number {
    const [hi, lo] = this.take(2) as unknown as [number, number];
    return (hi << 8) | lo;
  }

  uint32(): number {
    const b = this.take(4);
    return new DataView(b.buffer, b.byteOffset, 4).getUint32(0);
  }

  /** Reads a length prefix and returns a reader over the vector's body. */
  vector(): Reader {
    const first = this.take(1)[0]!;
    let length: number;
    switch (first >> 6) {
      case 0:
        length = first & 0x3f;
        break;
      case 1:
        length = ((first & 0x3f) << 8) | this.take(1)[0]!;
        break;
      case 2: {
        const rest = this.take(3);
        length =
          (first & 0x3f) * 0x1000000 +
          ((rest[0]! << 16) | (rest[1]! << 8) | rest[2]!);
        break;
      }
      default:
        throw new LegacyStateError("invalid length prefix");
    }
    const body = new Reader(this.bytes, this.offset, this.offset + length);
    this.take(length);
    return body;
  }

  /** Skips a length-prefixed vector and returns its full encoding, prefix included. */
  rawVector(): Uint8Array {
    const start = this.offset;
    this.vector();
    return this.bytes.subarray(start, this.offset);
  }

  get done(): boolean {
    return this.offset === this.end;
  }
}

/** Skips a GroupContext, returning its encoding and ciphersuite. */
function readGroupContext(r: Reader): { raw: Uint8Array; cipherSuite: number } {
  const start = r.offset;
  r.uint16(); // version
  const cipherSuite = r.uint16();
  r.vector(); // groupId
  r.take(8); // epoch
  r.vector(); // treeHash
  r.vector(); // confirmedTranscriptHash
  r.vector(); // extensions
  return { raw: r.bytes.subarray(start, r.offset), cipherSuite };
}

/** Rewrites one GenerationSecret: `secret<V>, generation u32, unusedGenerations<V>`. */
function convertGenerationSecret(
  r: Reader,
  hash: HashFn,
  keyLength: number,
): Uint8Array {
  const secret = r.rawVector();
  const generation = r.take(4);
  const record = r.vector();
  const entries: Uint8Array[] = [];
  while (!record.done) {
    const gen = record.uint32();
    const body = record.vector();
    const oldSecret = body.take(body.end - body.offset);
    if (oldSecret.length !== hash.outputLen)
      throw new LegacyStateError("retained secret has the wrong length");
    entries.push(
      uint32(gen),
      withLength(deriveTreeSecret(hash, oldSecret, "key", gen, keyLength)),
      withLength(
        deriveTreeSecret(hash, oldSecret, "nonce", gen, LEGACY_NONCE_LENGTH),
      ),
    );
  }
  return concat([secret, generation, withLength(concat(entries))]);
}

/** Rewrites one SecretTree: `leafWidth u32, intermediateNodes<V>, leafNodes<V>`. */
function convertSecretTree(
  r: Reader,
  hash: HashFn,
  keyLength: number,
): Uint8Array {
  const leafWidth = r.take(4);
  const intermediate = r.rawVector();
  const leaves = r.vector();
  const out: Uint8Array[] = [];
  while (!leaves.done) {
    out.push(leaves.take(4)); // node index
    out.push(convertGenerationSecret(leaves, hash, keyLength)); // handshake
    out.push(convertGenerationSecret(leaves, hash, keyLength)); // application
  }
  return concat([leafWidth, intermediate, withLength(concat(out))]);
}

/**
 * Converts rc.14 ClientState bytes to the ts-mls 2.0.0 layout. Returns
 * undefined when the bytes do not parse as the rc.14 layout or use an
 * unknown ciphersuite.
 */
export function convertLegacyClientState(
  bytes: Uint8Array,
): Uint8Array | undefined {
  try {
    const r = new Reader(bytes);
    const groupContext = readGroupContext(r);
    const params = SUITE_PARAMS[groupContext.cipherSuite];
    if (!params) return undefined;
    const { hash, keyLength } = params;

    const out: Uint8Array[] = [groupContext.raw];
    out.push(r.rawVector()); // ratchetTree
    for (let i = 0; i < 8; i++) out.push(r.rawVector()); // keySchedule
    out.push(convertSecretTree(r, hash, keyLength));
    out.push(r.take(4), r.rawVector()); // privatePath
    out.push(r.rawVector()); // signaturePrivateKey
    out.push(r.rawVector()); // unappliedProposals
    out.push(r.rawVector()); // confirmationTag

    const history = r.vector();
    const epochs: Uint8Array[] = [];
    while (!history.done) {
      epochs.push(history.take(8)); // epoch
      epochs.push(history.rawVector()); // resumptionPsk
      epochs.push(convertSecretTree(history, hash, keyLength));
      epochs.push(history.rawVector()); // ratchetTree
      epochs.push(history.rawVector()); // senderDataSecret
      const context = readGroupContext(history);
      if (context.cipherSuite !== groupContext.cipherSuite) return undefined;
      epochs.push(context.raw);
    }
    out.push(withLength(concat(epochs)));

    out.push(bytes.subarray(r.offset)); // groupActiveState, treeHashCache
    return concat(out);
  } catch (error) {
    if (error instanceof LegacyStateError) return undefined;
    throw error;
  }
}
