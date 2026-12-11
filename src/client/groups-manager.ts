import { watchCurrent } from "../utils/watch-current.js";
import type { MarmotGroupSnapshot } from "./group/marmot-group.js";
import { isReusableKeyPackage } from "../core/key-package.js";
/** @module @category Client - Group Manager */
import { bytesToHex } from "@noble/hashes/utils.js";
import { EventSigner } from "applesauce-core";
import { hexToBytes, type NostrEvent } from "applesauce-core/helpers";
import { EventEmitter } from "eventemitter3";
import type { MediaCacheBackend } from "./media/media-cache.js";
import { memoryMediaCache } from "./media/memory.js";
import { MediaCacheStore } from "./media/store.js";
import {
  BehaviorSubject,
  combineLatest,
  defer,
  distinctUntilChanged,
  EMPTY,
  filter,
  finalize,
  firstValueFrom,
  map,
  merge,
  Observable,
  of,
  repeat,
  retry,
  startWith,
  Subject,
  switchMap,
  takeUntil,
} from "rxjs";
import {
  CiphersuiteImpl,
  ClientState,
  CryptoProvider,
  defaultCryptoProvider,
  joinGroupWithExtensions,
  type GroupInfo,
  Welcome,
} from "ts-mls";
import { getNostrGroupIdHex } from "../core/client-state.js";
import type { MarmotGroupInfo } from "../core/client-state.js";
import { GROUP_EVENT_KIND } from "../core/protocol.js";
import { marmotAuthService } from "../core/auth-service.js";
import { validateWelcomeGroup } from "../core/welcome-join.js";
import { defaultMarmotClientConfig } from "../core/client-config.js";
import type { ConvergencePolicy } from "../core/convergence.js";
import type { IngestionPoolOptions } from "../engine/ingestion-pool.js";
import type { AuditContextOptions, AuditSink } from "../audit/index.js";
import { logger } from "../utils/debug.js";
import { hasAck } from "../utils/index.js";
import type { MarmotDatabase } from "./storage/database/types.js";
import { getSingletonTagValue } from "../utils/tag-cardinality.js";
import {
  MarmotGroup,
  GroupTerminalError,
  type GroupDisbandedEvent,
} from "./group/marmot-group.js";
import { createInviteIntent } from "./group/invite.js";
import { encryptGroupImage } from "../core/group-image.js";
import { encodeGroupBlossomImage } from "../core/components/blossom-image.js";
import { GROUP_BLOSSOM_IMAGE_COMPONENT_ID } from "../core/components/ids.js";
import { getAdminPolicy } from "../core/components/dictionary.js";
import { getGroupMemberPubkeys } from "../core/group-members.js";
import { appDataUpdateProposalType } from "ts-mls";
import {
  groupImageEndpoints,
  groupImageLimit,
  groupImageUnavailable,
  requestGroupImage,
  withGroupImageBudget,
  type GroupImageProfile,
  type GroupImageOperationOptions,
  type GroupImageMutationResult,
} from "./group/group-image-service.js";
import {
  createGroupImageUploadAuthorization,
  GroupImageRequestError,
  validateGroupImageUploadResponse,
} from "./group/group-image-transport.js";
import type { WelcomeKeyPackageCandidate } from "./storage/key-package-store.js";
import { GroupFactory, type CreateGroupOptions } from "./group-factory.js";
import {
  DEFAULT_BACKFILL_MAX_PAGES,
  DEFAULT_BACKFILL_PAGE_SIZE,
  DEFAULT_BACKFILL_SLACK_SECONDS,
  type PagedBackfillResult,
  fetchGroupBackfill,
  nextBackfillCursor,
  oldestCreatedAt,
} from "./group-backfill.js";
import {
  type BackfillProgress,
  type BackfillUpdate,
  readBackfillCursor,
  readBackfillProgress,
  updateBackfillRecord,
} from "./storage/backfill-cursor.js";
import { GroupRegistry } from "./storage/group-registry.js";
import type { GroupRuntime } from "./runtime/group-runtime.js";
import type {
  GroupPublishResult,
  GroupSessionSendIntent,
} from "./session/group-effects.js";
import type {
  DispositionedIngestResult,
  GroupSession,
} from "./session/group-session.js";
import type {
  NostrNetworkInterface,
  PublishResponse,
  Unsubscribable,
} from "./nostr-interface.js";
import {
  defaultVerifyEvent,
  type RejectReason,
  safeVerifyEvent,
  type VerifyEventMethod,
} from "./verify.js";

const SUBSCRIPTION_ID_CACHE_CAPACITY = 10_000;
/** Delay before a group whose live subscription ended re-opens its route. */
const LIVE_ROUTE_RESTART_DELAY_MS = 5_000;

const U64_MAX = (1n << 64n) - 1n;

/**
 * The kind-445 tag-set rule (`transports/nostr.md` "Group message delivery"):
 * besides its single `h` tag, a group event may carry only one NIP-40
 * `["expiration", <unsigned integer>]` tag, and nothing else. Receivers
 * validate the whole envelope before decrypting ("Validation before
 * peeling"). Mirrors MDK `NostrTransportEvent::kind_445_transport_group_id`,
 * which drops such events, so accepting them here would let a member show
 * marmot-ts users messages that MDK users never see.
 */
function hasOnlyGroupEventTags(event: NostrEvent): boolean {
  let expirations = 0;
  for (const tag of event.tags) {
    if (tag[0] === "h") continue; // cardinality checked by getSingletonTagValue
    if (tag[0] !== "expiration") return false;
    if (++expirations > 1 || tag.length !== 2) return false;
    if (!/^[0-9]+$/.test(tag[1]) || BigInt(tag[1]) > U64_MAX) return false;
  }
  return true;
}

/** Deterministic bounded LRU used by long-lived group subscriptions. */
export class BoundedIdCache {
  readonly #ids = new Map<string, undefined>();

  constructor(readonly capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1)
      throw new Error("BoundedIdCache capacity must be a positive integer");
  }

  get size(): number {
    return this.#ids.size;
  }

  has(id: string): boolean {
    if (!this.#ids.delete(id)) return false;
    this.#ids.set(id, undefined);
    return true;
  }

  delete(id: string): void {
    this.#ids.delete(id);
  }

  add(id: string): void {
    this.#ids.delete(id);
    this.#ids.set(id, undefined);
    if (this.#ids.size <= this.capacity) return;
    const oldest = this.#ids.keys().next().value;
    if (oldest !== undefined) this.#ids.delete(oldest);
  }
}

const log = logger.extend("GroupsManager");

/**
 * Options for {@link GroupsManager.connect} / {@link GroupsManager.connectAll}.
 * They apply while the group stays live; to change them, disconnect the group
 * and connect it again.
 */
export interface ConnectOptions {
  /**
   * Relays to subscribe on when a group carries no relays of its own. A live
   * group with neither its own relays nor a fallback watches nothing until a
   * commit gives it relays (it cannot receive, just as it cannot send).
   */
  fallbackRelays?: string[];
  /**
   * Overlap, in seconds, re-fetched behind each relay's stored backfill
   * cursor (and ahead of the live subscription's start) to absorb relay clock
   * skew and late-propagating events. Defaults to 600 (10 minutes).
   */
  backfillSlackSeconds?: number;
  /** Fallback pagination page size. Ignored by network.backfill. Defaults to 500. */
  backfillPageSize?: number;
  /**
   * Maximum fallback pages per relay per connect (ignored by network.backfill).
   * When a relay hits the cap the fetched events are still ingested, but its cursor is not
   * advanced, so the remainder is retried on the next connect. Defaults to 50.
   */
  backfillMaxPages?: number;
}

function positiveInteger(
  value: number | undefined,
  fallback: number,
  name: string,
): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1)
    throw new Error(`${name} must be a positive integer`);
  return value;
}

/** Validates the backfill bounds of {@link ConnectOptions}, applying defaults. */
function backfillBounds(options: ConnectOptions | undefined) {
  const slack = options?.backfillSlackSeconds ?? DEFAULT_BACKFILL_SLACK_SECONDS;
  if (!Number.isFinite(slack) || slack < 0)
    throw new Error("backfillSlackSeconds must be a non-negative number");
  return {
    slack,
    pageSize: positiveInteger(
      options?.backfillPageSize,
      DEFAULT_BACKFILL_PAGE_SIZE,
      "backfillPageSize",
    ),
    maxPages: positiveInteger(
      options?.backfillMaxPages,
      DEFAULT_BACKFILL_MAX_PAGES,
      "backfillMaxPages",
    ),
  };
}

