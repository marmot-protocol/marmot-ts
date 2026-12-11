/** @module @category Client - Key Package Manager */
import { watchCurrent } from "../utils/watch-current.js";
import { getAppComponents } from "../core/components/dictionary.js";
import { GROUP_ENCRYPTED_MEDIA_V2_COMPONENT_ID } from "../core/components/ids.js";
import type { GroupContextExtension } from "ts-mls";

import { bytesToHex } from "@noble/hashes/utils.js";
import { EventSigner } from "applesauce-core";
import { NostrEvent } from "applesauce-core/helpers/event";
import { EventEmitter } from "eventemitter3";
import {
  CiphersuiteName,
  CryptoProvider,
  PrivateKeyPackage,
  Welcome,
} from "ts-mls";

import {
  getKeyPackageLifetime,
  getKeyPackageIdentifier,
  getKeyPackageReference,
} from "../core/key-package-event.js";
import { validateKeyPackageSlot } from "../core/key-package-event-encode.js";
import { isReusableKeyPackage } from "../core/key-package.js";
import {
  ADDRESSABLE_KEY_PACKAGE_KIND,
  KEY_PACKAGE_MLS_VERSION_TAG,
} from "../core/protocol.js";
import { logger } from "../utils/debug.js";
import type { MarmotAccountDatabase } from "./storage/database/types.js";
import { getSingletonTagValue } from "../utils/tag-cardinality.js";
import {
  isLifetimeCurrentWithGrace,
  isLifetimeValid,
  isLifetimeWithinCap,
} from "../utils/timestamp.js";
import {
  KeyPackagePublisher,
  type KeyPackagePublisherOptions,
} from "./key-package-publisher.js";
import {
  KeyPackageStore,
  normalizeKeyPackageRelays,
  ListedKeyPackage,
  LocalKeyPackage,
  StoredKeyPackage,
  WelcomeKeyPackageCandidate,
} from "./storage/key-package-store.js";
import { NostrNetworkInterface } from "./nostr-interface.js";
import {
  defaultVerifyEvent,
  type RejectReason,
  safeVerifyEvent,
  type VerifyEventMethod,
} from "./verify.js";

// Re-export the storage entry types, publisher, and publish error from their
// dedicated modules so existing imports from this module keep working.
export {
  KeyPackageStore,
  type KeyPackageStoreEvents,
  type ListedKeyPackage,
  type LocalKeyPackage,
  type StoredKeyPackage,
  type TrackedKeyPackage,
  type WelcomeKeyPackageCandidate,
} from "./storage/key-package-store.js";
export {
  KeyPackagePublisher,
  KeyPackagePublishError,
  type KeyPackagePublisherOptions,
} from "./key-package-publisher.js";

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * Thrown by {@link KeyPackageManager.create} when no relay URLs are provided.
 * Callers can catch this specifically to prompt the user for relay configuration.
 */
export class MissingRelayError extends Error {
  constructor() {
    super("At least one relay URL is required to publish a key package");
    this.name = "MissingRelayError";
  }
}

/**
 * Thrown by {@link KeyPackageManager.create} when no slot identifier (`d` tag)
 * can be determined — neither passed in options nor set as `clientId` on the
 * manager. Set `clientId` on the manager or pass `d` in the options.
 */
export class MissingSlotIdentifierError extends Error {
  constructor() {
    super(
      "Cannot create key package: no slot identifier available. Pass 'd' in options or set 'clientId' on the manager.",
    );
    this.name = "MissingSlotIdentifierError";
  }
}

/**
 * Thrown by {@link KeyPackageManager.rotate} when the given key package
 * reference is not found in the local store.
 */
export class KeyPackageNotFoundError extends Error {
  constructor(refHex: string) {
    super(`Key package not found: ${refHex}`);
    this.name = "KeyPackageNotFoundError";
  }
}

/**
 * Thrown by {@link KeyPackageManager.rotate} when no relay URLs can be
 * determined for the replacement key package — neither passed explicitly
 * nor recoverable from the old package's local publication routes.
 */
