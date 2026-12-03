/** @module @category Core - Key Package Event */
import { NostrEvent } from "applesauce-core/helpers/event";
import {
  CiphersuiteId,
  ciphersuites,
  decode,
  defaultCredentialTypes,
  KeyPackage,
  Lifetime,
  mlsMessageDecoder,
  wireformats,
} from "ts-mls";
import { decodeBase64Content } from "../utils/encoding.js";
import { getTagValue } from "../utils/nostr.js";
import { isValidRelayUrl, normalizeRelayUrl } from "../utils/relay-url.js";
import { getListTag } from "../utils/tag-cardinality.js";
import { getCredentialPubkey } from "./credential.js";
import { GREASE_VALUE_SET, isGreaseValue } from "./grease.js";
import {
  ADDRESSABLE_KEY_PACKAGE_KIND,
  KEY_PACKAGE_CIPHER_SUITE_TAG,
  KEY_PACKAGE_CLIENT_TAG,
  KEY_PACKAGE_EXTENSIONS_TAG,
  KEY_PACKAGE_MLS_VERSION_TAG,
  KEY_PACKAGE_PROPOSALS_TAG,
  KEY_PACKAGE_RELAYS_TAG,
  KeyPackageClient,
  MLS_VERSIONS,
} from "./protocol.js";

/** Get the KeyPackage from a kind 30443 event */
export function getKeyPackage(event: NostrEvent): KeyPackage {
  // Transport byte encoding is always standard base64; the spec forbids an
  // `encoding` tag and forbids switching decoders based on one
  // (transports/nostr.md "Transport byte encoding").
  const content = decodeBase64Content(event.content);

  // The spec frames kind-30443 content as an MLSMessage with wire_format
  // mls_key_package (transports/nostr.md), a 4-byte header (ProtocolVersion
  // 00 01 + WireFormat 00 05) ahead of the inner KeyPackage. This mirrors the
  // kind-444 welcome framing and is what the darkmatter reference engine emits.
  // We only accept this framed form — bare KeyPackage content is not spec
  // conformant and is rejected.
  const message = decode(mlsMessageDecoder, content);
  if (!message) throw new Error("Failed to decode key package event content");
  if (message.wireformat !== wireformats.mls_key_package)
    throw new Error(
      `Expected MLSMessage with mls_key_package wireformat, got wireformat ${message.wireformat}`,
    );

  return message.keyPackage;
}

/**
 * Reads the inbound MLS `Lifetime` ({@link Lifetime}) from a kind 30443
 * event's decoded KeyPackage leaf node (WIRE-01 inbound read). Returns
 * `undefined` when the event cannot be decoded as a KeyPackage — never
 * throws, matching the project's typed-reject convention for boundary
 * readers (D-08).
 */
export function getKeyPackageLifetime(event: NostrEvent): Lifetime | undefined {
  try {
    return getKeyPackage(event).leafNode.lifetime;
  } catch {
    return undefined;
  }
}

/** Gets the MLS protocol version from a kind 30443 event */
export function getKeyPackageMLSVersion(
  event: NostrEvent,
): MLS_VERSIONS | undefined {
  const version = getTagValue(event, KEY_PACKAGE_MLS_VERSION_TAG);
  return version as MLS_VERSIONS | undefined;
}

/** Gets the MLS cipher suite from a kind 30443 event */
export function getKeyPackageCipherSuiteId(
  event: NostrEvent,
): CiphersuiteId | undefined {
  const cipherSuite = getTagValue(event, KEY_PACKAGE_CIPHER_SUITE_TAG);
  if (!cipherSuite) return undefined;

  const id = parseInt(cipherSuite) as CiphersuiteId;

  // Verify that cipher suite is a valid ID
  if (!(Object.values(ciphersuites) as number[]).includes(id)) {
    throw new Error(`Invalid MLS cipher suite ID ${id}`);
  }

  return id;
}

/** Gets the MLS extensions for a kind 30443 event */
export function getKeyPackageExtensions(
  event: NostrEvent,
): number[] | undefined {
  const tag = event.tags.find((t) => t[0] === KEY_PACKAGE_EXTENSIONS_TAG);
  if (!tag) return undefined;

  const ids = tag
    .slice(1)
    // NOTE: we are intentially not passing a radix to parseInt here so that it can handle base 10 and 16 (with leading 0x)
    .map((t) => parseInt(t))
    .filter((id) => Number.isFinite(id));

  return ids;
}

/**
 * Result of {@link checkKeyPackageProposalsTag}: how a kind 30443 event's
 * `mls_proposals` tag compares to the decoded KeyPackage leaf's advertised
 * proposals.
 */
export type KeyPackageProposalsTagCheck =
  /**
   * The tag matches the leaf. `exact`: the tag's value set equals the leaf's
   * proposals with GREASE included (MDK and current marmot-ts publishers).
   * `grease-stripped`: the sets are equal only after GREASE ids are removed
   * from both sides (older marmot-ts publishers that filtered GREASE out).
   */
  | { kind: "match"; mode: "exact" | "grease-stripped" }
  /**
   * The tag is absent, repeated, empty, has an empty value, or repeats a
   * value (required id-list tag cardinality violation).
   */
  | { kind: "malformed" }
  /**
   * The tag is well formed but advertises a real proposal the leaf does not,
   * omits one the leaf does, or spells a value non-canonically.
   */
  | { kind: "mismatch" };

