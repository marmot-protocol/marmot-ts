/** @module @category Core - Key Package Event */
import { bytesToHex } from "@noble/hashes/utils.js";
import { EventTemplate } from "applesauce-core/helpers/event";
import {
  type CryptoProvider,
  CustomExtension,
  type GroupContextExtension,
  encode,
  KeyPackage,
  type MlsKeyPackage,
  mlsMessageEncoder,
  protocolVersions,
  wireformats,
} from "ts-mls";
import { encodeContent } from "../utils/encoding.js";
import { unixNow } from "../utils/nostr.js";
import { isGreaseValue } from "./grease.js";
import { calculateKeyPackageRef, isReusableKeyPackage } from "./key-package.js";
import {
  ADDRESSABLE_KEY_PACKAGE_KIND,
  KEY_PACKAGE_APP_COMPONENTS_TAG,
  KEY_PACKAGE_CIPHER_SUITE_TAG,
  KEY_PACKAGE_CLIENT_TAG,
  KEY_PACKAGE_EXTENSIONS_TAG,
  KEY_PACKAGE_MLS_VERSION_TAG,
  KEY_PACKAGE_PROPOSALS_TAG,
  LAST_RESORT_EXTENSION_TYPE,
} from "./protocol.js";
import { getAppComponents } from "./components/dictionary.js";

export type CreateKeyPackageEventOptions = {
  keyPackage: KeyPackage;
  /**
   * The addressable slot identifier (`d` tag value). Required — callers must
   * supply this; {@link KeyPackageManager} handles defaulting to `clientId` or
   * throwing {@link MissingSlotIdentifierError} when none is available.
   */
  identifier: string;
  /** @deprecated Relay destinations belong to the transport and are never emitted as tags. */
  relays?: string[];
  client?: string;
  /**
   * Whether to include the NIP-70 protected tag (["-"]).
   *
   * The current kind-30443 tag set (`transports/nostr.md`, KeyPackage publication) does not
   * include it, so it is omitted by default; many relays also reject protected events.
   */
  protected?: boolean;
  /** The crypto provider that computes the KeyPackageRef (`i` tag); defaults to ts-mls's. */
  cryptoProvider?: CryptoProvider;
};

/** Require a stable publication slot generated once from 32 random bytes. */
export function validateKeyPackageSlot(identifier: string): void {
  if (typeof identifier !== "string" || !/^[0-9a-f]{64}$/.test(identifier))
    throw new Error(
      "Invalid KeyPackage publication slot: expected exactly 64 lowercase hex characters. Migrate device labels by generating 32 random bytes once, encoding them as lowercase hex, and persisting that stable slot.",
    );
}

/**
 * Creates an addressable key package event (kind 30443) from a key package.
 *
 * @param options - The options for creating the key package event
 * @returns The unsigned key package event template
 */
export function createKeyPackageEvent(
  options: CreateKeyPackageEventOptions,
): Promise<EventTemplate> {
  return createKeyPackageEventInternal(options);
}