export class KeyPackageRotatePreconditionError extends Error {
  constructor() {
    super(
      "Cannot rotate: no relay URLs available. Pass relays in options or retain local publication routes for the old key package.",
    );
    this.name = "KeyPackageRotatePreconditionError";
  }
}

// ---------------------------------------------------------------------------
// Option types
// ---------------------------------------------------------------------------

/** Options for creating a new key package */
export type CreateKeyPackageOptions = {
  /** Relay URLs where the key package event will be published (required) */
  relays: string[];
  /**
   * Addressable slot identifier (`d` tag value) for the kind 30443 event.
   * If omitted, falls back to the manager's `clientId`. Throws
   * {@link MissingSlotIdentifierError} if neither is available.
   */
  identifier?: string;
  /** Ciphersuite to use (default: MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519) */
  ciphersuite?: CiphersuiteName;
  /** Whether to include the canonical reusable KeyPackage component (default: true) */
  isLastResort?: boolean;
  /** Client identifier string to include in the key package event */
  client?: string;
  /** Whether to include the NIP-70 protected tag on the event */
  protected?: boolean;
};

/** Options for rotating a key package */
export type RotateKeyPackageOptions = {
  /**
   * Relay URLs for the new key package event.
   * If omitted, the locally stored publication routes of the old key package are reused.
   */
  relays?: string[];
  /**
   * Addressable slot identifier (`d` tag value) for the replacement event.
   * If omitted, the `d` from the stored entry is reused (preferred). If the
   * stored entry has no `d`, a fresh random value is generated.
   */
  d?: string;
  /** Ciphersuite to use for the new key package */
  ciphersuite?: CiphersuiteName;
  /** Whether to include the canonical reusable KeyPackage component (default: true) */
  isLastResort?: boolean;
  /** Client identifier string to include in the new key package event */
  client?: string;
  /** Whether to include the NIP-70 protected tag on the new event */
  protected?: boolean;
};

export type KeyPackageManagerEvents = {
  /** Emitted when a key package is stored locally */
  added: (keyPackage: StoredKeyPackage) => void;
  /** Emitted when a key package is removed from local storage */
  removed: (keyPackageRef: Uint8Array) => void;
  /** Emitted when a key package is updated */
  updated: (keyPackage: StoredKeyPackage) => void;
  /** Emitted when a key package publish is recorded (own publish or observed relay event) */
  published: (refHex: string, eventId: string, relays: string[]) => void;
  /**
   * Emitted when an inbound kind-30443 KeyPackage event is rejected at the
   * trust boundary in {@link KeyPackageManager.track} — invalid signature,
   * required-tag cardinality violation, or Lifetime cap/current failure
   * (SEC-01/WIRE-01/WIRE-02) — before it is ever persisted.
   */
  rejected: (event: NostrEvent, reason: RejectReason) => void;
};

/** Options for creating a new KeyPackageManager */
export type KeyPackageManagerOptions = {
  /** The account database; key packages (with private keys) live in `keyPackages`. */
  database: MarmotAccountDatabase;
  /**
   * Confirms durable adoption on startup/retry. When `adoptionTag` is supplied,
   * require the group's persisted Welcome adoption IDs to contain it and
   * canonical state or a disband tombstone to exist. Retain IDs across rejoins
   * and disband so delayed retirement can still finish.
   */
  hasAdoptedGroup?: (
    groupId: Uint8Array,
    adoptionTag?: string,
  ) => Promise<boolean>;
  /** Default `d` tag value for {@link KeyPackageManager.create} and {@link KeyPackageManager.rotate}. Falls back to this when no explicit `d` is passed. */
  clientId?: string;
  /** The signer used for the clients identity */
  signer: EventSigner;
  /** The nostr relay pool to use for the client. Should implement GroupNostrInterface for group operations. */
  network: NostrNetworkInterface;
  /** The crypto provider to use for cryptographic operations */
  cryptoProvider?: CryptoProvider;
  /** Capabilities to advertise in generated key packages. */
  capabilities?: KeyPackagePublisherOptions["capabilities"];
  /** Load a persisted installation signing identity. */
  getSignatureKeyPair?: KeyPackagePublisherOptions["getSignatureKeyPair"];
  /**
   * Injectable Nostr event verifier for the 30443 KeyPackage trust boundary
   * (SEC-01). Defaults to applesauce's `verifyEvent`. Stored for the
   * inbound-verify gate on `track()`/publish-record paths.
   */
  verifyEvent?: VerifyEventMethod;
};