/** Options for creating a new GroupsManager */
export type GroupsManagerOptions = {
  /** The account database and per-group databases. */
  database: MarmotDatabase;
  /** The signer used for the clients identity */
  signer: EventSigner;
  /** The nostr relay pool to use for the client */
  network: NostrNetworkInterface;
  /** Optional forensic audit sink inherited by groups. Omitted by default. */
  audit?: AuditSink;
  /** Required when `audit` is set; contains stable engine/account/session metadata. */
  auditContext?: AuditContextOptions;
  /** The crypto provider to use for cryptographic operations */
  cryptoProvider?: CryptoProvider;
  /**
   * Convergence policy applied to every group (branch selection + the
   * `maxRewindCommits` rollback horizon). Keep the finite profile-1 default
   * for production. `Infinity` is an explicit debugging/forensics choice
   * that keeps arbitrarily old forks eligible and can retain unbounded evidence.
   */
  convergencePolicy?: ConvergencePolicy;
  /**
   * Ingestion-pool tuning applied to every group: max entries and max epoch-age
   * for undecryptable events held for retry. Raise both for a debugging tool
   * that aims to retain and process everything.
   */
  ingestionPool?: IngestionPoolOptions;
  /**
   * Injectable Nostr event verifier gating the live groups' 445 drain
   * (SEC-01): every inbound group-message event is verified before it
   * reaches `group.ingest()`. Defaults to applesauce's `verifyEvent`.
   */
  verifyEvent?: VerifyEventMethod;
  /** Maximum admitted image mutations per loaded group, including active work. Default 16. */
  maxPendingImageMutations?: number;
  /**
   * Where decrypted media and group images are cached; default
   * {@link memoryMediaCache} (64 MiB).
   */
  mediaCache?: MediaCacheBackend;
};

/** Events emitted by {@link GroupsManager} */
export type GroupsManagerEvents = {
  /** Emitted after the loaded set or any loaded group snapshot changes. */
  changed: (snapshots: readonly MarmotGroupSnapshot[]) => void;
  /** Emitted when the set of loaded groups changes */
  updated: (groups: MarmotGroup[]) => void;
  /** Emitted when a group is loaded from the store */
  loaded: (group: MarmotGroup) => void;
  /** Emitted when a new group is created */
  created: (group: MarmotGroup) => void;
  /** Emitted when a group is imported from a ClientState object */
  imported: (group: MarmotGroup) => void;
  /** Emitted when a group is joined */
  joined: (group: MarmotGroup) => void;
  /** Emitted when a group is unloaded */
  unloaded: (groupId: Uint8Array) => void;
  /** Emitted when a group is destroyed */
  destroyed: (groupId: Uint8Array) => void;
  /** Emitted when the client leaves a group via self-remove proposal events */
  left: (groupId: Uint8Array) => void;
  /**
   * Emitted when an inbound commit removed the client from a group — an admin's
   * involuntary Remove, or a peer committing the client's own self_remove. The
   * group's local state is kept as a `removedFromGroup` tombstone; the app may
   * call {@link GroupsManager.destroy} to purge it.
   */
  removed: (groupId: Uint8Array) => void;
  /** Emitted once for the selected, durably recorded terminal commit. */
  disbanded: (groupId: Uint8Array, evidence: GroupDisbandedEvent) => void;
  /**
   * Emitted when {@link GroupsManager.loadAll} skips a stored group that failed
   * to load. The other groups still load; `get()` on this group keeps failing
   * until its storage is repaired or the group is destroyed.
   */
  loadFailed: (groupId: Uint8Array, error: unknown) => void;
  /**
   * Emitted by a live group (see {@link GroupsManager.connect}) when a received
   * transport event could not be read (e.g. an epoch beyond the retained
   * rewind horizon). Lets the app surface dropped events instead of the
   * connection loop logging them.
   */
  unreadable: (groupId: Uint8Array, event: NostrEvent) => void;
  /**
   * Emitted by a live group (see {@link GroupsManager.connect}) when an inbound
   * kind-445 event is rejected at the trust boundary — before it ever
   * reaches `group.ingest()` — for an invalid signature or a malformed `h`
   * tag (SEC-01/WIRE-02).
   */
  rejected: (
    groupId: Uint8Array,
    event: NostrEvent,
    reason: RejectReason,
  ) => void;
  /** Every connected group result, including timer-driven invalidations, once. */
  ingestResult: (
    groupId: Uint8Array,
    result: DispositionedIngestResult,
  ) => void;
  /**
   * Emitted when a group's live state changes: `true` once
   * {@link GroupsManager.connect} enables it, `false` when it is disconnected,
   * unloaded, destroyed, left, removed or disbanded.
   */
  liveChanged: (groupId: Uint8Array, live: boolean) => void;
  /**
   * Emitted when the transport ended a live group's subscription, or an
   * attempt to backfill and subscribe failed: `error` is what it failed
   * with, or undefined when the subscription completed. The group backfills
   * from its stored cursors and resubscribes after a short delay.
   */
  subscriptionEnded: (groupId: Uint8Array, error?: unknown) => void;
};

/**
 * The inbound admission queue shared by a group session's live routes: it
 * serializes ingest batches and remembers trusted event ids.
 */
type Admission = {
  session: GroupSession;
  tail: Promise<unknown>;
  seen: BoundedIdCache;
  /**
   * Set while an admitted batch's events are not ingested: until every id in
   * `failedIds` is ingested by a later batch, or for good after a failure
   * outside ingest (`unrecoverable`).
   */
  ingestFailed: boolean;
  /** Trusted events whose ingest threw; they are retried when seen again. */
  failedIds: Set<string>;
  unrecoverable: boolean;
  /** Live periods holding this admission. */
  connections: number;
  pending: number;
  cleanup: () => void;
};

/**
 * The result of draining one admitted batch.
 */
type DrainOutcome = {
  /**
   * Events that passed the trust boundary: those handed to ingest now and
   * those an earlier batch for this group already admitted.
   */
  trusted: NostrEvent[];
  /** Whether this or an earlier admitted batch was not fully ingested. */
  failed: boolean;
};

/** A group's relays and routing id: where its kind-445 events are found. */
type GroupRoute = { relays: string[]; h: string };

/** The live state and pipeline of one group instance. */
type LiveGroup = {
  readonly group: MarmotGroup;
  readonly session: GroupSession;
  /** The live flag: the connect options while live, undefined while not. */
  readonly live$: BehaviorSubject<ConnectOptions | undefined>;
  /** Whether the current route is backfilled and subscribed. */
  readonly open$: BehaviorSubject<boolean>;
  /** Ends the pipeline for good: the group closed, or became terminal. */
  readonly stop$: Subject<void>;
  /** The admission held while live. */
  admission?: Admission;
};

/**
 * Emits once after `ms`. Unlike rxjs `timer`, which schedules through
 * `setInterval`, this uses `setTimeout`.
 */
function after(ms: number): Observable<void> {
  return new Observable<void>((subscriber) => {
    const timeout = setTimeout(() => {
      subscriber.next();
      subscriber.complete();
    }, ms);
    return () => clearTimeout(timeout);
  });
}

/** Emits each time `group` emits `event`. */
function groupEvent$(
  group: MarmotGroup,
  event: "stateChanged" | "disposed" | "removed" | "disbanded",
): Observable<void> {
  return new Observable<void>((subscriber) => {
    const next = () => subscriber.next();
    group.on(event, next);
    return () => void group.off(event, next);
  });
}

/** The route a live group watches, or null when it has none to watch. */
function groupRoute(
  group: MarmotGroup,
  options: ConnectOptions,
): GroupRoute | null {
  const relays =
    (group.relays?.length ? group.relays : options.fallbackRelays) ?? [];
  if (!relays.length) return null;
  try {
    return { relays: [...relays], h: getNostrGroupIdHex(group.state) };
  } catch {
    return null; // no nostr routing id
  }
}

function sameRoute(a: GroupRoute | null, b: GroupRoute | null): boolean {
  if (!a || !b) return a === b;
  return (
    a.h === b.h &&
    a.relays.length === b.relays.length &&
    a.relays.every((relay, index) => relay === b.relays[index])
  );
}

/**
 * Orchestrates the lifecycle of {@link MarmotGroup} instances. Delegates
 * in-memory caching and store hydration to an internal `GroupRegistry` and group
 * construction to an internal `GroupFactory`, layering the public lifecycle events
 * (created/imported/joined/destroyed/left) and the send/ingest facade on top.
 */
export class GroupsManager extends EventEmitter<GroupsManagerEvents> {
  /** The backend storing serialized group state bytes */
  /** The account database and per-group databases. */
  readonly database: MarmotDatabase;
  /** The signer used for the clients identity */
  readonly signer: EventSigner;
  /** The nostr relay pool to use for the client */
  readonly network: NostrNetworkInterface;

  /** Crypto provider for cryptographic operations */
  public cryptoProvider: CryptoProvider;

  /**
   * The media cache shared by `client.media` and group images.
   *
   * @internal
   */
  readonly mediaStore: MediaCacheStore;

  /** Owns the in-memory cache + store hydration. */
  readonly #registry: GroupRegistry;
  readonly #closeController = new AbortController();
  readonly #adoptions = new Map<string, Promise<void>>();
  readonly #maxPendingImageMutations: number;
  readonly #imageMutations = new Map<
    string,
    {
      group: Promise<MarmotGroup>;
      instance?: MarmotGroup;
      tail: Promise<unknown>;
      pending: number;
    }
  >();
  readonly #admissions = new Map<string, Admission>();
  /** Every group with a live pipeline, keyed by group id. */
  readonly #live = new Map<string, LiveGroup>();
  /** The options `connectAll()` connects new groups with; unset while off. */
  #autoConnect?: ConnectOptions;