async function createKeyPackageEventInternal(
  options: CreateKeyPackageEventOptions,
): Promise<EventTemplate> {
  const { keyPackage, client } = options;
  validateKeyPackageSlot(options.identifier);
  isReusableKeyPackage(keyPackage);

  // Publish the KeyPackage wrapped in an MLSMessage with wire_format
  // mls_key_package (RFC 9420 §6). The kind-30443 content is specified as the
  // serialized MLSMessage bytes (transports/nostr.md), mirroring the kind-444
  // welcome framing, and this is what the darkmatter reference engine and
  // deployed clients (e.g. White Noise) publish and expect. getKeyPackage
  // still tolerates a bare KeyPackage on read for backwards compatibility.
  const mlsMessage: MlsKeyPackage = {
    version: protocolVersions.mls10,
    wireformat: wireformats.mls_key_package,
    keyPackage,
  };
  const encodedBytes = encode(mlsMessageEncoder, mlsMessage);
  const content = encodeContent(encodedBytes, "base64");

  // Get the cipher suite from the key package
  // ts-mls v2: keyPackage.cipherSuite is a numeric id already
  const ciphersuiteHex = `0x${keyPackage.cipherSuite
    .toString(16)
    .padStart(4, "0")}`;

  // Extract extension types from the key package extensions
  const extensionTypes = keyPackage.extensions.map((ext: CustomExtension) => {
    // Extension type is now always a number in v2
    return `0x${ext.extensionType.toString(16).padStart(4, "0")}`;
  });

  // Also include extensions from leaf node capabilities to signal support
  // This ensures advertised capability extensions (e.g. app_data_dictionary) are included in the event
  if (keyPackage.leafNode.capabilities?.extensions) {
    for (const extType of keyPackage.leafNode.capabilities.extensions) {
      // Only add if not already present (avoid duplicates)
      const hexValue = `0x${extType.toString(16).padStart(4, "0")}`;
      if (!extensionTypes.includes(hexValue)) {
        extensionTypes.push(hexValue);
      }
    }
  }

  // Filter out GREASE values from the extension types
  // We only want to include real extension ids (e.g. last_resort, app_data_dictionary), not GREASE.
  // MDK strips GREASE from extensions on both its publish and validate sides
  // (refs/mdk crates/cgka-engine/src/capabilities.rs
  // `advertised_capabilities_from_caps`), so mls_extensions stays GREASE-free.
  // Proposals are treated differently; see the mls_proposals comment below.
  const filteredExtensionTypes = extensionTypes.filter((hexValue) => {
    // Parse the hex value back to number to check if it's a GREASE value
    const extType = parseInt(hexValue);
    return !isGreaseValue(extType) && extType !== LAST_RESORT_EXTENSION_TYPE;
  });

  // Get the protocol version - keyPackage.version is a numeric ProtocolVersionValue
  // NIP tag expects a display string like "1.0".
  const versionName = (
    Object.keys(protocolVersions) as Array<keyof typeof protocolVersions>
  ).find((k) => protocolVersions[k] === keyPackage.version);
  const version = versionName === "mls10" ? "1.0" : String(keyPackage.version);

  const keyPackageRef = await calculateKeyPackageRef(
    keyPackage,
    options.cryptoProvider,
  );

  // Build tags in the canonical MDK publisher order.
  const tags: string[][] = [];

  // NIP-70: protected event — relay must not serve this event to non-authors.
  // NOTE: Optional/opt-in because many popular relays reject protected events.
  if (options.protected) tags.push(["-"]);

  // Addressable identifier (required for kind 30443)
  tags.push(["d", options.identifier]);

  // Supported MLS proposal ids advertised by this leaf (e.g. app_data_update
  // 0x0008), formatted as lowercase 0x-prefixed hex, GREASE ids INCLUDED.
  // MDK validates the mls_proposals value set against the decoded leaf's
  // advertised proposals without stripping GREASE (refs/mdk
  // crates/marmot-app/src/key_package_records.rs
  // `require_multi_value_key_package_tag_matches`, fed by
  // crates/cgka-engine/src/capabilities.rs `advertised_capabilities_from_caps`,
  // which strips GREASE from extensions only). Dropping GREASE here made MDK
  // reject every KeyPackage whose leaf drew a GREASE proposal, so the tag must
  // carry GREASE ids exactly as the leaf does. Values are deduplicated (first
  // occurrence wins) because refs/marmot transports/nostr.md "KeyPackage
  // publication" forbids repeated id-list values.
  const proposalTypes: string[] = [];
  for (const p of keyPackage.leafNode.capabilities?.proposals ?? []) {
    const hexValue = `0x${p.toString(16).padStart(4, "0")}`;
    if (!proposalTypes.includes(hexValue)) proposalTypes.push(hexValue);
  }

  // Advertise the signed leaf, not the capabilities of the running release.
  // MDK's directory checks exact private-use component equality.
  const appComponentIds = (
    getAppComponents(
      keyPackage.leafNode.extensions as unknown as GroupContextExtension[],
    ) ?? []
  )
    .filter((id) => id >= 0x8000)
    .sort((a, b) => a - b)
    .map((id) => `0x${id.toString(16).padStart(4, "0")}`);

  // The spec forbids an `encoding` tag (transports/nostr.md "Transport byte
  // encoding"); content is always standard base64.
  tags.push(
    [KEY_PACKAGE_MLS_VERSION_TAG, version],
    ["i", bytesToHex(keyPackageRef)],
    [KEY_PACKAGE_CIPHER_SUITE_TAG, ciphersuiteHex],
    [KEY_PACKAGE_EXTENSIONS_TAG, ...filteredExtensionTypes],
    [KEY_PACKAGE_PROPOSALS_TAG, ...proposalTypes],
    [KEY_PACKAGE_APP_COMPONENTS_TAG, ...appComponentIds],
  );

  // Add client tag if provided
  if (client) tags.push([KEY_PACKAGE_CLIENT_TAG, client]);

  return {
    kind: ADDRESSABLE_KEY_PACKAGE_KIND,
    created_at: unixNow(),
    content,
    tags,
  };
}