/**
 * Manages the full lifecycle of MLS key packages — local private material and
 * the Nostr kind-30443 events that advertise this client to potential inviters.
 *
 * A thin coordinator over a {@link KeyPackageStore} (persistence) and a
 * {@link KeyPackagePublisher} (the sign/publish boundary).
 */
export class KeyPackageManager extends EventEmitter<KeyPackageManagerEvents> {
  /**
   * Default slot identifier (`d` tag value) used by {@link create} when no
   * explicit `d` is passed in options. Generate 32 random bytes once and persist
   * their 64-character lowercase hex encoding so key packages share a single
   * addressable slot on relays.
   */
  readonly clientId: string | undefined;

  readonly #store: KeyPackageStore;
  readonly #publisher: KeyPackagePublisher;
  /**
   * The injectable event verifier for the 30443 trust boundary (SEC-01),
   * consumed by {@link track}'s inbound-verify gate.
   */
  readonly #verifyEvent: VerifyEventMethod;
  #log = logger.extend("KeyPackageManager");
  readonly #hasAdoptedGroup: KeyPackageManagerOptions["hasAdoptedGroup"];
  #ready: Promise<void> = Promise.resolve();
  #ensureWork: Promise<void> = Promise.resolve();
  #consumptionWork: Promise<void> = Promise.resolve();