  /** Ends the live state of a group's (given) session and retires its admission. */
  #retireConnections(group: MarmotGroup, session?: GroupSession): void {
    const live = this.#live.get(group.idStr);
    if (live && live.group === group && (!session || live.session === session))
      live.stop$.next();
    const admission = this.#admissions.get(group.idStr);
    if (admission && (!session || admission.session === session)) {
      // Retire admission immediately, but let its already-running drain
      // forward the removal result emitted after the removed lifecycle event.
      // The drain's cleanup detaches it when the last pending batch settles.
      if (!admission.pending && !admission.connections) admission.cleanup();
      if (this.#admissions.get(group.idStr) === admission)
        this.#admissions.delete(group.idStr);
    }
  }

  /** Builds new groups (the identity-signer/ciphersuite consumer). */
  readonly #factory: GroupFactory;
  /** The injectable event verifier gating the 445 drain (SEC-01). */
  readonly #verifyEvent: VerifyEventMethod;
  /** Holds each group's backfill cursor alongside its ingest state. */

  #snapshot: readonly MarmotGroupSnapshot[] = Object.freeze([]);
  readonly #snapshotListeners = new Map<MarmotGroup, () => void>();

  /** Synchronous UI snapshots of loaded groups; stable until `changed`. No storage reads. */
  get snapshot(): readonly MarmotGroupSnapshot[] {
    return this.#snapshot;
  }