/** Formats an MLS id as the canonical lowercase 0x-prefixed 4-digit hex. */
function formatIdHex(id: number): string {
  return `0x${id.toString(16).padStart(4, "0")}`;
}

/** Canonical tag spellings of every GREASE id (RFC 9420 §13.5). */
const GREASE_HEX_SET: ReadonlySet<string> = new Set(
  [...GREASE_VALUE_SET].map(formatIdHex),
);

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) if (!b.has(value)) return false;
  return true;
}

/**
 * Checks a kind 30443 event's `mls_proposals` tag against the decoded
 * KeyPackage leaf's `capabilities.proposals`.
 *
 * Values are compared as exact strings against the canonical lowercase
 * `0x%04x` spelling of each leaf id, with no parsing, so a non-canonical
 * spelling is a mismatch. An exact match (GREASE included) is what MDK
 * requires. The `grease-stripped` mode exists to accept KeyPackages from
 * older marmot-ts publishers that filtered GREASE out of the tag; because it
 * removes GREASE from both sides, a tag carrying different GREASE ids than
 * the leaf still matches in that mode (GREASE ids carry no semantics).
 *
 * Never throws — malformed input is a typed result, not an exception.
 *
 * @param event - The kind 30443 event (or any `{ tags }` shape) to read the tag from
 * @param keyPackage - The KeyPackage decoded from the same event's content
 * @returns A {@link KeyPackageProposalsTagCheck} discriminated by `kind`
 * @see refs/marmot transports/nostr.md "KeyPackage publication" — id-list
 *   tags are compared as exact strings and MUST NOT repeat values
 * @see refs/mdk crates/marmot-app/src/key_package_records.rs
 *   `require_multi_value_key_package_tag_matches`
 */
export function checkKeyPackageProposalsTag<T extends { tags: string[][] }>(
  event: T,
  keyPackage: KeyPackage,
): KeyPackageProposalsTagCheck {
  const values = getListTag(event, KEY_PACKAGE_PROPOSALS_TAG);
  if (!values) return { kind: "malformed" };

  const leaf = keyPackage.leafNode.capabilities?.proposals ?? [];
  const expected = new Set(leaf.map(formatIdHex));
  const actual = new Set(values);
  if (setsEqual(expected, actual)) return { kind: "match", mode: "exact" };

  const strippedExpected = new Set(
    leaf.filter((id) => !isGreaseValue(id)).map(formatIdHex),
  );
  const strippedActual = new Set(
    values.filter((value) => !GREASE_HEX_SET.has(value)),
  );
  if (setsEqual(strippedExpected, strippedActual))
    return { kind: "match", mode: "grease-stripped" };

  return { kind: "mismatch" };
}

/** Gets the relays for a kind 30443 event */
export function getKeyPackageRelays(event: NostrEvent): string[] | undefined {
  const tag = event.tags.find((t) => t[0] === KEY_PACKAGE_RELAYS_TAG);
  if (!tag) return;
  return tag.slice(1).filter(isValidRelayUrl).map(normalizeRelayUrl);
}

/** Gets the client for a kind 30443 event */
export function getKeyPackageClient(
  event: NostrEvent,
): KeyPackageClient | undefined {
  const tag = event.tags.find((t) => t[0] === KEY_PACKAGE_CLIENT_TAG);
  if (!tag) return undefined;

  // TODO: parse the rest of the client tag
  return {
    name: tag[1],
  };
}

/**
 * Gets the addressable slot identifier (`d` tag) from a kind 30443 event.
 */
export function getKeyPackageIdentifier(event: NostrEvent): string | undefined {
  if (event.kind !== ADDRESSABLE_KEY_PACKAGE_KIND) return undefined;
  return getTagValue(event, "d");
}

/**
 * Gets the nostr public key from a key package event.
 *
 * @param event - The key package event (kind 30443)
 * @returns The nostr public key (hex string)
 * @throws Error if the credential is not a basic credential
 */
export function getKeyPackageNostrPubkey(event: NostrEvent): string {
  const keyPackage = getKeyPackage(event);

  if (
    keyPackage.leafNode.credential.credentialType !==
    defaultCredentialTypes.basic
  ) {
    throw new Error(
      "Key package does not use a basic credential, cannot get nostr public key",
    );
  }

  return getCredentialPubkey(keyPackage.leafNode.credential);
}

/**
 * Returns the KeyPackageRef (the `i` tag value, `transports/nostr.md`) from a kind 30443
 * KeyPackage event.
 *
 * Per `transports/nostr.md` (KeyPackage publication), KeyPackage events MUST include this tag.
 */
export function getKeyPackageReference(event: NostrEvent): string | undefined {
  return getTagValue(event, "i");
}