  constructor(options: KeyPackageManagerOptions) {
    super();
    if (options.clientId !== undefined)
      validateKeyPackageSlot(options.clientId);
    this.clientId = options.clientId;
    this.#store = new KeyPackageStore(options.database, options.cryptoProvider);
    this.#publisher = new KeyPackagePublisher({
      signer: options.signer,
      network: options.network,
      cryptoProvider: options.cryptoProvider,
      capabilities: options.capabilities,
      getSignatureKeyPair: options.getSignatureKeyPair,
    });
    this.#verifyEvent = options.verifyEvent ?? defaultVerifyEvent;
    this.#log(
      "using %s event verifier",
      this.#verifyEvent === defaultVerifyEvent ? "default" : "custom",
    );

    // Re-emit storage lifecycle events so the manager's public event surface is
    // unchanged by the internal split.
    this.#store.on("added", (keyPackage) => this.emit("added", keyPackage));
    this.#store.on("removed", (ref) => this.emit("removed", ref));
    this.#store.on("updated", (keyPackage) => this.emit("updated", keyPackage));
    this.#hasAdoptedGroup = options.hasAdoptedGroup;
    this.#ready = this.finalizeConsumptions();
    void this.#ready.catch((error) =>
      this.#log("consumption recovery failed: %O", error),
    );
  }

  // ---------------------------------------------------------------------------
  // Creation and publishing
  // ---------------------------------------------------------------------------

  /**
   * Adds a {@link LocalKeyPackage} to local storage. Delegates to
   * {@link KeyPackageStore.add}.
   *
   * @returns The storage key (hex ref string)
   */
  async add(
    keyPackage: Pick<LocalKeyPackage, "publicPackage" | "privatePackage"> &
      Partial<
        Pick<LocalKeyPackage, "published" | "identifier" | "publicationRelays">
      >,
  ): Promise<string> {
    return this.#store.add(keyPackage);
  }

  /**
   * Creates a new key package, stores the private material locally, signs and
   * publishes a kind 30443 addressable event to the specified relays, and
   * records the event.
   *
   * The `d` (slot identifier) is resolved in order:
   * 1. `options.identifier` (explicit)
   * 2. `this.clientId` (manager default)
   * 3. Throws {@link MissingSlotIdentifierError}
   *
   * @param options - Creation options, including required relay URLs
   * @returns The stored key package (without private material)
   * @throws {MissingRelayError} if relays is empty
   * @throws {MissingSlotIdentifierError} if no slot identifier can be determined
   */
  async create(options: CreateKeyPackageOptions): Promise<ListedKeyPackage> {
    if (options.identifier !== undefined)
      validateKeyPackageSlot(options.identifier);
    const identifier = options.identifier ?? this.clientId;
    if (identifier !== undefined) validateKeyPackageSlot(identifier);
    if (!options.relays || options.relays.length === 0) {
      throw new MissingRelayError();
    }

    if (identifier === undefined) {
      throw new MissingSlotIdentifierError();
    }
    const relays = normalizeKeyPackageRelays(options.relays);
    if (relays.length === 0) throw new MissingRelayError();

    this.#log("creating key package on relays: %O", options.relays);

    const keyPackage = await this.#publisher.generate({
      ciphersuite: options.ciphersuite,
      isLastResort: options.isLastResort,
    });

    // Store private material locally, including the slot identifier
    const refHex = await this.#store.add({
      ...keyPackage,
      identifier,
      publicationRelays: relays,
    });

    // Build, sign and publish the kind 30443 event
    const signed = await this.#publisher.publish({
      keyPackage: keyPackage.publicPackage,
      identifier,
      relays,
      client: options.client,
      protected: options.protected,
    });

    // Record the published event on the stored entry
    await this.#store.addPublished(refHex, signed, relays);

    const stored = await this.#store.get(refHex);
    if (!stored) throw new Error("Key package not found after store operation");

    this.emit("published", refHex, signed.id, relays);
    this.#log(
      "created and published key package %s with slot %s",
      refHex,
      identifier,
    );

    return {
      keyPackageRef: stored.keyPackageRef,
      publicPackage: stored.publicPackage,
      identifier: stored.identifier,
      publicationRelays: stored.publicationRelays,
    };
  }

  /**
   * Ensures the requested slot has at least one unused, current KeyPackage published,
   * so peers can always invite it. A no-op (returning the existing unused
   * current KeyPackage) when a recorded publication covers the requested relay
   * set. An unpublished bundle is retried with the same key material. Changed
   * destinations receive the existing signed event, preserving its address and ID.
   *
   * Local selection requires the signed leaf lifetime to include the current
   * time (inclusive bounds, without inbound clock-skew grace) and fit the
   * protocol range cap. Publication freshness is separate from lifetime validity.
   * Replacing an expired package does not retire its stored private material.
   *
   * Stored entries flagged `nonCurrent` (D-09) — for example a KeyPackage
   * published by a pre-v2 release that lacks a valid `0x8009` proof — are
   * skipped and left stored as-is; nothing is deleted and no relay deletion
   * event is published. Their kind-30443 events therefore stay discoverable on
   * relays, and a peer's invite that picks one will fail, until {@link purge}
   * publishes a NIP-09 deletion for them — call it explicitly when migrating.
   *
   * @returns The existing unused current KeyPackage, or the freshly created one.
   */
  async ensurePublished(
    options: CreateKeyPackageOptions,
  ): Promise<ListedKeyPackage> {
    // Concurrent callers for a slot must see the publication completed by their
    // predecessor. A rejected attempt leaves its private bundle available for retry.
    const work = this.#ensureWork.then(() => this.#ensurePublished(options));
    this.#ensureWork = work.then(
      () => {},
      () => {},
    );
    return work;
  }

  async #ensurePublished(
    options: CreateKeyPackageOptions,
  ): Promise<ListedKeyPackage> {
    const identifier = options.identifier ?? this.clientId;
    if (identifier === undefined) throw new MissingSlotIdentifierError();
    validateKeyPackageSlot(identifier);
    const relays = normalizeKeyPackageRelays(options.relays);
    if (!relays.length) throw new MissingRelayError();
    const existing = await this.list();
    const unused = existing.find((pkg) => {
      if (pkg.identifier !== identifier || pkg.used || pkg.nonCurrent)
        return false;
      try {
        const lifetime = pkg.publicPackage.leafNode.lifetime;
        // Local upkeep uses strict signed lifetime bounds, not the inbound
        // clock-skew grace. Expired/future bundles remain stored for recovery.
        if (
          !lifetime ||
          !isLifetimeWithinCap(lifetime) ||
          !isLifetimeValid(lifetime)
        )
          return false;
        return (
          getAppComponents(
            pkg.publicPackage.leafNode
              .extensions as unknown as GroupContextExtension[],
          )?.includes(GROUP_ENCRYPTED_MEDIA_V2_COMPONENT_ID) ?? false
        );
      } catch {
        return false;
      }
    });
    if (!unused) {
      // A delayed Welcome may still reference an expired or previously used bundle.
      return this.create({ ...options, identifier, relays });
    }
    const ref = bytesToHex(unused.keyPackageRef);
    const previous = unused.published?.find(
      (event) =>
        getKeyPackageIdentifier(event) === identifier &&
        getKeyPackageReference(event) === ref,
    );
    const known = unused.publicationRelays ?? [];
    const added = relays.filter((relay) => !known.includes(relay));
    if (
      previous &&
      !added.length &&
      known.every((relay) => relays.includes(relay))
    )
      return unused;

    // Prior routes include attempted and observed destinations. A narrower set
    // might exclude the only relay that ACKed, so require an ACK there too.
    // NIP-01 relays can safely receive the exact same signed event repeatedly.
    const targets = previous && added.length ? added : relays;
    let signed = previous;
    if (signed) await this.#publisher.republish(signed, targets);
    else
      signed = await this.#publisher.publish({
        keyPackage: unused.publicPackage,
        identifier,
        relays: targets,
        client: options.client,
        protected: options.protected,
      });
    await this.#store.addPublished(ref, signed, targets);
    this.emit("published", ref, signed.id, targets);
    const stored = await this.#store.get(ref);
    if (!stored) throw new KeyPackageNotFoundError(ref);
    return {
      ...unused,
      published: stored.published,
      publicationRelays: stored.publicationRelays,
    };
  }

  /**
   * Publishes a fresh KeyPackage into the slot of a consumed one, on the
   * relays the consumed one was published to (`foundation/key-packages.md`,
   * "Refreshing a slot"). The new kind-30443 event replaces the consumed one
   * on those relays, so inviters stop selecting it. The consumed package's
   * private material is kept for Welcomes already in flight.
   *
   * Delegates to {@link ensurePublished}, so a slot that already holds an
   * unused current KeyPackage gets no new one.
   *
   * Deviation from MDK: MDK marks the replacement due and retries it from its
   * maintenance loop, deleting the consumed private material after a grace
   * period. Here the caller publishes once; a failed publish is retried by the
   * next {@link ensurePublished}, and the material stays until removed.
   *
   * @returns The slot's unused KeyPackage, or `undefined` when `ref` is not a
   *   used KeyPackage this client published.
   */
  async replaceConsumed(
    ref: Uint8Array | string,
  ): Promise<ListedKeyPackage | undefined> {
    const stored = await this.get(ref);
    if (
      !stored?.used ||
      stored.identifier === undefined ||
      !stored.published?.length ||
      !stored.publicationRelays?.length
    )
      return undefined;
    return this.ensurePublished({
      identifier: stored.identifier,
      relays: stored.publicationRelays,
    });
  }

  // ---------------------------------------------------------------------------
  // Rotation
  // ---------------------------------------------------------------------------

  /**
   * Rotates a key package: publishes a new kind 30443 event (reusing the same
   * `d` slot so relays replace the old event automatically), then removes the
   * old private key material.
   *
   * Kind-30443 published events do not need explicit deletion — the new event
   * supersedes them on relays.
   *
   * @param ref - The key package reference of the key package to rotate
   * @param options - Options for the new key package
   * @returns The new stored key package (without private material)
   * @throws {KeyPackageNotFoundError} if the key package ref is not found in the local store
   * @throws {KeyPackageRotatePreconditionError} if no relay URLs can be determined for the new key package
   */
  async rotate(
    ref: Uint8Array | string,
    options?: RotateKeyPackageOptions,
  ): Promise<ListedKeyPackage> {
    if (options?.d !== undefined) validateKeyPackageSlot(options.d);
    const refHex = typeof ref === "string" ? ref : bytesToHex(ref);
    this.#log("rotating key package %s", refHex);

    const existing = await this.#store.get(ref);
    if (!existing) {
      throw new KeyPackageNotFoundError(refHex);
    }

    // Determine relays for the new key package
    const relaysForNew = normalizeKeyPackageRelays(
      options?.relays ?? existing.publicationRelays ?? [],
    );

    if (!relaysForNew || relaysForNew.length === 0) {
      throw new KeyPackageRotatePreconditionError();
    }

    // Resolve the slot identifier for the new event:
    // prefer an explicit override, then the stored entry's d (same slot = relay auto-replaces),
    // then generate a fresh random value.
    const newD =
      options?.d ?? existing.identifier ?? this.#publisher.freshIdentifier();

    // Kind-30443 events are superseded automatically by the new event on the
    // relays (same `d` slot), so no explicit NIP-09 deletion is needed.

    // Create and publish the new key package under the resolved slot
    const newPkg = await this.create({
      relays: relaysForNew,
      identifier: newD,
      ciphersuite: options?.ciphersuite,
      isLastResort: options?.isLastResort,
      client: options?.client,
      protected: options?.protected,
    });

    // Remove old private key material (and its published events)
    await this.#store.remove(ref);

    return newPkg;
  }

  // ---------------------------------------------------------------------------
  // Removal
  // ---------------------------------------------------------------------------

  /**
   * Removes a key package from local private key storage only.
   *
   * Does not publish a relay deletion and does not touch publish records.
   * Use when the key package was never published, or when relay cleanup has
   * already been handled separately.
   *
   * @param ref - The key package reference to remove
   */
  async remove(ref: Uint8Array | string): Promise<void> {
    const refHex = typeof ref === "string" ? ref : bytesToHex(ref);
    await this.#store.remove(ref);
    this.#log("removed key package %s from local store", refHex);
  }

  /**
   * Completely purges one or more key packages: publishes a NIP-09 deletion
   * for all known relay event IDs, removes local private key material, and
   * clears the publish records.
   *
   * @param refs - One or more key package references (hex string or Uint8Array)
   */
  async purge(
    refs: Uint8Array | string | Array<Uint8Array | string>,
  ): Promise<void> {
    const refList = Array.isArray(refs) ? refs : [refs];
    this.#log("purging %d key package(s)", refList.length);

    // Collect all published events and relays across the provided refs
    const allEvents: NostrEvent[] = [];
    const allRelays = new Set<string>();

    for (const ref of refList) {
      const stored = await this.#store.get(ref);
      const events = stored?.published ?? [];
      const relays = normalizeKeyPackageRelays(stored?.publicationRelays ?? []);
      if (events.length && !relays.length) throw new MissingRelayError();
      for (const relay of relays) allRelays.add(relay);
      for (const event of events) {
        allEvents.push(event);
      }
    }

    // Publish a single kind 5 deletion covering all events, if any
    if (allEvents.length > 0) {
      await this.#publisher.delete(allEvents, [...allRelays]);
    }

    // Remove local private key material for all refs
    for (const ref of refList) {
      await this.#store.remove(ref);
    }
  }

  // ---------------------------------------------------------------------------
  // Publish tracking
  // ---------------------------------------------------------------------------

  /**
   * Observes a Nostr event and, if it is a kind 30443 key package event that
   * passes the trust boundary (SEC-01/WIRE-01/WIRE-02), records it in the
   * store. Non-key-package events are silently ignored. Events that fail the
   * boundary — invalid signature, non-singleton/invalid `d`/`i`/
   * `mls_protocol_version`, an over-long or not-current KeyPackage Lifetime,
   * an undecodable body, or an `i` tag that does not match the recomputed
   * ref — are rejected: a `rejected` event is emitted with a typed
   * {@link RejectReason} (except for the last two, which the underlying
   * {@link KeyPackageStore.addPublished} chokepoint throws on and this
   * method converts to a `false` return without an emit).
   *
   * @param event - Any Nostr event; non-key-package events are silently ignored
   * @param relays - Locally known observation/publication destinations for future cleanup.
   * @returns `true` if the event was recorded, `false` if ignored or rejected
   */
  async track(
    event: NostrEvent,
    relays: readonly string[] = [],
  ): Promise<boolean> {
    if (event.kind !== ADDRESSABLE_KEY_PACKAGE_KIND) {
      return false;
    }

    // Trust boundary (SEC-01/WIRE-01/WIRE-02): verify signature, required-tag
    // cardinality, and KeyPackage Lifetime BEFORE the event is ever persisted.
    if (!safeVerifyEvent(this.#verifyEvent, event)) {
      this.emit("rejected", event, "invalid-signature");
      return false;
    }

    if (getSingletonTagValue(event, "d") === undefined) {
      this.emit("rejected", event, "tag-cardinality");
      return false;
    }
    const refHex = getSingletonTagValue(event, "i");
    if (refHex === undefined) {
      this.emit("rejected", event, "tag-cardinality");
      return false;
    }
    if (getSingletonTagValue(event, KEY_PACKAGE_MLS_VERSION_TAG) !== "1.0") {
      this.emit("rejected", event, "tag-cardinality");
      return false;
    }

    const lifetime = getKeyPackageLifetime(event);
    if (
      !lifetime ||
      !isLifetimeWithinCap(lifetime) ||
      !isLifetimeCurrentWithGrace(lifetime)
    ) {
      this.emit("rejected", event, "lifetime-cap");
      return false;
    }

    try {
      await this.#store.addPublished(refHex, event, relays);
    } catch {
      // Event body could not be decoded as a KeyPackage, or its `i` tag does
      // not match the recomputed ref — treat as invalid.
      return false;
    }

    this.emit("published", refHex, event.id, normalizeKeyPackageRelays(relays));
    return true;
  }

  // ---------------------------------------------------------------------------
  // Queries
  // ---------------------------------------------------------------------------

  /**
   * Lists all locally stored key packages, each enriched with their published
   * Nostr events. Entries lacking a valid current account identity proof
   * (`0x8009`) carry `nonCurrent: true` (D-09) — see {@link ensurePublished}.
   */
  async list(): Promise<ListedKeyPackage[]> {
    await this.#whenReady();
    return this.#store.snapshot();
  }

  /** Returns the number of locally stored key packages. */
  async count(): Promise<number> {
    await this.#whenReady();
    return this.#store.count();
  }

  /** Checks whether a key package exists in local private key storage. */
  async has(ref: Uint8Array | string): Promise<boolean> {
    await this.#whenReady();
    return this.#store.has(ref);
  }

  /** Retrieves the full key package from the store. */
  async get(ref: Uint8Array | string): Promise<StoredKeyPackage | null> {
    await this.#whenReady();
    return this.#store.get(ref);
  }

  /**
   * Retrieves the private key material for a key package.
   * Used internally by {@link MarmotClient} when processing Welcome messages.
   *
   * @param ref - The key package reference
   * @returns The private key package, or null if not found
   */
  async getPrivateKey(
    ref: Uint8Array | string,
  ): Promise<PrivateKeyPackage | null> {
    await this.#whenReady();
    return this.#store.getPrivateKey(ref);
  }

  /**
   * Selects the locally-held key packages that could receive a given Welcome,
   * ordered with the RFC 9420 KeyPackageRef matches first.
   *
   * Filters to packages whose ciphersuite matches the Welcome and for which
   * local private material is held, computes whether each package's ref matches
   * one of the Welcome's encrypted secrets, and returns the matching packages
   * before the non-matching ones so `GroupsManager.joinFromWelcome` tries the
   * most likely candidate first. This is the TypeScript analog of the private
   * key-bundle lookup the darkmatter engine performs inside `do_join_welcome`.
   *
   * @param welcome - The decoded MLS Welcome message.
   * @returns Candidate key packages in priority order (may be empty).
   */
  async selectForWelcome(
    welcome: Welcome,
  ): Promise<WelcomeKeyPackageCandidate[]> {
    const entries = await this.list();
    const candidates: WelcomeKeyPackageCandidate[] = [];

    for (const entry of entries) {
      if (entry.publicPackage.cipherSuite !== welcome.cipherSuite) continue;
      try {
        isReusableKeyPackage(entry.publicPackage);
      } catch {
        continue;
      }

      const privatePackage = await this.getPrivateKey(entry.keyPackageRef);
      if (!privatePackage) continue;

      // RFC 9420 KeyPackageRef matching: does this package's ref equal the
      // `newMember` ref of any encrypted secret in the Welcome?
      const hasMatchingSecret = welcome.secrets.some(
        (secret) =>
          secret.newMember.length === entry.keyPackageRef.length &&
          secret.newMember.every(
            (val, idx) => val === entry.keyPackageRef[idx],
          ),
      );

      candidates.push({
        publicPackage: entry.publicPackage,
        privatePackage,
        keyPackageRef: entry.keyPackageRef,
        hasMatchingSecret,
      });
    }

    // Try packages whose ref matches a Welcome secret first (RFC 9420 compliance).
    return [
      ...candidates.filter((c) => c.hasMatchingSecret),
      ...candidates.filter((c) => !c.hasMatchingSecret),
    ];
  }

  /**
   * Marks a key package as used by setting `used = true` on the stored entry.
   *
   * Does nothing if no entry is found for the given ref.
   *
   * @param ref - The key package reference
   */
  async markUsed(ref: Uint8Array | string): Promise<void> {
    return this.#store.markUsed(ref);
  }

  /**
   * Waits for consumption recovery. If the last attempt failed (for example a
   * transient storage error), retries it, so one failure does not block every
   * later read and join.
   */
  async #whenReady(): Promise<void> {
    try {
      await this.#ready;
    } catch {
      await this.finalizeConsumptions();
    }
  }

  /** Records an intent after all Welcome checks and before durable adoption. */
  async recordConsumption(
    groupId: Uint8Array,
    ref: Uint8Array,
    adoptionTag?: string,
  ): Promise<void> {
    await this.#whenReady();
    const work = this.#consumptionWork.then(() =>
      this.#store.recordConsumption(groupId, ref, adoptionTag),
    );
    this.#consumptionWork = work.catch(() => {});
    return work;
  }

  /** Retries idempotent retirement for receipts backed by durable adopted groups. */
  finalizeConsumptions(): Promise<void> {
    const work = this.#consumptionWork.then(async () => {
      if (this.#hasAdoptedGroup)
        await this.#store.finalizeConsumptions(this.#hasAdoptedGroup);
    });
    this.#consumptionWork = work.catch(() => {});
    this.#ready = work;
    return work;
  }

  /** Clears all entries (local and tracked) from the store. */
  async clear(): Promise<void> {
    return this.#store.clear();
  }

  // ---------------------------------------------------------------------------
  // Watching
  // ---------------------------------------------------------------------------

  /**
   * Watches for any change to key packages or their published events.
   *
   * Yields the current snapshot on subscription, then re-yields on every
   * subsequent change.
   *
   * Pass an AbortSignal to stop watching. Abort, return, throw, and async
   * disposal release listeners and interrupt pending reads without another event.
   * Abandoned reads may finish internally; their results are ignored.
   */
  watchKeyPackages(
    options: { signal?: AbortSignal } = {},
  ): AsyncGenerator<ListedKeyPackage[]> {
    return watchCurrent({
      ...options,
      read: async () => [...(await this.#store.snapshot())],
      subscribe: (changed) => {
        this.on("added", changed);
        this.on("removed", changed);
        this.on("updated", changed);
        this.on("published", changed);
        return () => {
          this.off("added", changed);
          this.off("removed", changed);
          this.off("updated", changed);
          this.off("published", changed);
        };
      },
    });
  }
}