  #refreshSnapshot = (): void => {
    const next = this.loaded.map((group) => group.snapshot);
    if (
      next.length === this.#snapshot.length &&
      next.every((snapshot, index) => snapshot === this.#snapshot[index])
    )
      return;
    this.#snapshot = Object.freeze(next);
    this.emit("changed", this.#snapshot);
  };

  #trackSnapshots(groups: MarmotGroup[]): void {
    const live = new Set(groups);
    for (const [group, detach] of this.#snapshotListeners)
      if (!live.has(group)) detach();
    for (const group of groups) {
      if (this.#snapshotListeners.has(group) || group.closedSignal.aborted)
        continue;
      const detach = () => {
        group.off("changed", this.#refreshSnapshot);
        group.off("disposed", detach);
        this.#snapshotListeners.delete(group);
      };
      this.#snapshotListeners.set(group, detach);
      group.on("changed", this.#refreshSnapshot);
      group.on("disposed", detach);
    }
    this.#refreshSnapshot();
  }

  constructor(options: GroupsManagerOptions) {
    super();
    const capacity = options.maxPendingImageMutations ?? 16;
    if (!Number.isSafeInteger(capacity) || capacity < 1)
      throw new Error(
        "Image mutation capacity must be a finite positive integer",
      );
    this.#maxPendingImageMutations = capacity;
    this.database = options.database;
    this.signer = options.signer;
    this.network = options.network;
    this.cryptoProvider = options.cryptoProvider ?? defaultCryptoProvider;
    this.#verifyEvent = options.verifyEvent ?? defaultVerifyEvent;
    this.mediaStore = new MediaCacheStore(
      options.mediaCache ?? memoryMediaCache(),
    );

    this.#registry = new GroupRegistry({
      database: options.database,
      mediaStore: this.mediaStore,
      convergencePolicy: options.convergencePolicy,
      ingestionPool: options.ingestionPool,
      signer: options.signer,
      network: options.network,
      audit: options.audit,
      auditContext: options.auditContext,
      cryptoProvider: this.cryptoProvider,
    });

    this.#factory = new GroupFactory({
      prepare: (state) => this.#registry.prepare(state),
      convergencePolicy: options.convergencePolicy,
      ingestionPool: options.ingestionPool,
      signer: options.signer,
      network: options.network,
      audit: options.audit,
      auditContext: options.auditContext,
      cryptoProvider: this.cryptoProvider,
      verifyEvent: this.#verifyEvent,
      mediaStore: this.mediaStore,
    });

    // Forward the registry's cache-level events as our own.
    this.#registry.on("updated", (groups) => {
      this.#trackSnapshots(groups);
      // Drop the (idle) live records of groups no longer loaded.
      for (const live of [...this.#live.values()])
        if (!groups.includes(live.group)) live.stop$.next();
      this.emit("updated", groups);
    });
    this.#registry.on("loaded", (group) => this.emit("loaded", group));
    this.#registry.on("removed", (group) => {
      this.#retireConnections(group);
      this.emit("removed", group.id);
    });
    this.#registry.on("disbanded", (group, evidence) =>
      this.emit("disbanded", group.id, evidence),
    );
    this.#registry.on("loadFailed", (groupId, error) =>
      this.emit("loadFailed", groupId, error),
    );
  }

  /** Returns the list of currently loaded group instances */
  get loaded(): MarmotGroup[] {
    return this.#registry.loaded;
  }

  /** Releases every group and connection without deleting persisted state. */
  dispose(): void {
    if (this.#closeController.signal.aborted) return;
    this.#closeController.abort();
    this.disconnectAll();
    this.#registry.dispose();
  }

  /** Lists all persisted group IDs, decoded from their hex storage keys. */
  async listIds(): Promise<Uint8Array[]> {
    return this.#registry.listIds();
  }

  /** Checks if a group exists in the backend */
  async has(groupId: Uint8Array | string): Promise<boolean> {
    return this.#registry.has(groupId);
  }

  /** Gets a group from cache or loads it from store */
  async get(groupId: Uint8Array | string): Promise<MarmotGroup> {
    return this.#registry.get(groupId);
  }

  /** Returns the protocol session for a loaded or persisted group. */
  async session(groupId: Uint8Array | string): Promise<GroupSession> {
    return (await this.get(groupId)).session;
  }

  /** Upload opaque encrypted bytes, then submit guarded metadata through MLS. */
  replaceGroupImage(
    groupId: Uint8Array | string,
    bytes: Uint8Array,
    mediaType: string,
    profile: GroupImageProfile,
    options: GroupImageOperationOptions = {},
  ): Promise<GroupImageMutationResult> {
    if (
      bytes.length > groupImageLimit(profile.maxUploadBytes, 10 * 1024 * 1024)
    )
      return Promise.resolve({ kind: "unavailable", reason: "byte-limit" });
    profile = { ...profile, endpoints: profile.endpoints?.slice() };
    options = { ...options };
    return this.#mutateImage(
      groupId,
      async (group, actorPubkey, owned, mutationSignal) => {
        const expectedParent = group.session.parentToken;
        if (
          owned!.length >
          groupImageLimit(profile.maxUploadBytes, 10 * 1024 * 1024)
        )
          return { kind: "unavailable", reason: "byte-limit" };
        const encrypted = encryptGroupImage(owned!, mediaType);
        try {
          await withGroupImageBudget(
            profile,
            { signal: mutationSignal },
            async (signal) => {
              const endpoints = await groupImageEndpoints(
                profile,
                group.image.source(),
                signal,
              );
              const endpoint = endpoints[0]!;
              const hash = bytesToHex(encrypted.metadata.imageHash);
              const upload = (encoding: "base64" | "base64url") =>
                requestGroupImage(
                  profile,
                  {
                    url: `${endpoint}/upload`,
                    method: "PUT",
                    headers: {
                      "Content-Type": "application/octet-stream",
                      "X-SHA-256": hash,
                      Authorization: createGroupImageUploadAuthorization(
                        endpoint,
                        encrypted.metadata,
                        encoding,
                      ),
                    },
                    body: encrypted.ciphertext,
                    maxBytes: groupImageLimit(
                      profile.maxDescriptorBytes,
                      16 * 1024,
                    ),
                  },
                  { signal },
                );
              // Most servers decode padded base64; retry once with BUD-11
              // base64url when the header itself is refused.
              let response = await upload("base64");
              if (response.status === 400 || response.status === 401)
                response = await upload("base64url");
              validateGroupImageUploadResponse(
                response,
                endpoint,
                hash,
                encrypted.ciphertext.length,
              );
            },
          );
        } catch (error) {
          if (group.closedSignal.aborted || group.image.closedSignal.aborted)
            return { kind: "unavailable", reason: "closed" };
          return groupImageUnavailable(error);
        }
        if (options.signal?.aborted)
          return { kind: "unavailable", reason: "cancelled" };
        const currentActor = await this.#imageActor(group, mutationSignal);
        if (currentActor !== actorPubkey)
          throw new Error("Group image actor changed before preparation");
        this.#assertImageMutation(group, actorPubkey, expectedParent);
        if (options.signal?.aborted)
          return { kind: "unavailable", reason: "cancelled" };
        const publications = await group.submitIntent({
          kind: "commit",
          actorPubkey,
          expectedParent,
          signal: mutationSignal,
          extraProposals: [
            {
              proposalType: appDataUpdateProposalType,
              appDataUpdate: {
                componentId: GROUP_BLOSSOM_IMAGE_COMPONENT_ID,
                operation: "update",
                update: encodeGroupBlossomImage(encrypted.metadata),
              },
            },
          ],
        });
        // The uploader already holds the plaintext: cache it as the current
        // image so reading it back needs no download.
        await group.image.storeUploaded(owned!, encrypted.metadata);
        return {
          kind: "published",
          publications,
        };
      },
      bytes,
      options,
    );
  }

  /** Clear canonical Blossom metadata; URL avatars and remote blobs remain. */
  clearGroupImage(
    groupId: Uint8Array | string,
    options: GroupImageOperationOptions = {},
  ): Promise<GroupImageMutationResult> {
    return this.#mutateImage(
      groupId,
      async (group, actorPubkey, _owned, signal) => ({
        kind: "published",
        publications: await group.submitIntent({
          kind: "commit",
          actorPubkey,
          expectedParent: group.session.parentToken,
          signal,
          extraProposals: [
            {
              proposalType: appDataUpdateProposalType,
              appDataUpdate: {
                componentId: GROUP_BLOSSOM_IMAGE_COMPONENT_ID,
                operation: "update",
                update: encodeGroupBlossomImage({ kind: "empty" }),
              },
            },
          ],
        }),
      }),
      undefined,
      options,
    );
  }

  #mutateImage(
    groupId: Uint8Array | string,
    operation: (
      group: MarmotGroup,
      actorPubkey: string,
      owned: Uint8Array | undefined,
      signal: AbortSignal,
    ) => Promise<GroupImageMutationResult>,
    bytes?: Uint8Array,
    options: GroupImageOperationOptions = {},
  ): Promise<GroupImageMutationResult> {
    const id = typeof groupId === "string" ? groupId : bytesToHex(groupId);
    const loaded = this.loaded.find((group) => group.idStr === id);
    let queue = this.#imageMutations.get(id);
    if (!queue || (loaded && queue.instance && queue.instance !== loaded)) {
      queue = {
        group: loaded ? Promise.resolve(loaded) : this.get(id),
        instance: loaded,
        tail: Promise.resolve(),
        pending: 0,
      };
      this.#imageMutations.set(id, queue);
    }
    if (queue.pending >= this.#maxPendingImageMutations)
      return Promise.resolve({ kind: "unavailable", reason: "byte-limit" });
    const owned = bytes?.slice();
    queue.pending++;
    const admitted = queue;
    const controller = new AbortController();
    let completed = false;
    const signals: AbortSignal[] = [];
    const abort = () => {
      const closed =
        admitted.instance &&
        (admitted.instance.closedSignal.aborted ||
          admitted.instance.image.closedSignal.aborted);
      controller.abort(
        closed
          ? new Error("Group unloaded; image mutation cancelled")
          : new GroupImageRequestError("cancelled"),
      );
    };
    const observe = (signal: AbortSignal) => {
      signals.push(signal);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    };
    if (options.signal) observe(options.signal);
    // Observe the admitted instance immediately, even while waiting in the
    // manager FIFO. Closing an image service releases every waiting caller.
    const groupReady = admitted.group.then((group) => {
      admitted.instance = group;
      if (completed) return group;
      observe(group.closedSignal);
      observe(group.image.closedSignal);
      return group;
    });
    void groupReady.catch(() => undefined);
    let rejectAdmission: (() => void) | undefined;
    const interrupted = new Promise<never>((_resolve, reject) => {
      rejectAdmission = () => reject(controller.signal.reason);
      controller.signal.addEventListener("abort", rejectAdmission, {
        once: true,
      });
      if (controller.signal.aborted) rejectAdmission();
    });
    const queued = admitted.tail
      .catch(() => undefined)
      .then(async () => {
        const group = await groupReady;
        controller.signal.throwIfAborted();
        this.#assertImageOwnerOpen(group);
        const actorPubkey = await this.#imageActor(group, controller.signal);
        controller.signal.throwIfAborted();
        this.#assertImageMutation(group, actorPubkey);
        // Preparation handles cancellation from here. Once transport starts,
        // return its publication outcome even if image closure arrives later.
        controller.signal.removeEventListener("abort", rejectAdmission!);
        return operation(group, actorPubkey, owned, controller.signal);
      });
    const result = Promise.race([queued, interrupted])
      .catch((error) => {
        if (error instanceof GroupImageRequestError)
          return groupImageUnavailable(error);
        throw error;
      })
      .finally(() => {
        completed = true;
        controller.signal.removeEventListener("abort", rejectAdmission!);
        for (const signal of signals)
          signal.removeEventListener("abort", abort);
        owned?.fill(0);
        admitted.pending--;
        if (admitted.pending === 0 && this.#imageMutations.get(id) === admitted)
          this.#imageMutations.delete(id);
      });
    // A waiting caller may cancel promptly without letting later FIFO work
    // overtake the operation that was ahead of it.
    admitted.tail = queued;
    void result.catch(() => undefined);
    return result;
  }

  #assertImageOwnerOpen(group: MarmotGroup): void {
    if (
      !this.loaded.includes(group) ||
      group.closedSignal.aborted ||
      group.image.closedSignal.aborted
    )
      throw new Error("Group unloaded; image mutation cancelled");
    group.session.assertOpen();
  }

  async #imageActor(group: MarmotGroup, signal?: AbortSignal): Promise<string> {
    this.#assertImageOwnerOpen(group);
    signal?.throwIfAborted();
    const signals = [group.closedSignal, group.image.closedSignal];
    let abort!: () => void;
    const closed = new Promise<never>((_resolve, reject) => {
      abort = () =>
        reject(
          signal?.aborted
            ? signal.reason
            : new Error("Group unloaded; image mutation cancelled"),
        );
      signal?.addEventListener("abort", abort, { once: true });
      for (const signal of signals)
        signal.addEventListener("abort", abort, { once: true });
    });
    try {
      return await Promise.race([
        Promise.resolve().then(() => {
          this.#assertImageOwnerOpen(group);
          signal?.throwIfAborted();
          return this.signer.getPublicKey();
        }),
        closed,
      ]);
    } finally {
      signal?.removeEventListener("abort", abort);
      for (const signal of signals) signal.removeEventListener("abort", abort);
    }
  }

  #assertImageMutation(
    group: MarmotGroup,
    actorPubkey: string,
    expectedParent?: string,
  ): void {
    this.#assertImageOwnerOpen(group);
    if (
      group.status !== "active" ||
      !getAdminPolicy(group.state.groupContext.extensions)?.includes(
        actorPubkey,
      ) ||
      !getGroupMemberPubkeys(group.state).includes(actorPubkey)
    )
      throw new Error(
        "Only an active group admin can change the Blossom image",
      );
    if (group.profileSupport.kind !== "supported")
      throw new Error(
        "Group image mutation requires a supported group profile",
      );
    if (group.session.terminalTombstone || group.lifecycle !== "Stable")
      throw new Error(
        "Group image mutation requires a stable active lifecycle",
      );
    if (
      expectedParent !== undefined &&
      expectedParent !== group.session.parentToken
    )
      throw new Error("Group canonical parent changed before preparation");
  }

  /** Returns the runtime publisher for a loaded or persisted group. */
  async runtime(groupId: Uint8Array | string): Promise<GroupRuntime> {
    return (await this.get(groupId)).runtime;
  }

  /** Returns the complete group info/debug model for a loaded or persisted group. */
  async info(groupId: Uint8Array | string): Promise<MarmotGroupInfo> {
    return (await this.get(groupId)).info;
  }

  /**
   * Sends a session intent through the group, convergence-gated (B5): published
   * immediately when convergence is `Settled`, otherwise queued until the
   * quiescence window settles and the queue drains. Used by `commit`/`invite`
   * and direct application-message sends; `leave` bypasses the gate.
   */
  async send(
    groupId: Uint8Array | string,
    intent: GroupSessionSendIntent,
  ): Promise<GroupPublishResult[]> {
    const group = await this.get(groupId);
    return group.submitIntent(intent);
  }

  /**
   * Invites a user to a group from their KeyPackage event (kind 30443).
   *
   * Resolves the committing member from the manager's signer, builds an Add
   * commit intent via {@link createInviteIntent} (gated on the same injected
   * verifier as the 445/1059/30443 inbound boundaries — SEC-01/WIRE-01/
   * WIRE-02), and drives it through the group session/runtime. After the
   * commit acks, the runtime delivers a Welcome to the invitee via NIP-59
   * gift wrap.
   *
   * @returns Per-relay publish responses for the commit group event.
   * @throws Error if the event is not a KeyPackage kind, fails signature
   *   verification, has invalid required-tag cardinality, has an over-long
   *   or not-current Lifetime, or the credential identity does not match
   *   the event author.
   */
  async invite(
    groupId: Uint8Array | string,
    keyPackageEvent: NostrEvent,
  ): Promise<Record<string, PublishResponse>> {
    const actorPubkey = await this.signer.getPublicKey();
    const [result] = await this.send(
      groupId,
      createInviteIntent({
        keyPackageEvent,
        actorPubkey,
        verifyEvent: this.#verifyEvent,
      }),
    );
    return result.response;
  }

  /**
   * Creates a commit from proposals and publishes it to the group.
   *
   * Resolves the committing member from the manager's signer, builds a `commit`
   * intent, and drives it through the group session/runtime. See
   * {@link GroupSessionSendIntent} for how `extraProposals`, `proposalRefs`, and
   * `welcomeRecipients` are interpreted. Requires a group admin.
   *
   * @returns Per-relay publish responses for the commit group event.
   */
  async commit(
    groupId: Uint8Array | string,
    options?: Omit<
      Extract<GroupSessionSendIntent, { kind: "commit" }>,
      "kind" | "actorPubkey"
    >,
  ): Promise<Record<string, PublishResponse>> {
    const actorPubkey = await this.signer.getPublicKey();
    const [result] = await this.send(groupId, {
      kind: "commit",
      actorPubkey,
      extraProposals: options?.extraProposals,
      expectedParent: options?.expectedParent,
      signal: options?.signal,
      proposalRefs: options?.proposalRefs,
      welcomeRecipients: options?.welcomeRecipients,
    });
    return result.response;
  }

  /** Ingests group transport events through the group's protocol session. */
  async *ingest(
    groupId: Uint8Array | string,
    events: NostrEvent[],
    options?: { maxRetries?: number },
  ): AsyncGenerator<DispositionedIngestResult> {
    const group = await this.get(groupId);
    // Route through the group facade (not the raw session) so an elected
    // self_remove auto-commit (B6) is published via the group's runtime.
    yield* group.ingest(events, options);
  }

  /**
   * Loads all groups from the store and returns the ones that loaded. Groups
   * that fail to load are skipped and reported through `loadFailed`.
   */
  async loadAll(): Promise<MarmotGroup[]> {
    return this.#registry.loadAll();
  }

  /**
   * Makes a group live: backfills its kind-445 transport events (by `#h`
   * routing tag) from the stored per-relay cursors, drains them through
   * {@link MarmotGroup.ingest}, then opens a live subscription that ingests
   * each subsequent event. Inbound events are verified and de-duplicated;
   * unreadable ones surface via the `unreadable` event.
   *
   * A live group follows its route: when a commit changes its relays or
   * routing id, it backfills from the new relays and resubscribes. When the
   * transport ends the subscription, it does the same after a short delay
   * (see `subscriptionEnded`).
   *
   * Idempotent: connecting a live group does nothing, and concurrent calls
   * share one connection. Resolves once the group is live and its route is
   * backfilled and subscribed, or once it stops being live (for example a
   * {@link disconnect} during the backfill). Removed and disbanded groups do
   * not go live. Live state is kept in memory only: after a restart, connect
   * the groups the app wants.
   */
  async connect(
    groupId: Uint8Array | string,
    options?: ConnectOptions,
  ): Promise<void> {
    backfillBounds(options);
    return this.#connect(await this.get(groupId), options ?? {});
  }

  /** Stops a group's live subscription. Does nothing if it isn't live. */
  disconnect(groupId: Uint8Array | string): void {
    const id = typeof groupId === "string" ? groupId : bytesToHex(groupId);
    const live = this.#live.get(id);
    if (live) this.#setLive(live, undefined);
  }

  /** Whether a group is live: connected, and not disconnected since. */
  isLive(groupId: Uint8Array | string): boolean {
    const id = typeof groupId === "string" ? groupId : bytesToHex(groupId);
    return this.#live.get(id)?.live$.value !== undefined;
  }

  /** The loaded groups that are live. */
  get live(): MarmotGroup[] {
    return this.loaded.filter((group) => this.isLive(group.id));
  }

  /**
   * Connects every loaded group (see {@link connect}) and keeps connecting
   * groups that are loaded, created, imported or joined later, until
   * {@link disconnectAll}. Idempotent; groups that are already live keep
   * their options. To keep only some groups live, leave this off and call
   * `connect()`/`disconnect()` per group.
   */
  connectAll(options?: ConnectOptions): void {
    if (this.#closeController.signal.aborted)
      throw new Error("Groups manager disposed");
    backfillBounds(options);
    if (!this.#autoConnect)
      for (const event of GroupsManager.#AUTO_CONNECT_EVENTS)
        this.on(event, this.#autoConnectGroup);
    this.#autoConnect = options ?? {};
    for (const group of this.loaded) this.#autoConnectGroup(group);
  }

  /** Disconnects every group and stops connecting new ones. */
  disconnectAll(): void {
    if (this.#autoConnect)
      for (const event of GroupsManager.#AUTO_CONNECT_EVENTS)
        this.off(event, this.#autoConnectGroup);
    this.#autoConnect = undefined;
    for (const live of [...this.#live.values()]) this.#setLive(live, undefined);
  }

  static readonly #AUTO_CONNECT_EVENTS = [
    "created",
    "joined",
    "imported",
    "loaded",
  ] as const;

  #autoConnectGroup = (group: MarmotGroup): void => {
    const options = this.#autoConnect;
    if (options) void this.#connect(group, options);
  };

  /** Turns the group's live flag on and waits until its route is open. */
  #connect(group: MarmotGroup, options: ConnectOptions): Promise<void> {
    if (
      this.#closeController.signal.aborted ||
      group.closedSignal.aborted ||
      group.session.destroyed ||
      group.status === "removed" ||
      group.status === "disbanded"
    ) {
      log("connect: group %s is %s — skipping", group.idStr, group.status);
      return Promise.resolve();
    }
    const live = this.#liveGroup(group);
    if (live.live$.value === undefined) this.#setLive(live, options);
    return firstValueFrom(
      combineLatest([live.live$, live.open$]).pipe(
        filter(([enabled, open]) => enabled === undefined || open),
        map(() => undefined),
      ),
    );
  }

  /** Sets the live flag, holding the session's admission while it is on. */
  #setLive(live: LiveGroup, options: ConnectOptions | undefined): void {
    if ((live.live$.value === undefined) === (options === undefined)) return;
    const { group } = live;
    if (options) {
      live.admission = this.#acquireAdmission(group, live.session);
      live.live$.next(options);
    } else {
      live.live$.next(undefined);
      const admission = live.admission!;
      live.admission = undefined;
      admission.connections--;
      this.#cleanupAdmission(group, admission);
    }
    try {
      this.emit("liveChanged", group.id, options !== undefined);
    } catch (error) {
      log("connect: liveChanged listener failed: %o", error);
    }
  }

  /**
   * Returns the group's live record, creating its pipeline:
   *
   *   live flag + group state ─▶ route ─▶ switchMap(backfill, then subscribe)
   *
   * `switchMap` tears down the previous backfill and subscription whenever
   * the flag or the route changes, so disconnects, route changes and
   * restarts all go through one mechanism.
   */
  #liveGroup(group: MarmotGroup): LiveGroup {
    const existing = this.#live.get(group.idStr);
    if (existing?.group === group && existing.session === group.session)
      return existing;
    existing?.stop$.next();

    const live: LiveGroup = {
      group,
      session: group.session,
      live$: new BehaviorSubject<ConnectOptions | undefined>(undefined),
      open$: new BehaviorSubject(false),
      stop$: new Subject(),
    };
    this.#live.set(group.idStr, live);

    // While live: the route to watch, re-read on each state change. Only a
    // new route (relays or routing id) gets past distinctUntilChanged, so
    // unrelated commits rebuild nothing. Undefined while not live.
    const target$ = live.live$.pipe(
      switchMap((options) =>
        options
          ? groupEvent$(group, "stateChanged").pipe(
              startWith(undefined),
              map(() => ({ options, route: groupRoute(group, options) })),
            )
          : of(undefined),
      ),
      distinctUntilChanged(
        (a, b) =>
          a === b ||
          (!!a &&
            !!b &&
            a.options === b.options &&
            sameRoute(a.route, b.route)),
      ),
    );
    // While live: the group closing or turning terminal ends it for good.
    const closed$ = live.live$.pipe(
      switchMap((options) =>
        options
          ? merge(
              groupEvent$(group, "disposed"),
              groupEvent$(group, "removed"),
              groupEvent$(group, "disbanded"),
            )
          : EMPTY,
      ),
    );

    target$
      .pipe(
        // A new target tears down the previous backfill and subscription.
        switchMap((target) =>
          target
            ? this.#watchRoute(live, target.options, target.route)
            : of(false),
        ),
        takeUntil(merge(live.stop$, closed$)),
        finalize(() => {
          this.#setLive(live, undefined);
          if (this.#live.get(group.idStr) === live)
            this.#live.delete(group.idStr);
          live.open$.complete();
          live.live$.complete();
        }),
      )
      .subscribe((open) => live.open$.next(open));
    return live;
  }

  /**
   * Keeps one route open: backfill, then subscribe, emitting `true` once
   * open. When the transport ends the subscription (or an attempt fails),
   * it tries again after a delay, backfilling from the stored cursors so the
   * slack covers the gap. A group with no route is trivially open.
   */
  #watchRoute(
    live: LiveGroup,
    options: ConnectOptions,
    route: GroupRoute | null,
  ): Observable<boolean> {
    if (!route) {
      log(
        "connect: group %s has no relays or routing — idle",
        live.group.idStr,
      );
      return of(true);
    }
    const restartAfter = (error?: unknown): Observable<unknown> => {
      if (!this.#wanted(live)) {
        this.#stopLive(live);
        return EMPTY;
      }
      log(
        "connect: live subscription for %s ended (%o); restarting",
        live.group.idStr,
        error ?? "complete",
      );
      try {
        this.emit("subscriptionEnded", live.group.id, error);
      } catch (err) {
        log("connect: subscriptionEnded listener failed: %o", err);
      }
      return after(LIVE_ROUTE_RESTART_DELAY_MS);
    };
    return defer(() => this.#openRoute(live, options, route)).pipe(
      map(() => true),
      startWith(false),
      retry({ delay: (error) => restartAfter(error) }),
      repeat({ delay: () => restartAfter() }),
    );
  }

  /**
   * Ends a terminal group's live state. Deferred, so the pipeline is not torn
   * down from inside one of its own operators.
   */
  #stopLive(live: LiveGroup): void {
    queueMicrotask(() => live.stop$.next());
  }

  /** Whether the live record still owns its session and admission. */
  #owns(live: LiveGroup, admission: Admission): boolean {
    const { group, session } = live;
    return (
      group.session === session &&
      this.#admissions.get(group.idStr) === admission &&
      !session.destroyed &&
      !group.closedSignal.aborted
    );
  }

  /** Whether the live record may still (re)open a route. */
  #wanted(live: LiveGroup): boolean {
    return (
      !!live.admission &&
      this.#owns(live, live.admission) &&
      !live.session.terminalTombstone
    );
  }

  #acquireAdmission(group: MarmotGroup, session: GroupSession): Admission {
    let admission = this.#admissions.get(group.idStr);
    if (admission && admission.session !== session) {
      this.#retireConnections(group, admission.session);
      admission = undefined;
    }
    if (!admission) {
      const forward = (result: DispositionedIngestResult) => {
        if (group.session !== session) return;
        if (result.kind === "unreadable")
          this.emit("unreadable", group.id, result.event);
        this.emit("ingestResult", group.id, result);
      };
      group.on("ingestResult", forward);
      admission = {
        session,
        tail: Promise.resolve(),
        // Only ids of TRUSTED (verified + exact group-scoped `h`) events live
        // here (SEC-01/WR-01): an unverified or malformed event's id must
        // never occupy this dedup slot, or a corrupted same-id forgery could
        // censor the genuine, validly-signed event arriving later.
        seen: new BoundedIdCache(SUBSCRIPTION_ID_CACHE_CAPACITY),
        ingestFailed: false,
        failedIds: new Set(),
        unrecoverable: false,
        connections: 0,
        pending: 0,
        cleanup: () => group.off("ingestResult", forward),
      };
      this.#admissions.set(group.idStr, admission);
    }
    admission.connections++;
    return admission;
  }

  #cleanupAdmission(group: MarmotGroup, admission: Admission): void {
    if (admission.connections || admission.pending) return;
    admission.cleanup();
    if (this.#admissions.get(group.idStr) === admission)
      this.#admissions.delete(group.idStr);
  }

  /**
   * Passes `events` through the trust boundary and ingests the fresh ones.
   * Batches admitted before a disconnect still drain; only a retired session
   * fences them.
   */
  async #drain(
    live: LiveGroup,
    admission: Admission,
    h: string,
    events: NostrEvent[],
  ): Promise<DrainOutcome> {
    const { group } = live;
    if (!this.#owns(live, admission)) return { trusted: [], failed: true };
    // `seen` is shared by every route of this session, so a backfill can
    // re-fetch events an earlier batch already ingested. They count towards
    // the backfill cursor unless an admitted batch has failed. A same-id
    // copy only counts if it passes the trust boundary itself: the cache
    // vouches for the id, not for this copy's `created_at`.
    const seen = admission.seen;
    const outcome: DrainOutcome = {
      trusted: [],
      failed: admission.ingestFailed,
    };
    const fresh: NostrEvent[] = [];
    for (const event of events) {
      if (!seen.has(event.id)) fresh.push(event);
      else if (
        safeVerifyEvent(this.#verifyEvent, event) &&
        getSingletonTagValue(event, "h") === h
      )
        outcome.trusted.push(event);
    }
    if (!fresh.length) return outcome;

    // Trust boundary (SEC-01/WIRE-02): verify signature, the kind-445 tag
    // set, and `h` tag cardinality BEFORE any event reaches group.ingest()
    // or occupies the dedup `seen` slot. The singleton must match this
    // group's routing id. `seen.add` MUST stay strictly after both gates
    // (T-03-24), so a valid same-id event can never be censored by forgery.
    const trusted: NostrEvent[] = [];
    for (const event of fresh) {
      if (!safeVerifyEvent(this.#verifyEvent, event)) {
        this.emit("rejected", group.id, event, "invalid-signature");
        continue;
      }
      if (
        !hasOnlyGroupEventTags(event) ||
        getSingletonTagValue(event, "h") !== h
      ) {
        this.emit("rejected", group.id, event, "tag-cardinality");
        continue;
      }
      seen.add(event.id);
      trusted.push(event);
    }
    for (const event of trusted) outcome.trusted.push(event);
    if (!trusted.length) return outcome;

    // Result delivery uses the facade event only; consuming yields as well
    // would duplicate live results and still miss timer-driven results.
    try {
      for await (const result of group.ingest(trusted)) void result;
    } catch (err) {
      // Forget the batch so a later delivery or backfill retries it; the
      // wrapper ledger dedups anything that was ingested before the failure.
      log("connect: ingest failed for group %s: %o", group.idStr, err);
      for (const event of trusted) {
        seen.delete(event.id);
        admission.failedIds.add(event.id);
      }
      admission.ingestFailed = true;
      return { trusted: [], failed: true };
    }
    for (const event of trusted) admission.failedIds.delete(event.id);
    if (!admission.unrecoverable && admission.failedIds.size === 0) {
      admission.ingestFailed = false;
      outcome.failed = false;
    }
    if (!this.#owns(live, admission)) return { trusted: [], failed: true };
    return outcome;
  }

  /**
   * Queues `events` behind every earlier batch for this group, unless the
   * route that received them is closed. `settle` runs in the same queued
   * operation, after the drain, so no later batch is ingested while it
   * inspects or persists ingest-dependent state.
   */
  #admit(
    live: LiveGroup,
    admission: Admission,
    h: string,
    open: () => boolean,
    events: NostrEvent[],
    settle?: (outcome: DrainOutcome) => Promise<void>,
  ): Promise<DrainOutcome> {
    const { group } = live;
    if (!open() || !this.#owns(live, admission))
      return Promise.resolve({ trusted: [], failed: true });
    admission.pending++;
    const work = admission.tail
      .then(async () => {
        let outcome: DrainOutcome;
        try {
          outcome = await this.#drain(live, admission, h, events);
        } catch (err) {
          log("connect: ingest failed for group %s: %o", group.idStr, err);
          admission.ingestFailed = true;
          // A failure outside ingest leaves nothing to retry by id.
          admission.unrecoverable = true;
          outcome = { trusted: [], failed: true };
        }
        if (settle && open() && this.#owns(live, admission)) {
          try {
            await settle(outcome);
          } catch (err) {
            log("connect: backfill settle failed for %s: %o", group.idStr, err);
          }
        }
        return outcome;
      })
      .finally(() => {
        admission.pending--;
        this.#cleanupAdmission(group, admission);
      });
    admission.tail = work;
    return work;
  }

  /**
   * One attempt at opening a route: backfill, then subscribe. Emits once the
   * subscription is open, errors or completes when the transport ends it,
   * and on unsubscribe cancels the backfill and closes the subscription.
   *
   * Backfill before subscribing: the backlog ingests as one batch so
   * out-of-order commits resolve together. Each relay is fetched from its own
   * cursor (newest event ingested from its last complete backfill) minus a
   * slack window, using the adapter's backfill or the paginated fallback. A
   * relay without a cursor requests its full history. Per-relay cursors let
   * a failing or incomplete relay be re-read without holding back the others.
   */
  #openRoute(
    live: LiveGroup,
    options: ConnectOptions,
    route: GroupRoute,
  ): Observable<void> {
    return new Observable<void>((subscriber) => {
      let closed = false;
      const open = () => !closed;
      // Stops a paged backfill once the route is torn down.
      const paging = new AbortController();
      let sub: Unsubscribable | undefined;
      const run = async () => {
        if (!this.#wanted(live)) {
          this.#stopLive(live);
          return;
        }
        const admission = live.admission!;
        const walkStart = await this.#backfillRoute(
          live,
          admission,
          options,
          route,
          open,
          paging.signal,
        );
        if (closed) return;
        // Backfill may itself have selected terminal state. Never seed a live
        // route after the durable tombstone has won.
        if (!this.#wanted(live)) {
          this.#stopLive(live);
          return;
        }
        // The backfill covered everything before the walk began; the slack
        // re-reads events that reached a relay late.
        const { slack } = backfillBounds(options);
        const installed = this.network
          .subscription(route.relays, {
            kinds: [GROUP_EVENT_KIND],
            "#h": [route.h],
            since: Math.max(0, Math.floor(walkStart - slack)),
          })
          .subscribe({
            next: (event) =>
              void this.#admit(live, admission, route.h, open, [event]),
            error: (error) => subscriber.error(error),
            complete: () => subscriber.complete(),
          });
        if (closed) installed.unsubscribe();
        else {
          sub = installed;
          subscriber.next();
        }
      };
      run().catch((error) => subscriber.error(error));
      return () => {
        closed = true;
        paging.abort();
        try {
          sub?.unsubscribe();
        } catch (error) {
          log("connect: subscription cleanup failed: %o", error);
        }
      };
    });
  }

  /**
   * Backfills a route from its stored per-relay cursors and, inside the
   * admission queue, persists the advanced cursors and paging progress.
   * Returns when the walk began.
   */
  async #backfillRoute(
    live: LiveGroup,
    admission: Admission,
    options: ConnectOptions,
    route: GroupRoute,
    open: () => boolean,
    signal: AbortSignal,
  ): Promise<number> {
    const { group, session } = live;
    const { relays, h } = route;
    const { slack, pageSize, maxPages } = backfillBounds(options);
    const nowSeconds = () => Math.floor(Date.now() / 1000);
    const cursors = new Map<string, number>();
    const since = new Map<string, number>();
    // Per-relay progress of an earlier page-capped backfill: the walk skips
    // ranges already fetched, so history beyond the cap is reached over
    // several connects instead of re-reading the newest pages every time.
    const resume = new Map<string, BackfillProgress>();
    for (const relay of relays) {
      const cursor = await readBackfillCursor(
        session.database,
        relay,
        nowSeconds(),
      );
      if (cursor !== undefined) {
        cursors.set(relay, cursor);
        since.set(relay, Math.max(0, Math.floor(cursor - slack)));
      }
      const progress = await readBackfillProgress(
        session.database,
        relay,
        nowSeconds(),
      );
      if (progress)
        resume.set(relay, {
          from: progress.from,
          to: Math.floor(progress.to - slack),
        });
    }
    const walkStart = nowSeconds();
    const backfill = await fetchGroupBackfill(
      this.network,
      relays,
      { kinds: [GROUP_EVENT_KIND], "#h": [h] },
      {
        since,
        pageSize,
        maxPages,
        resume,
        signal,
        getSyncPairs: session.database.wrappers.getSyncPairs?.bind(
          session.database.wrappers,
        ),
        // The admission trust gates, applied before copies are collapsed by
        // id so a forged copy cannot displace the genuine event.
        accept: (event) =>
          safeVerifyEvent(this.#verifyEvent, event) &&
          getSingletonTagValue(event, "h") === h,
      },
    );
    await this.#admit(
      live,
      admission,
      h,
      open,
      backfill.events,
      async (drained) => {
        // Decided inside the admission queue: no other batch for this group
        // can be ingested (and pool, retain, or fail) between reading the
        // state below and persisting the cursor and progress.
        if (drained.failed || session.terminalTombstone) return;
        // Events the group holds only in memory are lost on restart, so
        // neither the cursor nor recorded progress may pass them: the
        // undecryptable-so-far pool and capacity-refused input (pooled
        // without yielding a result), and input retained while a commit
        // publication or merge is in progress.
        const held = group.pendingEvents();
        const retained = session.retainedEvents();

        await this.#recordBackfillProgress(
          group,
          session,
          backfill,
          resume,
          [...held, ...retained],
          walkStart,
        );

        await this.#advanceBackfillCursors(
          group,
          session,
          backfill,
          drained.trusted,
          held,
          retained,
          cursors,
          nowSeconds(),
        );
      },
    );
    return walkStart;
  }

  /**
   * Updates a relay's backfill row (`null` removes a field), unless the group
   * is destroyed or disbanded. Their cleanup purges the group's ingest state,
   * possibly while this write is in flight, so a field written as the group
   * closes is removed again.
   */
  async #writeBackfillRecord(
    group: MarmotGroup,
    session: GroupSession,
    relay: string,
    update: BackfillUpdate,
  ): Promise<void> {
    const closed = () =>
      group.session !== session ||
      session.destroyed ||
      session.terminalTombstone !== undefined;
    if (closed()) return;
    const db = session.database;
    await updateBackfillRecord(db, relay, update);
    if (!closed()) return;
    const undo: BackfillUpdate = {};
    if (update.cursor != null) undo.cursor = null;
    if (update.progress != null) undo.progress = null;
    if (undo.cursor === null || undo.progress === null)
      await updateBackfillRecord(db, relay, undo);
  }

  /**
   * Advances the cursor of each relay whose backfill completed, from the
   * events it returned that admission trusted. A relay that hit the page
   * cap, saturated a second, or failed keeps its cursor, so its next connect
   * re-reads the same window. Persistence failures are logged, never thrown.
   */
  async #advanceBackfillCursors(
    group: MarmotGroup,
    session: GroupSession,
    backfill: PagedBackfillResult,
    trusted: readonly NostrEvent[],
    held: readonly NostrEvent[],
    retained: readonly NostrEvent[],
    cursors: ReadonlyMap<string, number>,
    nowSeconds: number,
  ): Promise<void> {
    const trustedIds = new Set(trusted.map((event) => event.id));
    for (const outcome of backfill.relays) {
      if (outcome.status !== "complete") continue;
      const previous = cursors.get(outcome.relay);
      const next = nextBackfillCursor({
        ingested: [
          ...(outcome.confirmedPair ? [outcome.confirmedPair] : []),
          ...(backfill.relayEvents.get(outcome.relay) ?? []).filter((event) =>
            trustedIds.has(event.id),
          ),
        ],
        held,
        retained,
        previous,
        nowSeconds,
      });
      if (next === undefined || next === previous) continue;
      try {
        await this.#writeBackfillRecord(group, session, outcome.relay, {
          cursor: next,
        });
      } catch (err) {
        log("connect: failed to persist cursor for %s: %o", group.idStr, err);
      }
    }
  }

  /**
   * Records each relay's resumable paging progress after a backfill has been
   * ingested: a capped relay stores the range now fetched (`[until, walk
   * start]`, ended strictly below the second of the oldest event still held
   * in memory), a completed
   * relay drops its record. Saturated or failed relays keep any earlier
   * record unchanged. Persistence failures are logged, never thrown.
   */
  async #recordBackfillProgress(
    group: MarmotGroup,
    session: GroupSession,
    backfill: PagedBackfillResult,
    recorded: ReadonlyMap<string, BackfillProgress>,
    held: readonly NostrEvent[],
    walkStart: number,
  ): Promise<void> {
    for (const outcome of backfill.relays) {
      const relay = outcome.relay;
      try {
        if (outcome.status === "complete") {
          if (recorded.has(outcome.relay))
            await this.#writeBackfillRecord(group, session, relay, {
              progress: null,
            });
        } else if (outcome.status === "capped") {
          const from = outcome.until;
          // End strictly below the oldest held event: its whole second must
          // be re-read (a jump inside it could skip same-second events).
          const oldestHeld = oldestCreatedAt(held, from);
          const to = Math.min(
            walkStart,
            oldestHeld === undefined ? walkStart : oldestHeld - 1,
          );
          if (from <= to)
            await this.#writeBackfillRecord(group, session, relay, {
              progress: { from, to },
            });
          // Nothing durable to record: drop any older range, which may
          // cover the held event too.
          else if (recorded.has(outcome.relay))
            await this.#writeBackfillRecord(group, session, relay, {
              progress: null,
            });
        }
      } catch (err) {
        log("connect: failed to persist backfill progress: %o", err);
      }
    }
  }

  /**
   * Persists and caches a group built from a {@link ClientState}, emitting
   * the given lifecycle event. Used by higher-level flows (e.g. joining from
   * a welcome message) that construct ClientStates themselves.
   *
   * @param state - The ClientState to adopt
   * @returns The persisted and cached MarmotGroup
   * @throws Error if a group with the same id already exists
   */
  async adoptClientState(
    state: ClientState,
    options?: {
      /** Which lifecycle event to emit. Defaults to `"imported"`. */
      emit?: "imported" | "joined";
      /** Runs after duplicate rejection while adoption for this group is serialized. */
      beforeAdopt?: () => Promise<void>;
    },
  ): Promise<MarmotGroup> {
    return this.#adoptClientState(state, options);
  }

  /**
   * Only a fully validated Welcome may enter the rejoin path. Choosing the
   * public `joined` event when importing a state does not authorize replacement.
   */
  async #adoptClientState(
    state: ClientState,
    options?: {
      emit?: "imported" | "joined";
      beforeAdopt?: () => Promise<void>;
      allowRejoin?: boolean;
      adoptionId?: string;
    },
  ): Promise<MarmotGroup> {
    const eventName = options?.emit ?? "imported";
    const id = bytesToHex(state.groupContext.groupId);
    const previous = this.#adoptions.get(id) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#adoptions.set(id, gate);
    await previous;
    try {
      if (await this.#registry.has(state.groupContext.groupId)) {
        if (options?.allowRejoin) {
          const existing = await this.#registry.get(state.groupContext.groupId);
          if (existing.status === "removed") {
            const previousSession = existing.session;
            await existing.rejoinFromWelcome(state, {
              beforeAdopt: options.beforeAdopt,
              adoptionId: options.adoptionId,
            });
            this.#retireConnections(existing, previousSession);
            // Adoption is already durable. Application observers must not turn
            // success into an apparent failure (and an unsafe duplicate retry).
            try {
              this.#registry.emit("updated", this.#registry.loaded);
            } catch (error) {
              log("rejoin updated listener failed: %o", error);
            }
            try {
              this.emit("joined", existing);
            } catch (error) {
              log("rejoin joined listener failed: %o", error);
            }
            return existing;
          }
        }
        throw new Error(`Group ${id} already exists`);
      }
      await options?.beforeAdopt?.();

      const handle = await this.#registry.prepare(
        state,
        eventName === "joined" ? "join" : "create",
      );
      const group = await this.#registry.build(state, handle.database);

      // Persist initial state via the group's own save() path.
      // MarmotGroup.save() is the single writer into the group state store.
      try {
        // A failed initial save and failed rollback may leave a marker-only
        // database. Never let a later import inherit that Welcome's proof.
        await group.session.records.update({
          adoptionIds: options?.adoptionId ? [options.adoptionId] : null,
        });
        await group.save(true);
      } catch (error) {
        group.dispose();
        await handle.abort().catch(() => undefined);
        throw error;
      }
      await handle.complete();

      await this.#registry.track(group);
      this.emit(eventName, group);
      log("adopted group %s (emit=%s)", id, eventName);

      return group;
    } finally {
      release();
      if (this.#adoptions.get(id) === gate) this.#adoptions.delete(id);
    }
  }

  /**
   * Imports a new group from a {@link ClientState} object, persisting it to
   * the store and emitting `imported`.
   */
  async import(state: ClientState): Promise<MarmotGroup> {
    return this.adoptClientState(state, { emit: "imported" });
  }

  /**
   * Joins a group from a decoded MLS {@link Welcome} using locally held key
   * package candidates (produced by `KeyPackageManager.selectForWelcome`).
   *
   * Mirrors the darkmatter engine `do_join_welcome`: the KeyPackageRef→private
   * bundle match and the MLS join happen here, in the group layer, not in the
   * composition root. Tries candidates in priority order, then requires the
   * joined GroupContext to classify as the current `0x8009` profile
   * (rejecting legacy, mixed, and neither) and every member leaf's proof to
   * validate against the group ciphersuite — both before adopting state, per
   * `refs/marmot/app-components/account-identity-proof-v2.md` "Migration from
   * v1" — then adopts the resulting state and emits `joined`.
   *
   * @returns The joined group and the KeyPackageRef that was consumed (so the
   *   caller can mark it used), or `consumedKeyPackageRef: null` if none matched.
   */
  async joinFromWelcome(options: {
    welcome: Welcome;
    candidates: WelcomeKeyPackageCandidate[];
    ciphersuiteImpl: CiphersuiteImpl;
    /** Records durable cleanup intent only after validation and duplicate rejection. */
    beforeAdopt?: (
      groupId: Uint8Array,
      keyPackageRef: Uint8Array,
      adoptionId: string,
    ) => Promise<void>;
  }): Promise<{
    group: MarmotGroup;
    consumedKeyPackageRef: Uint8Array | null;
  }> {
    const { welcome, candidates, ciphersuiteImpl } = options;

    if (candidates.length === 0) {
      throw new Error(
        "No matching KeyPackage found in local store. Make sure you have published a KeyPackage event.",
      );
    }

    let clientState: ClientState | null = null;
    let groupInfo: GroupInfo | null = null;
    let lastError: Error | null = null;
    let consumedKeyPackageRef: Uint8Array | null = null;

    for (const candidate of candidates) {
      try {
        isReusableKeyPackage(candidate.publicPackage);
        const joined = await joinGroupWithExtensions({
          context: {
            cipherSuite: ciphersuiteImpl,
            authService: marmotAuthService,
            clientConfig: defaultMarmotClientConfig,
            externalPsks: {},
          },
          welcome,
          keyPackage: candidate.publicPackage,
          privateKeys: candidate.privatePackage,
        });
        clientState = joined.state;
        groupInfo = joined.groupInfo;
        consumedKeyPackageRef = candidate.keyPackageRef;
        break;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
      }
    }

    if (!clientState) {
      throw new Error(
        lastError
          ? `Failed to join group with any matching key package. Last error: ${lastError.message}`
          : "Failed to join group with any matching key package",
      );
    }

    // Full tentative validation precedes the serialized persistence boundary.
    validateWelcomeGroup(clientState, groupInfo!);
    const ref = consumedKeyPackageRef;
    const adoptionId = bytesToHex(clientState.confirmationTag);
    const group = await this.#adoptClientState(clientState, {
      emit: "joined",
      allowRejoin: true,
      adoptionId,
      beforeAdopt: async () => {
        if (ref)
          await options.beforeAdopt?.(
            clientState.groupContext.groupId,
            ref,
            adoptionId,
          );
      },
    });
    return { group, consumedKeyPackageRef };
  }

  /** Unloads a group from the client but does not remove it from the store */
  async unload(groupId: Uint8Array | string): Promise<void> {
    const hex = typeof groupId === "string" ? hexToBytes(groupId) : groupId;
    this.#registry.untrack(hex);
    this.emit("unloaded", hex);
  }

  /** Destroys a group and purges the group history */
  async destroy(groupId: Uint8Array | string): Promise<void> {
    const id = typeof groupId === "string" ? groupId : bytesToHex(groupId);
    log("destroying group %s", id);

    let group = this.#registry.peek(id);
    if (!group) {
      try {
        group = await this.#registry.load(id);
      } catch (error) {
        // A stored group that cannot load must still be removable: drop its
        // storage directly instead of leaving it stuck forever.
        if (!(await this.database.account.groups.get(id))) throw error;
        log("group %s failed to load; dropping its storage: %o", id, error);
        await this.#registry.drop(id);
      }
    }

    // NOTE: MarmotGroup.destroy() is the single owner of removing a loaded
    // group's state from storage. It emits `destroyed`, which the registry
    // listener uses to clear the in-memory cache and emit `updated`.
    await group?.destroy();

    const hexId = typeof groupId === "string" ? hexToBytes(groupId) : groupId;
    this.emit("destroyed", hexId);
  }

  /**
   * Leaves a group by publishing a self-remove proposal and purging all
   * local group data from storage. The group stays listed with status `left`
   * until {@link destroy} removes that record or a new Welcome rejoins it.
   *
   * At least one relay must acknowledge the proposals before local state is
   * destroyed. If no relay acks, an error is thrown and local state is
   * preserved so the caller can retry.
   *
   * Admins cannot self-remove: an admin first leaves the admin list (another
   * admin must remain), and the last admin can disband the group instead.
   *
   * @param groupId - The group ID as a hex string or Uint8Array.
   * @returns The relay publish responses for the leave proposal event(s).
   */
  async leave(
    groupId: Uint8Array | string,
  ): Promise<Record<string, PublishResponse>> {
    const id = typeof groupId === "string" ? groupId : bytesToHex(groupId);
    log("leaving group %s", id);

    const group = this.#registry.peek(id) ?? (await this.#registry.load(id));
    if (group.status === "disbanded") throw new GroupTerminalError();
    const groupIdBytes =
      typeof groupId === "string" ? hexToBytes(groupId) : groupId;

    // "leave is a SendIntent": the session builds the self-remove proposals
    // (RFC 9420 §12.4 — a member cannot commit a Remove targeting their own
    // leaf, so an admin applies them later) and we publish them here.
    const ownPubkey = await this.signer.getPublicKey();
    if (group.groupData?.adminPubkeys.includes(ownPubkey))
      throw new Error(
        group.groupData.adminPubkeys.length > 1
          ? "Group admins cannot leave: remove yourself from the admins first"
          : "The last group admin cannot leave: promote another admin first, or disband the group",
      );
    const effects = await group.session.leave(ownPubkey);

    const response: Record<string, PublishResponse> = {};
    for (const result of await group.runtime.publishEffects(effects))
      Object.assign(response, result.response);

    // publishEffects already throws on no-ack, but guard local destruction
    // behind an explicit ack check so state is preserved on failure and the
    // caller can retry.
    if (!hasAck(response)) {
      throw new Error(
        "Failed to publish leave proposals: no relay acknowledged. Local state preserved — retry leave() to try again.",
      );
    }

    // group.destroy() purges local state and emits `destroyed`; the registry
    // listener clears the in-memory cache and emits `updated`.
    await group.destroy();
    await this.#registry.markLeft(id);

    this.emit("left", groupIdBytes);

    return response;
  }

  /** Creates a new simple group */
  async create(
    name: string,
    options?: CreateGroupOptions,
  ): Promise<MarmotGroup> {
    log("creating group %o", name);
    const group = await this.#factory.create(name, options);

    await this.#registry.track(group);
    this.emit("created", group);
    log("created group %s", group.idStr);

    return group;
  }

  /**
   * Watches for changes to the groups in the store.
   * Returns an async generator that yields the current list of groups
   * whenever the store changes.
   */
  watch(options?: {
    /** Watch loaded groups and their UI state without loading storage. Call loadAll() to hydrate first. */
    includeStateChanges?: boolean;
    signal?: AbortSignal;
  }): AsyncGenerator<MarmotGroup[]> {
    if (options?.includeStateChanges) {
      return watchCurrent({
        read: () => this.loaded,
        subscribe: (changed) => {
          this.on("changed", changed);
          return () => this.off("changed", changed);
        },
        signal: options.signal,
      });
    }
    return watchCurrent({
      read: async () => [...(await this.loadAll())],
      subscribe: (changed) => {
        this.on("updated", changed);
        return () => this.off("updated", changed);
      },
      signal: options?.signal,
    });
  }
}
