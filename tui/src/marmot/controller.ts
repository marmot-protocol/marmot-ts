import type { Rumor } from "applesauce-common/helpers/gift-wrap";
import { getEventHash, type NostrEvent } from "applesauce-core/helpers/event";
import { normalizeRelayUrl } from "applesauce-core/helpers";
import {
  normalizeToProfilePointer,
  npubEncode,
} from "applesauce-core/helpers/pointers";
import {
  getProfileContent,
  type ProfileContent,
} from "applesauce-core/helpers/profile";
import { relaySet } from "applesauce-core/helpers/relays";
import type { EventStore } from "applesauce-core/event-store";
import type { AddressPointerLoader } from "applesauce-loaders/loaders";
import { EMPTY, catchError, filter, Subscription } from "rxjs";

import {
  createApplicationMessageIntent,
  createChatRumor,
  type ListedKeyPackage,
  type MarmotClient,
  type MarmotGroup,
  Proposals,
  PublicationUncertainError,
  type UnreadInvite,
  type Unsubscribable,
  type WelcomeRecipient,
} from "@internet-privacy/marmot-ts/client";
import {
  ADDRESSABLE_KEY_PACKAGE_KIND,
  createInboxRelayListEvent,
  createNip65RelayListEvent,
  getKeyPackageClient,
  getKeyPackageIdentifier,
  getKeyPackageReference,
  selectCurrentKeyPackages,
} from "@internet-privacy/marmot-ts";
import {
  encryptedMediaBlossomDefault,
  getMediaAttachmentOutcomes,
  safeMediaFilename,
  StaleMediaPreparationError,
} from "@internet-privacy/marmot-ts/core";
import type { Proposal } from "@internet-privacy/marmot-ts/mls";
import {
  uploadAuditLogFile,
  type AuditLogUploadResult,
} from "@internet-privacy/marmot-ts/extra/audit/node";

import createDebug from "debug";

import { readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { guessMediaType } from "./mime.js";
import { LOOKUP_RELAYS, type Directory } from "../helpers/discovery.js";
import { ProfileSearch } from "../helpers/profile-search.js";
import type { RelayPool } from "../helpers/relay-pool.js";
import {
  groupIsAdmin,
  groupMediaServers,
  groupName,
  hexShort,
  npubShort,
} from "./format.js";
import {
  deriveRelayListStatus,
  describeRelayListGap,
  relayListsComplete,
  type RelayListStatus,
} from "./relay-lists.js";

/** Kind of the chat rumors {@link createChatRumor} produces (Marmot chat message). */
const CHAT_MESSAGE_KIND = 9;

/** Kind of NIP-25 reaction rumors (an emoji reaction to a chat message). */
const REACTION_KIND = 7;

/** How many of the newest reaction rumors the live window holds per group. */
const REACTION_WINDOW = 500;

/** How many of the newest messages the live history window holds per group. */
const HISTORY_WINDOW = 50;

/**
 * How long a kind 0 profile in the store is trusted before the profile picker
 * asks the relays for it again.
 */
const PROFILE_TTL_MS = 60 * 60 * 1000;

/**
 * Invite ingester diagnostics — gift-wrap subscription setup, every kind-1059
 * seen (id/author/relay), ingest dedupe result, and decrypt outcome.
 * Enable with `DEBUG=opentui:invite` (opentui enables `*` by default). Pair with
 * `DEBUG=marmot-ts:*` to also see the library's `InviteManager` decrypt logs.
 */
const inviteLog = createDebug("opentui:invite");

/** Minimal signer shape (applesauce `EventSigner`) the controller needs. */
type Signer = {
  getPublicKey(): Promise<string> | string;
  signEvent(draft: any): Promise<NostrEvent> | NostrEvent;
};

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

/** Formats a byte count as a short human-readable size (e.g. "1.4 KB"). */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

function codePointHex(value: number): string {
  return `0x${value.toString(16).padStart(4, "0")}`;
}

function normalizeRelays(relays: string[]): string[] {
  return relaySet(
    relays.flatMap((relay) => {
      try {
        return [normalizeRelayUrl(relay)];
      } catch {
        return [];
      }
    }),
  );
}

function extensionDetails(
  extensions: { extensionType: number; extensionData: unknown }[],
): KeyPackageExtensionDetails[] {
  return extensions.map((extension) => ({
    type: codePointHex(extension.extensionType),
    dataHex:
      extension.extensionData instanceof Uint8Array
        ? hex(extension.extensionData)
        : JSON.stringify(extension.extensionData),
  }));
}

function requiredCapabilitiesDetails(
  extensions: { extensionType: number; extensionData: any }[],
): RequiredCapabilitiesDetails | null {
  const required = extensions.find(
    (extension) => extension.extensionType === 3,
  );
  if (!required) return null;
  return {
    extensionTypes: (required.extensionData.extensionTypes ?? []).map(
      codePointHex,
    ),
    proposalTypes: (required.extensionData.proposalTypes ?? []).map(
      codePointHex,
    ),
    credentialTypes: (required.extensionData.credentialTypes ?? []).map(
      codePointHex,
    ),
  };
}

function latestPublished(pkg: ListedKeyPackage): NostrEvent | null {
  return (pkg.published ?? []).reduce<NostrEvent | null>(
    (newest, event) =>
      !newest || event.created_at > newest.created_at ? event : newest,
    null,
  );
}

function publishedAt(pkg: ListedKeyPackage): number {
  return latestPublished(pkg)?.created_at ?? 0;
}

function keyPackageDetails(pkg: ListedKeyPackage): KeyPackageDetails {
  const capabilities = pkg.publicPackage.leafNode.capabilities;
  const keyPackageExtensions = extensionDetails(pkg.publicPackage.extensions);
  const leafNodeExtensions = extensionDetails(
    pkg.publicPackage.leafNode.extensions,
  );

  return {
    refHex: hex(pkg.keyPackageRef),
    used: pkg.used === true,
    publishedCount: pkg.published?.length ?? 0,
    cipherSuite: codePointHex(pkg.publicPackage.cipherSuite),
    initKeyHex: hex(pkg.publicPackage.initKey),
    signatureHex: hex(pkg.publicPackage.signature),
    capabilities: {
      versions: capabilities.versions.map(codePointHex),
      ciphersuites: capabilities.ciphersuites.map(codePointHex),
      extensions: capabilities.extensions.map(codePointHex),
      proposals: capabilities.proposals.map(codePointHex),
      credentials: capabilities.credentials.map(codePointHex),
    },
    keyPackageExtensions,
    leafNodeExtensions,
    requiredCapabilities:
      requiredCapabilitiesDetails(pkg.publicPackage.extensions as any[]) ??
      requiredCapabilitiesDetails(
        pkg.publicPackage.leafNode.extensions as any[],
      ),
  };
}

/**
 * Where (and how) to upload this device's audit JSONL. Set when the user passes
 * `--audit-upload`; absent leaves {@link MarmotController.uploadAuditLog} a no-op.
 * Account identity is NOT sent here — it lives in the JSONL rows; only the
 * non-identifying client labels travel as `X-Goggles-*` headers.
 */
export interface AuditUploadConfig {
  /** Goggles tracker endpoint (https, or loopback http for local testing). */
  endpoint: string;
  /** Bearer token; required for non-loopback endpoints. */
  bearerToken?: string;
  /** Non-identifying client labels sent as `X-Goggles-*` headers. */
  source?: { deviceLabel?: string; platform?: string; appVersion?: string };
}

export interface MarmotControllerOptions {
  client: MarmotClient;
  pool: RelayPool;
  directory: Directory;
  /** Shared reactive event cache; also exposed to React for `useProfile`. */
  eventStore: EventStore;
  signer: Signer;
  pubkey: string;
  /**
   * Bootstrap/discovery relays — where the account reads its own advertised
   * relay lists from on startup. Read-only: never a publish target. The account
   * starts with *unknown* operating relays and discovers them before publishing,
   * so it never publishes to the bootstrap defaults.
   */
  relays: string[];
  /** This device's key-package slot (`d` tag / clientId). */
  clientId: string;
  /** When true, error logs include the full stack trace and cause chain. */
  debug: boolean;
  /** Audit JSONL output path when forensic recording is enabled. */
  auditLogPath?: string;
  /** Goggles upload target for the audit JSONL; absent disables uploading. */
  auditUpload?: AuditUploadConfig;
  /** Optional sink for status lines when the UI has no on-screen log panel. */
  statusLog?: (line: StatusLine) => void;
  /**
   * Ranked people search for invites and mentions. Defaults to an unsaved
   * {@link ProfileSearch} with search off.
   */
  profileSearch?: ProfileSearch;
  /**
   * Fetches replaceable events from relays for the shared store. Used to ask
   * again for members' profiles that may have gone stale; `setup.ts` passes
   * the store's own loader, which saves what it finds.
   */
  profileLoader: AddressPointerLoader;
  /**
   * Optional teardown hook run on {@link MarmotController.stop}, e.g. to close
   * the SQLite connection and flush its WAL.
   */
  dispose?: () => void;
}

/** A single decrypted chat message rendered in the timeline. */
export interface ChatMessage {
  id: string;
  groupId: string;
  authorPubkey: string;
  /** A short, human label for the author ("you" or a truncated npub). */
  authorLabel: string;
  content: string;
  createdAt: number;
  /** True when this client authored the message (local echo). */
  mine: boolean;
  /**
   * The rumor id of the message this one replies to, parsed from the NIP-C7
   * `q` tag. Undefined for top-level messages.
   */
  replyToId?: string;
  /** The pubkey of the replied-to author, from the `q` tag (index 3). */
  replyToPubkey?: string;
  /**
   * Emoji reactions to this message, aggregated per emoji (NIP-25 kind 7
   * rumors). Empty/undefined when nobody has reacted.
   */
  reactions?: ReactionSummary[];
  /**
   * Encrypted-media attachments carried on this message as `imeta` tags. The
   * stable display fields are parsed from the tag; the live `status`/`data`
   * fetch state is overlaid during timeline projection. Undefined when the
   * message has no attachments.
   */
  attachments?: ChatAttachment[];
}

/**
 * Where an attachment is: `remote` files are downloaded only when saved;
 * `ready` ones are in the media cache (images also in memory for preview).
 */
export type AttachmentStatus =
  "pending" | "fetching" | "remote" | "ready" | "error";

/** A single encrypted-media attachment as rendered in the timeline. */
export interface ChatAttachment {
  /** `<messageId>:<index>`, unique within the group. */
  id: string;
  /** Position among the message's `imeta` tags; with the message id, its address. */
  index: number;
  /** Display filename from the `imeta` tag. */
  filename: string;
  /** Canonical media (MIME) type from the `imeta` tag. */
  mediaType: string;
  /** Optional `<width>x<height>` render hint. */
  dim?: string;
  /** Where this blob is in its fetch+decrypt lifecycle. */
  status: AttachmentStatus;
  /** Decrypted image bytes for the preview, once `status` is `"ready"`. */
  data?: Uint8Array;
  /** Plaintext size in bytes, once known. */
  size?: number;
  /** Human-readable failure reason when `status` is `"error"`. */
  error?: string;
}

/** Internal per-attachment state, keyed by `<messageId>:<index>`. */
interface MediaRecord {
  status: AttachmentStatus;
  data?: Uint8Array;
  size?: number;
  error?: string;
}

/** One emoji's worth of reactions on a message, aggregated across reactors. */
export interface ReactionSummary {
  /** The reaction emoji (the kind 7 rumor `content`). */
  emoji: string;
  /** Number of distinct members who reacted with this emoji. */
  count: number;
  /** True when this client is one of the reactors. */
  mine: boolean;
}

/** A single decoded reaction rumor, indexed by its own rumor id. */
interface ReactionRecord {
  /** The id of the message this reaction targets (the `e` tag). */
  targetId: string;
  /** The reaction emoji (rumor `content`). */
  emoji: string;
  /** The reactor's pubkey. */
  pubkey: string;
}

/** Per-group state for loading older (off-window) messages on demand. */
export interface PaginationState {
  /** True while an older page is being loaded. */
  loadingOlder: boolean;
  /** True once the oldest stored message has been reached. */
  exhausted: boolean;
}

export interface StatusLine {
  id: number;
  level: "info" | "warn" | "error";
  text: string;
  at: number;
}

/**
 * This client's single KeyPackage (the one in its `clientId` slot) plus the
 * KeyPackages the account's other devices have published to its outbox relays.
 */
export interface KeyPackageSummary {
  /** This client's KeyPackage, or null before one has been published. */
  current: KeyPackageDetails | null;
  /** When this client's KeyPackage was last published (seconds), if known. */
  publishedAt: number | null;
  /** Event id (hex) of this client's latest published KeyPackage, if any. */
  publishedId: string | null;
  /** The newest KeyPackage per other-device slot, newest first. */
  otherDevices: DeviceKeyPackage[];
  /** True while the other devices' KeyPackages are being fetched. */
  otherDevicesLoading: boolean;
}

/** Another device's published KeyPackage (kind 30443) for this account. */
export interface DeviceKeyPackage {
  /** The device's addressable slot (`d` tag). */
  slot: string;
  eventId: string;
  createdAt: number;
  /** The KeyPackageRef (`i` tag) hex, if present. */
  refHex: string | null;
}

export interface KeyPackageExtensionDetails {
  type: string;
  dataHex: string;
}

export interface RequiredCapabilitiesDetails {
  extensionTypes: string[];
  proposalTypes: string[];
  credentialTypes: string[];
}

export interface KeyPackageDetails {
  refHex: string;
  used: boolean;
  publishedCount: number;
  cipherSuite: string;
  initKeyHex: string;
  signatureHex: string;
  capabilities: {
    versions: string[];
    ciphersuites: string[];
    extensions: string[];
    proposals: string[];
    credentials: string[];
  };
  keyPackageExtensions: KeyPackageExtensionDetails[];
  leafNodeExtensions: KeyPackageExtensionDetails[];
  requiredCapabilities: RequiredCapabilitiesDetails | null;
}

/**
 * The current KeyPackage event (kind 30443) of one of an invitee's devices,
 * annotated with whether it can be added to the active group. One invitee can
 * use several devices (one slot each); the invite UI lists one entry per device
 * so an admin can choose which device(s) to add.
 */
export interface InviteCandidate {
  /** The KeyPackage event id (stable selection key). */
  id: string;
  /** The raw KeyPackage event, handed back to {@link MarmotController.inviteKeyPackages}. */
  event: NostrEvent;
  /** Event `created_at` (seconds); the list is sorted newest-first. */
  createdAt: number;
  /** The addressable slot (`d` tag) identifying the publishing device, if any. */
  deviceId: string | null;
  /** The publishing app's name (`client` tag), if any. */
  client: string | null;
  /** The KeyPackageRef (`i` tag) hex, if present. */
  refHex: string | null;
  /** The KeyPackage's MLS cipher suite, hex. */
  cipherSuite: string;
  /** True when the KeyPackage satisfies every group add requirement. */
  invitable: boolean;
  /** True when this KeyPackage's account is already a group member. */
  alreadyMember: boolean;
  /** Human-readable reasons the KeyPackage is not invitable (empty when it is). */
  reasons: string[];
}

/** The invitee's KeyPackages resolved against a specific group. */
export interface InviteCandidates {
  pubkey: string;
  npub: string;
  /** The group these candidates were evaluated against (hex id). */
  groupId: string;
  groupName: string;
  candidates: InviteCandidate[];
}

/**
 * An unread invite annotated with whether we can actually act on it. `joinable`
 * is true iff we still hold the target KeyPackage the Welcome is addressed to;
 * non-joinable invites are hidden by default but can be revealed in the panel
 * (e.g. to confirm an invite arrived even if its KeyPackage has since rotated).
 */
export interface InviteEntry {
  invite: UnreadInvite;
  joinable: boolean;
}

/** Decrypted group metadata previewed from a Welcome before joining. */
export interface InvitePreviewGroup {
  name: string;
  description: string;
  adminPubkeys: string[];
  relays: string[];
}

/**
 * Everything we can surface about an invite *before* committing to join it —
 * see {@link MarmotController.previewInvite}. Rumor-level fields decode without
 * key material; `group` requires decrypting the Welcome with our matching
 * KeyPackage and is null when we don't hold it or the decode fails.
 */
export interface InvitePreview {
  /** Group relay URLs from the Welcome's `relays` tag. */
  relays: string[];
  /** Kind-30443 KeyPackage event id this Welcome consumed, if tagged. */
  keyPackageEventId?: string;
  /** MLS cipher suite id from the Welcome struct. */
  cipherSuite?: number;
  /** Number of recipients the Welcome targets. */
  recipientCount?: number;
  /** Group epoch from the previewed GroupInfo. */
  epoch?: bigint;
  /** Decrypted group metadata, or null when unavailable. */
  group: InvitePreviewGroup | null;
}

/** Lifecycle state of the most recent audit-log upload attempt. */
export type AuditUploadState = "uploading" | "success" | "failed";

/** Audit-log upload status surfaced to the UI (see {@link MarmotController}). */
export interface AuditStatus {
  /** True when forensic recording *and* an upload endpoint are configured. */
  enabled: boolean;
  /** Upload endpoint, or null when uploading isn't configured. */
  endpoint: string | null;
  /** State of the latest attempt; null when none has run yet. */
  state: AuditUploadState | null;
  /** Unix seconds of the last state transition; null when none yet. */
  updatedAt: number | null;
  /** Bytes sent by the last successful upload. */
  bytesSent: number | null;
  /** HTTP status of the last successful upload. */
  httpStatus: number | null;
  /** Error message from the last failed upload. */
  error: string | null;
}

/** A file send that is still encrypting and uploading. */
export interface Upload {
  filenames: string[];
  /** Total size of the files, in bytes. */
  bytes: number;
}

/** Visible chats, active selection, timelines and status for `useSyncExternalStore`. */
export interface ChatSnapshot {
  me: { pubkey: string; npub: string };
  relays: string[];
  connectedRelayCount: number;
  /** The account's advertised NIP-65 outbox relays (kind 10002). */
  outboxRelays: string[];
  /** The account's advertised inbox relays for welcomes (kind 10050). */
  inboxRelays: string[];
  /** Discovery state of the account's 10002/10050 relay lists. */
  relayListStatus: RelayListStatus;
  /**
   * Increments each time the controller needs the user to set up relay
   * lists; the UI opens the relay editor when this increases. 0 means it has
   * never been requested.
   */
  relaySetupRequest: number;
  keyPackages: KeyPackageSummary;
  clientId: string;
  groups: MarmotGroup[];
  activeGroupId: string | null;
  /** Messages keyed by group id (hex). */
  messages: Record<string, ChatMessage[]>;
  /** Older-message pagination state keyed by group id (hex). */
  pagination: Record<string, PaginationState>;
  status: StatusLine[];
  /** True while a long-running action (invite/join/create) is in flight. */
  busy: boolean;
  /** File sends still uploading, keyed by group id (hex). */
  uploads: Record<string, Upload[]>;
  /** Audit-log upload status (enabled flag + latest attempt). */
  audit: AuditStatus;
}

type Listener = () => void;

/**
 * Headless driver for the marmot-ts chat lifecycle. It owns every imperative
 * side effect — publishing identity, restoring groups, subscribing to relays,
 * and draining the {@link MarmotGroup.ingest} async generator — and exposes the
 * decrypted timeline as an immutable {@link ChatSnapshot} that React subscribes
 * to via `useSyncExternalStore`.
 *
 * The controller watches group state so the visible chats and active selection
 * change together. React consumes the invite generator separately.
 */
/**
 * Writes `data` to a new file named `name` in `dir`, never replacing one:
 * an existing name gets a " (1)", " (2)", … suffix before its extension.
 */
async function writeNewFile(
  dir: string,
  name: string,
  data: Uint8Array,
): Promise<string> {
  const dot = name.lastIndexOf(".");
  const [stem, extension] =
    dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  for (let n = 0; ; n++) {
    const target = join(dir, n ? `${stem} (${n})${extension}` : name);
    try {
      await writeFile(target, data, { flag: "wx", mode: 0o600 });
      return target;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST" || n >= 99)
        throw err;
    }
  }
}

export class MarmotController {
  readonly #client: MarmotClient;
  readonly #pool: RelayPool;
  readonly #directory: Directory;
  readonly #eventStore: EventStore;
  readonly #profileSearch: ProfileSearch;
  readonly #profileLoader: AddressPointerLoader;
  /** When each pubkey's kind 0 reached the store, in ms since the epoch. */
  readonly #profileSeenAt = new Map<string, number>();
  /** When each pubkey's kind 0 was last asked for from relays, in ms. */
  readonly #profileAskedAt = new Map<string, number>();
  /** Profile refreshes in flight, and the watch that ages profiles. */
  readonly #profileRefresh = new Subscription();
  readonly #signer: Signer;
  readonly #pubkey: string;
  readonly #relays: string[];
  readonly #clientId: string;
  readonly #debug: boolean;
  readonly #auditLogPath?: string;
  readonly #auditUpload?: AuditUploadConfig;
  /** Latest audit-upload attempt; mirrored into the snapshot. */
  #auditState: AuditUploadState | null = null;
  #auditUpdatedAt: number | null = null;
  #auditBytesSent: number | null = null;
  #auditHttpStatus: number | null = null;
  #auditError: string | null = null;
  readonly #statusLog?: (line: StatusLine) => void;
  readonly #dispose?: () => void;

  readonly #groups = new Map<string, MarmotGroup>();
  readonly #groupsWatchController = new AbortController();
  /** Per-group rumor union (id → message), the source of the rendered timeline. */
  readonly #messageIndex = new Map<string, Map<string, ChatMessage>>();
  /** The rendered, oldest-first timeline projected from {@link #messageIndex}. */
  readonly #messages = new Map<string, ChatMessage[]>();
  /** Live store subscriptions, one per attached group. */
  readonly #historySubs = new Map<string, Subscription>();
  /** Per-group reaction union (reaction rumor id → record). */
  readonly #reactionIndex = new Map<string, Map<string, ReactionRecord>>();
  /** Live reaction store subscriptions, one per attached group. */
  readonly #reactionSubs = new Map<string, Subscription>();
  /**
   * Per-group attachment state (`<messageId>:<index>` → record), overlaid onto
   * each message during projection, the way {@link #reactionIndex} holds
   * reactions. The files themselves live in `client.media`'s cache (a folder
   * in the data directory), which deletes them with their message.
   */
  readonly #mediaIndex = new Map<string, Map<string, MediaRecord>>();
  /**
   * File sends in progress, per group. Our own message reaches the timeline
   * before `client.media.send` caches its files, so loading its attachments
   * waits for these instead of downloading what is about to be cached.
   */
  readonly #sendsInFlight = new Map<string, Set<Promise<unknown>>>();
  /** What each send in {@link #sendsInFlight} is uploading, for the UI. */
  readonly #uploads = new Map<string, Upload[]>();
  /** Older-message pagination state, one per group id. */
  readonly #pagination = new Map<string, PaginationState>();

  readonly #listeners = new Set<Listener>();

  #status: StatusLine[] = [];
  #activeId: string | null = null;
  #keyPackages: KeyPackageSummary = {
    current: null,
    publishedAt: null,
    publishedId: null,
    otherDevices: [],
    otherDevicesLoading: false,
  };
  /**
   * Advertised NIP-65 outbox list (kind 10002) — the user's own write relays,
   * where their KeyPackages/profile/relay-lists are published and discovered.
   * Empty (unknown) until {@link #loadRelayLists} resolves it.
   */
  #outboxRelays: string[] = [];
  /** Advertised inbox list for welcomes (kind 10050); resolved like {@link #outboxRelays}. */
  #inboxRelays: string[] = [];
  #busy = false;
  #statusSeq = 0;

  /** True once a discovery pass has settled (successfully or not) at least once. */
  #relayListsAttempted = false;
  /**
   * True once the user has saved relay lists this session (R2/R3) — a stale
   * background discovery pass must not overwrite them afterwards.
   */
  #relayListsAuthoritative = false;
  /** In-flight {@link #loadRelayLists}, so the background load and an on-demand
   * publish share one discovery pass instead of racing two. */
  #relayListsPromise?: Promise<void>;
  /** Counter mirrored onto {@link ChatSnapshot.relaySetupRequest}. */
  #relaySetupRequest = 0;

  #watchAbort = false;
  /** Library-owned inbound transport: gift-wrap invite listener. */
  #inviteConnection?: Unsubscribable;

  /** Cached snapshot; replaced (new reference) on every mutation. */
  #snapshot: ChatSnapshot;

  constructor(options: MarmotControllerOptions) {
    this.#client = options.client;
    this.#pool = options.pool;
    this.#directory = options.directory;
    this.#eventStore = options.eventStore;
    this.#profileSearch = options.profileSearch ?? new ProfileSearch();
    this.#profileLoader = options.profileLoader;
    // A profile ages from the moment it reaches the store, so the ones already
    // there count as new and every later version restarts the clock.
    const now = Date.now();
    for (const event of this.#eventStore.getByFilters({ kinds: [0] })) {
      this.#profileSeenAt.set(event.pubkey, now);
    }
    this.#profileRefresh.add(
      this.#eventStore.insert$
        .pipe(filter((event) => event.kind === 0))
        .subscribe((event) =>
          this.#profileSeenAt.set(event.pubkey, Date.now()),
        ),
    );
    this.#signer = options.signer;
    this.#pubkey = options.pubkey;
    this.#relays = options.relays;
    this.#clientId = options.clientId;
    this.#debug = options.debug;
    this.#auditLogPath = options.auditLogPath;
    this.#auditUpload = options.auditUpload;
    this.#statusLog = options.statusLog;
    this.#dispose = options.dispose;
    // The account starts with *unknown* operating relays — NOT the bootstrap
    // defaults — and adopts its published NIP-65 outbox + kind-10050 inbox once
    // #loadRelayLists resolves them, so we never publish the user's events to a
    // default relay they never configured.
    this.#snapshot = this.#buildSnapshot();
  }

  // --- React store interface -------------------------------------------------

  subscribe = (listener: Listener): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  getSnapshot = (): ChatSnapshot => this.#snapshot;

  get client(): MarmotClient {
    return this.#client;
  }

  /** Shared reactive event cache, consumed by the React `useProfile` hook. */
  get eventStore(): EventStore {
    return this.#eventStore;
  }

  /** The Open Ranking service the profile picker finds people with. */
  get profileSearch(): ProfileSearch {
    return this.#profileSearch;
  }

  /** True when an audit log is being recorded *and* an upload target is set. */
  get canUploadAudit(): boolean {
    return Boolean(this.#auditLogPath && this.#auditUpload);
  }

  /**
   * Upload this device's audit JSONL to the configured Goggles tracker. A no-op
   * (returns null) when auditing or an upload endpoint isn't configured. The
   * {@link NodeJsonlAuditRecorder} appends synchronously, so the on-disk file is
   * always current — no flush/close is needed before reading it here, which is
   * why this is safe to call repeatedly while the app runs and again on quit.
   * Best-effort: any failure is logged and swallowed.
   */
  async uploadAuditLog(): Promise<AuditLogUploadResult | null> {
    if (!this.#auditLogPath || !this.#auditUpload) return null;
    this.#setAuditState("uploading");
    try {
      this.log(`uploading audit log to ${this.#auditUpload.endpoint}…`);
      const result = await uploadAuditLogFile(
        this.#auditLogPath,
        this.#auditUpload.endpoint,
        {
          bearerToken: this.#auditUpload.bearerToken,
          source: this.#auditUpload.source,
        },
      );
      this.log(
        `uploaded audit log — ${result.bytesSent} bytes, HTTP ${result.status}`,
      );
      this.#setAuditState("success", {
        bytesSent: result.bytesSent,
        httpStatus: result.status,
      });
      return result;
    } catch (err) {
      this.logError(err);
      this.#setAuditState("failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  /** Record an audit-upload transition and re-publish the snapshot. */
  #setAuditState(
    state: AuditUploadState,
    extra: { bytesSent?: number; httpStatus?: number; error?: string } = {},
  ): void {
    this.#auditState = state;
    this.#auditUpdatedAt = Math.floor(Date.now() / 1000);
    this.#auditError = state === "failed" ? (extra.error ?? null) : null;
    if (extra.bytesSent !== undefined) this.#auditBytesSent = extra.bytesSent;
    if (extra.httpStatus !== undefined)
      this.#auditHttpStatus = extra.httpStatus;
    this.#publish();
  }

  // --- lifecycle -------------------------------------------------------------

  async start(): Promise<void> {
    await this.#ensureKeyPackage();
    if (this.#watchAbort) return;
    await this.#restoreGroups();
    if (this.#watchAbort) return;
    // The library owns inbound transport now: connectAll subscribes every group
    // to its kind-445 events (backfill + live, draining ingest), and invites
    // listen() subscribes for gift-wraps on our inbox relays. #watchGroups stays
    // for app-side bookkeeping (group snapshots and history projection).
    this.#client.groups.on("unreadable", () =>
      this.log("(dropped an unreadable group event)", "warn"),
    );
    this.#client.groups.connectAll({ fallbackRelays: this.#relays });
    this.#relistenInvites();
    void this.#watchGroups();
    this.log("connected");
    if (this.#debug) this.log(`bootstrap relays: ${this.#relays.join(", ")}`);
    if (this.#auditLogPath) this.log(`audit log: ${this.#auditLogPath}`);
    // Discover the account's advertised relays in the background so the invite
    // subscription and future publishes follow the user's own relays, never the
    // bootstrap defaults. (#ensureKeyPackage already awaited this above if it
    // needed to publish a KeyPackage.)
    void this.#ensureRelayListsLoaded().catch((err) => {
      if (!this.#watchAbort) this.logError(err);
    });
  }

  stop(): void {
    if (this.#watchAbort) return;
    this.#watchAbort = true;
    this.#groupsWatchController.abort();
    this.#inviteConnection?.unsubscribe();
    this.#client.groups.disconnectAll();
    for (const sub of this.#historySubs.values()) sub.unsubscribe();
    this.#historySubs.clear();
    for (const sub of this.#reactionSubs.values()) sub.unsubscribe();
    this.#reactionSubs.clear();
    this.#profileRefresh.unsubscribe();
    // Tear down the EventStore before the pool: dispose() drops the attached
    // event loader (its batching timers + in-flight warm relay requests) and
    // the model keep-warm timers, then pool.close() shuts the relay sockets and
    // their keepAlive/liveness timers. Together these let the process exit on
    // its own — no residual-timer unref workaround needed.
    this.#eventStore.dispose();
    this.#pool.close();
    this.#dispose?.();
  }

  // --- actions ---------------------------------------------------------------

  setActive(idStr: string): void {
    if (!this.#groups.has(idStr)) return;
    this.#activeId = idStr;
    this.#publish();
  }

  /**
   * Creates a chat on `relays`, storing its files on the Blossom `servers`
   * the user chose (there is no default server).
   */
  async createGroup(
    name: string,
    relays: string[],
    servers: string[],
  ): Promise<void> {
    await this.#withBusy(async () => {
      const groupRelays = normalizeRelays(relays);
      if (!groupRelays.length)
        throw new Error(
          "a chat needs at least one relay — enter relays manually, or set up your mailboxes with /mailboxes",
        );
      const group = await this.#client.groups.create(name, {
        relays: groupRelays,
        ...(servers.length > 0
          ? { encryptedMedia: encryptedMediaBlossomDefault(servers) }
          : {}),
      });
      this.#attachGroup(group);
      this.#activeId = group.idStr;
      this.log(`created "${name}"`);
    });
  }

  /**
   * Resolves an invitee's published KeyPackages and annotates each with whether
   * it can be added to the active group. The invite UI lists the result (newest
   * first) so an admin can choose which device(s) to invite; nothing is sent
   * here. Returns `null` (and logs) on any failure so the caller can simply skip
   * opening the selection modal. `onProgress` receives a short description of
   * each lookup step so the invite modal can show what it is waiting on.
   */
  async loadInviteCandidates(
    input: string,
    onProgress?: (step: string) => void,
  ): Promise<InviteCandidates | null> {
    if (this.#watchAbort) return null;
    this.#busy = true;
    this.#publish();
    try {
      const group = this.#requireActive();
      // An nprofile's relays are hints for where its KeyPackages (and, without
      // a kind 10050 list, its Welcome inbox) live: some accounts publish no
      // NIP-65 list at all, so its KeyPackages are only on those relays.
      const pointer = normalizeToProfilePointer(
        input.trim().replace(/^nostr:/i, ""),
      );
      let pubkeyHex = pointer?.pubkey ?? null;
      let hintRelays = normalizeRelays(pointer?.relays ?? []);
      if (!pubkeyHex) {
        if (!input.includes("@")) {
          throw new Error(
            `invalid pubkey, npub, nprofile, or NIP-05 identifier: ${input}`,
          );
        }
        onProgress?.(`resolving ${input}…`);
        const identity = await this.#directory.resolveNip05(input);
        pubkeyHex = identity.pubkey;
        hintRelays = normalizeRelays(identity.relays);
        this.log(`resolved ${input} to ${npubShort(pubkeyHex)}`);
      }
      if (hintRelays.length) {
        this.log(`relay hints: ${hintRelays.join(", ")}`);
        this.#pool.addRelayHints(pubkeyHex, hintRelays);
      }

      // Discover the invitee's NIP-65 (kind 10002) outbox relays — where they
      // publish their KeyPackages. Hints include LOOKUP_RELAYS alongside the
      // nprofile/NIP-05 relay hints and session relays (mirroring #loadRelayLists): the applesauce
      // address loader queries pointer hints before its extras→lookup
      // fallback chain, so hinting the well-known indexers lets an invitee
      // whose relay list lives only there resolve inside Directory's 10s
      // window instead of timing out and falling back to the hint/session
      // relays.
      this.log(`discovering KeyPackages for ${npubShort(pubkeyHex)}…`);
      onProgress?.(`finding outbox/inbox relays for ${npubShort(pubkeyHex)}…`);
      // The 10050 inbox lookup runs alongside the outbox one so the Welcome
      // delivery that follows a successful invite finds it already cached.
      const lookupHints = relaySet(hintRelays, this.#relays, LOOKUP_RELAYS);
      const [discovered] = await Promise.all([
        this.#directory.outboxes(pubkeyHex, lookupHints),
        this.#directory
          .welcomeInboxes(pubkeyHex, lookupHints)
          .catch(() => [] as string[]),
      ]);
      this.log(
        discovered.length
          ? `NIP-65 outbox: ${discovered.join(", ")}`
          : `no NIP-65 outbox relays found; using relay hints and session relays`,
      );
      const searchRelays = relaySet(hintRelays, discovered, this.#relays);
      this.log(`fetching KeyPackages from ${searchRelays.join(", ")}`);
      onProgress?.(
        `fetching KeyPackages from ${searchRelays.length} relay(s)…`,
      );
      // KeyPackages are public: decline authentication for this lookup.
      // Other operations on the same connection can authenticate independently;
      // an auth refusal here fails only this relay's request.
      const events = await this.#pool.request(
        searchRelays,
        [
          { kinds: [ADDRESSABLE_KEY_PACKAGE_KIND], authors: [pubkeyHex] },
          {
            kinds: [5],
            authors: [pubkeyHex],
            "#k": [String(ADDRESSABLE_KEY_PACKAGE_KIND)],
          },
        ],
        { waitForAuth: false },
      );
      // One candidate per device: each slot's current KeyPackage, minus
      // deleted slots. Older copies (e.g. a consumed KeyPackage next to its
      // replacement) would add the same device twice.
      const kps = selectCurrentKeyPackages(events);
      if (!kps.length) {
        throw new Error(`no KeyPackage found for ${npubShort(pubkeyHex)}`);
      }

      const candidates = kps.map((event) =>
        this.#describeCandidate(group, event),
      );
      const invitable = candidates.filter((c) => c.invitable).length;
      this.log(
        `found ${candidates.length} KeyPackage(s) for ${npubShort(pubkeyHex)} — ${invitable} invitable to "${groupName(group)}"`,
      );
      return {
        pubkey: pubkeyHex,
        npub: npubEncode(pubkeyHex),
        groupId: group.idStr,
        groupName: groupName(group),
        candidates,
      };
    } catch (err) {
      this.logError(err);
      return null;
    } finally {
      this.#busy = false;
      this.#publish();
    }
  }

  /**
   * Adds the selected KeyPackages to the group in a single commit and delivers a
   * Welcome to each. Multiple KeyPackages (e.g. several of the invitee's devices)
   * become individual Add proposals in one epoch advance.
   */
  async inviteKeyPackages(
    groupId: string,
    events: NostrEvent[],
  ): Promise<void> {
    await this.#withBusy(async () => {
      const group = this.#groups.get(groupId);
      if (!group) throw new Error("group is not loaded");
      if (!events.length) throw new Error("no key packages selected");

      const recipients: WelcomeRecipient[] = events.map((event) => ({
        pubkey: event.pubkey,
        keyPackageEventId: event.id,
        keyPackageEvent: event,
      }));
      await this.#client.groups.commit(group.id, {
        extraProposals: events.map((event) =>
          Proposals.proposeInviteUser(event),
        ),
        welcomeRecipients: recipients,
      });
      this.log(
        `invited ${events.length} key package(s) to "${groupName(group)}" — welcome(s) delivered`,
      );
    });
  }

  /**
   * Evaluates one KeyPackage event against the group's add requirements, using
   * the library's {@link MarmotGroup.evaluateKeyPackage} eligibility engine and
   * layering on the display-only fields (device slot, ref, hex cipher suite).
   */
  #describeCandidate(group: MarmotGroup, event: NostrEvent): InviteCandidate {
    const eligibility = group.evaluateKeyPackage(event);
    return {
      id: event.id,
      event,
      createdAt: event.created_at,
      deviceId: getKeyPackageIdentifier(event) ?? null,
      client: getKeyPackageClient(event)?.name || null,
      refHex: getKeyPackageReference(event) ?? null,
      cipherSuite:
        eligibility.cipherSuite < 0
          ? "?"
          : codePointHex(eligibility.cipherSuite),
      invitable: eligibility.eligible,
      alreadyMember: eligibility.alreadyMember,
      reasons: eligibility.reasons,
    };
  }

  async joinInvite(inviteId: string): Promise<void> {
    await this.#withBusy(async () => {
      const unread = await this.#client.invites.getUnread();
      const rumor = unread.find((entry) => entry.id === inviteId);
      if (!rumor) throw new Error("invite not found (already accepted?)");
      const { group } = await this.#client.joinGroupFromWelcome({
        welcomeRumor: rumor,
      });
      await this.#client.invites.markAsRead(rumor.id);
      this.#attachGroup(group);
      this.#activeId = group.idStr;
      this.log(`joined "${groupName(group)}"`);
    });
  }

  /**
   * Decode everything we can show about an invite *before* committing to join.
   * The rumor-level fields (relays, KeyPackage event id, cipher suite, recipient
   * count) decode synchronously; the `group` block requires decrypting the
   * Welcome with our matching KeyPackage via {@link MarmotClient.readInviteGroupInfo}
   * and is null when we don't hold it. Never throws — a malformed Welcome or a
   * failed preview just yields the fields it could read.
   */
  async previewInvite(invite: UnreadInvite): Promise<InvitePreview> {
    return this.#client.previewWelcome(invite);
  }

  /**
   * Dismiss an invite without joining: drop it from the unread list so it stops
   * showing in the panel. Reuses the library's `markAsRead` primitive — the same
   * call {@link joinInvite} makes after a successful join — minus the join. The
   * dedupe index is preserved, so a dismissed invite won't be re-ingested.
   */
  async dismissInvite(inviteId: string): Promise<void> {
    try {
      await this.#client.invites.markAsRead(inviteId);
      this.log("invite dismissed");
    } catch (err) {
      this.logError(err);
    }
  }

  /**
   * Like the library's `invites.watchUnread()`, but annotates each invite with
   * whether its target KeyPackage we still hold — accepting one we don't would
   * fail with "No matching KeyPackage found" (see {@link joinInvite}). The UI
   * defaults to showing only `joinable` entries, but can reveal the rest so the
   * user can confirm an invite arrived even after its KeyPackage rotated away.
   */
  async *watchInvites(): AsyncGenerator<InviteEntry[]> {
    yield* this.#client.watchInvites();
  }

  async leave(): Promise<void> {
    await this.#withBusy(async () => {
      const group = this.#requireActive();
      if (this.#debug)
        this.log(
          "⚠ leave sends a plain MLS Remove; spec peers expect SelfRemove (gap B6) — divergent",
          "warn",
        );
      await this.#client.groups.leave(group.id);
      this.#detachGroup(group.idStr);
      if (this.#activeId === group.idStr) {
        this.#activeId = [...this.#groups.keys()][0] ?? null;
      }
      this.log("left group");
    });
  }

  async disband(groupId: string): Promise<void> {
    await this.#withBusy(async () => {
      const group = this.#groups.get(groupId);
      if (!group) throw new Error("group is not loaded");
      const name = groupName(group);
      let result = await group.disband();
      if (result.kind === "rejected" && result.reason === "notEnabled") {
        // Older groups need a separate lifecycle enablement commit first.
        const enabled = await group.enableDisbanding();
        if ("error" in enabled) throw new Error(enabled.error);
        result = await group.disband();
      }
      if (result.kind === "publishFailed")
        throw new Error(
          `Disband request saved; publish failed: ${result.error}`,
        );
      if (result.kind === "rejected") throw new Error(result.error);
      if (result.kind === "failed") throw new Error(result.reason);
      this.log(`Disband request for "${name}": ${result.kind}`);
    });
  }

  async updateGroupInfo(
    groupId: string,
    fields: {
      name: string;
      description: string;
      /**
       * Replacement Blossom blob endpoints for the group's
       * `marmot.group.encrypted-media.v1` policy. Empty leaves the existing
       * policy untouched (the component may be required and can't be dropped).
       */
      blossomServers?: string[];
      /**
       * Replacement relays that carry the chat's messages. Omit to leave them
       * unchanged; members follow the change once they process the commit.
       */
      relays?: string[];
    },
  ): Promise<void> {
    await this.#withBusy(async () => {
      const group = this.#groups.get(groupId);
      if (!group) throw new Error("group is not loaded");
      if (!groupIsAdmin(group, this.#pubkey)) {
        throw new Error("only group admins can update group info");
      }

      const metadata: Proposals.UpdateGroupMetadata = {
        name: fields.name,
        description: fields.description,
      };
      if (fields.blossomServers && fields.blossomServers.length > 0) {
        // Re-encode the whole media policy with the new endpoints; the codec
        // validates + normalizes each URL (https, safe host) and throws on a
        // bad entry, which #withBusy surfaces to the status log.
        metadata.encryptedMedia = encryptedMediaBlossomDefault(
          fields.blossomServers,
        );
      }
      let relaysChanged = false;
      if (fields.relays !== undefined) {
        const relays = normalizeRelays(fields.relays);
        if (relays.length === 0) {
          throw new Error(
            fields.relays.length
              ? "those relay addresses don't look valid (try wss://relay.example.com)"
              : "a chat needs at least one relay",
          );
        }
        const current = normalizeRelays(group.relays ?? []);
        relaysChanged =
          relays.length !== current.length ||
          relays.some((relay) => !current.includes(relay));
        if (relaysChanged) metadata.relays = relays;
      }

      // proposeUpdateMetadata emits one proposal per changed component (group
      // profile, and encrypted-media when servers changed) — commit them all.
      const proposals = await Proposals.proposeUpdateMetadata(metadata)(
        group.session.proposalContext(),
      );
      if (!proposals.length) return;
      await this.#client.groups.commit(group.id, {
        extraProposals: proposals,
      });
      this.log(`updated group info for "${fields.name}"`);
      if (relaysChanged) {
        this.log(`chat now uses ${metadata.relays!.join(", ")}`);
      }
    });
  }

  /**
   * Promotes or demotes a member in the group's admin set. The next set is
   * computed from the current view so callers only express intent (`makeAdmin`),
   * and the change rides the same `app_data_update` commit path as
   * {@link updateGroupInfo}. Admins only; refuses to demote the last admin.
   */
  async setMemberAdmin(
    groupId: string,
    pubkey: string,
    makeAdmin: boolean,
  ): Promise<void> {
    await this.#withBusy(async () => {
      const group = this.#groups.get(groupId);
      if (!group) throw new Error("group is not loaded");
      if (!groupIsAdmin(group, this.#pubkey)) {
        throw new Error("only group admins can change admins");
      }
      const current = group.groupData?.adminPubkeys ?? [];
      if (makeAdmin === current.includes(pubkey)) return; // already in/out
      const next = makeAdmin
        ? [...current, pubkey]
        : current.filter((key) => key !== pubkey);
      if (next.length === 0) {
        throw new Error("cannot demote the last admin");
      }

      const [proposal] = await Proposals.proposeUpdateMetadata({
        adminPubkeys: next,
      })(group.session.proposalContext());
      if (!proposal) return;
      try {
        await this.#client.groups.commit(group.id, {
          extraProposals: [proposal],
        });
      } catch (error) {
        if (!(error instanceof PublicationUncertainError)) throw error;
        this.log(
          "commit acknowledgement lost; retrying the original signed commit",
        );
        await group.retryPendingPublication();
      }
      if (group.lifecycle === "PendingPublish")
        await group.retryPendingPublication();
      if (
        makeAdmin !== (group.groupData?.adminPubkeys.includes(pubkey) ?? false)
      ) {
        throw new Error(
          "Admin commit has not been applied locally; retry pending publication before changing roles again",
        );
      }
      this.log(
        `${makeAdmin ? "promoted" : "demoted"} ${npubShort(pubkey)} ${makeAdmin ? "to" : "from"} admin`,
      );
    });
  }

  /**
   * Removes a member — every device/leaf they hold — from the group in a single
   * commit. If they were an admin, the admin set is updated in the same commit so
   * the policy component never names a non-member. Admins only; use
   * {@link leave} to remove yourself.
   */
  async removeMember(groupId: string, pubkey: string): Promise<void> {
    await this.#withBusy(async () => {
      const group = this.#groups.get(groupId);
      if (!group) throw new Error("group is not loaded");
      if (!groupIsAdmin(group, this.#pubkey)) {
        throw new Error("only group admins can remove members");
      }
      if (pubkey === this.#pubkey) {
        throw new Error("use leave to remove yourself");
      }

      const context = group.session.proposalContext();
      const extraProposals: Proposal[] =
        await Proposals.proposeRemoveUser(pubkey)(context);
      if (!extraProposals.length) return;

      const current = group.groupData?.adminPubkeys ?? [];
      if (current.includes(pubkey)) {
        const [metadata] = await Proposals.proposeUpdateMetadata({
          adminPubkeys: current.filter((key) => key !== pubkey),
        })(context);
        if (metadata) extraProposals.push(metadata);
      }

      await this.#client.groups.commit(group.id, { extraProposals });
      this.log(`removed ${npubShort(pubkey)} from "${groupName(group)}"`);
    });
  }

  /**
   * Send a chat message to the active group. When `replyTo` is provided, the
   * outgoing kind 9 rumor carries a NIP-C7 `q` tag quoting that message:
   * `["q", <id>, <relay-url>, <pubkey>]`. The relay-url is empty because the
   * rumor travels over MLS rather than a relay.
   */
  async sendText(text: string, replyTo?: ChatMessage): Promise<void> {
    const group = this.#requireActive();
    const pubkey = await group.signer.getPublicKey();
    const tags = replyTo
      ? [["q", replyTo.id, "", replyTo.authorPubkey]]
      : undefined;
    const rumor = createChatRumor({ pubkey, content: text, tags });
    const intent = createApplicationMessageIntent(rumor);
    // `send` saves the rumor to group.store, which the per-group
    // timeline subscription projects into the timeline — including this
    // self-sent message — so no manual local echo is needed here.
    await this.#client.groups.send(group.id, intent);
  }

  /**
   * Sends files to a group in one message, with an optional caption.
   * `client.media.send` encrypts each file with a key from the group's MLS
   * state, uploads it to the group's Blossom servers and sends a kind-9
   * message carrying the files as `imeta` tags. It also caches the files, so
   * our own message renders without a download. `type` overrides the media
   * type guessed from each file name.
   */
  async sendFiles(
    groupId: string,
    paths: string[],
    options: { caption?: string; type?: string; replyTo?: ChatMessage } = {},
  ): Promise<void> {
    const group = this.#groups.get(groupId);
    if (!group) throw new Error("this chat is not loaded");
    if (paths.length === 0) throw new Error("name at least one file to send");
    if (groupMediaServers(group).length === 0) {
      throw new Error(
        groupIsAdmin(group, this.#pubkey)
          ? "this chat has no file servers yet — type /attach to add one"
          : "this chat has no file servers yet — ask an admin to add one",
      );
    }
    const files = await Promise.all(
      paths.map(async (path) => {
        const filename = basename(path);
        try {
          const data = new Uint8Array(await readFile(path));
          return {
            data,
            filename,
            type: options.type?.trim() || guessMediaType(filename),
          };
        } catch (err) {
          throw new Error(`couldn't read ${path}: ${readFailure(err)}`);
        }
      }),
    );
    const filenames = files.map((file) => file.filename);
    const { replyTo } = options;
    const tags: string[][] = replyTo
      ? [["q", replyTo.id, "", replyTo.authorPubkey]]
      : [];
    const send = () =>
      this.#client.media.send(group.id, files, {
        caption: options.caption?.trim() || undefined,
        tags,
      });
    const sending = send().catch((err) => {
      // The group moved to a new epoch during the upload: encrypt again.
      if (err instanceof StaleMediaPreparationError) return send();
      throw err;
    });

    const upload: Upload = {
      filenames,
      bytes: files.reduce((sum, file) => sum + file.data.length, 0),
    };
    const gid = group.idStr;
    let inFlight = this.#sendsInFlight.get(gid);
    if (!inFlight) this.#sendsInFlight.set(gid, (inFlight = new Set()));
    inFlight.add(sending);
    this.#uploads.set(gid, [...(this.#uploads.get(gid) ?? []), upload]);
    this.#publish();
    try {
      await sending;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`couldn't send ${filenames.join(", ")}: ${reason}`, {
        cause: err,
      });
    } finally {
      inFlight.delete(sending);
      const left = (this.#uploads.get(gid) ?? []).filter((u) => u !== upload);
      if (left.length) this.#uploads.set(gid, left);
      else this.#uploads.delete(gid);
      this.#publish();
    }
    this.log(`sent ${filenames.join(", ")}`);
  }

  /**
   * Sets the Blossom servers a group's files are uploaded to (turning
   * encrypted media on if the group had none). Admins only.
   */
  async setMediaServers(groupId: string, servers: string[]): Promise<void> {
    const group = this.#groups.get(groupId);
    if (!group) throw new Error("this chat is not loaded");
    if (!groupIsAdmin(group, this.#pubkey))
      throw new Error("only admins can choose this chat's file servers");
    // Validates each URL (https, safe host) and throws on a bad one.
    const proposals = await Proposals.proposeSetMediaEndpoints(servers)(
      group.session.proposalContext(),
    );
    await this.#client.groups.commit(group.id, { extraProposals: proposals });
    this.log(`file servers for "${groupName(group)}" set`);
  }

  /**
   * Writes a message's attachments to `destDir` (default: the process working
   * directory), downloading any that are not cached yet. File names come from
   * the sender, so they are cleaned with `safeMediaFilename`, and an existing
   * file is never overwritten. Returns the paths written.
   */
  async saveMessageAttachments(
    message: ChatMessage,
    destDir?: string,
  ): Promise<string[]> {
    const attachments = message.attachments ?? [];
    if (attachments.length === 0)
      throw new Error("this message has no attachment to save");
    const group = this.#groups.get(message.groupId);
    const dir = destDir ?? process.cwd();
    const written: string[] = [];
    let failure: unknown;
    for (const attachment of attachments) {
      const record = this.#mediaIndex.get(message.groupId)?.get(attachment.id);
      try {
        if (record) record.status = "fetching";
        if (group) this.#projectTimeline(group);
        const file = await this.#client.media.download(
          message.groupId,
          message.id,
          attachment.index,
        );
        if (record) Object.assign(record, { status: "ready", size: file.size });
        try {
          const target = await writeNewFile(
            dir,
            safeMediaFilename(file.attachment),
            file.data,
          );
          this.log(`saved ${attachment.filename} → ${target}`);
          written.push(target);
        } finally {
          // Images keep their own copy in the record for the preview.
          if (record?.data !== file.data) file.data.fill(0);
        }
      } catch (err) {
        if (record?.status === "fetching")
          Object.assign(record, {
            status: "error",
            error: err instanceof Error ? err.message : String(err),
          });
        // Report every failure but the last, which the caller logs.
        if (failure !== undefined) this.logError(failure);
        failure = err;
      }
    }
    if (group) this.#projectTimeline(group);
    if (written.length === 0) throw failure;
    if (failure !== undefined) this.logError(failure);
    return written;
  }

  /**
   * React to a chat message with an emoji. Sends a NIP-25 kind 7 rumor that
   * targets the message with an `e` tag (`["e", <id>, "", <author>]`), names the
   * author with a `p` tag, records the reacted-to kind with a `k` tag, and
   * carries the emoji as its `content`. Like {@link sendText}, the rumor is saved
   * to `group.store`, where the reaction subscription projects it back onto the
   * message — so the reactor sees their own reaction with no manual echo.
   */
  async sendReaction(target: ChatMessage, emoji: string): Promise<void> {
    const group = this.#requireActive();
    const pubkey = await group.signer.getPublicKey();
    const rumor: Rumor = {
      id: "",
      kind: REACTION_KIND,
      pubkey,
      created_at: Math.floor(Date.now() / 1000),
      content: emoji,
      tags: [
        ["e", target.id, "", target.authorPubkey],
        ["p", target.authorPubkey],
        ["k", String(CHAT_MESSAGE_KIND)],
      ],
    };
    rumor.id = getEventHash(rumor);
    const intent = createApplicationMessageIntent(rumor);
    await this.#client.groups.send(group.id, intent);
  }

  /**
   * Load the next older page of messages for a group from local history (the
   * live subscription starts with the newest {@link HISTORY_WINDOW}). Older pages
   * are merged into the timeline via {@link #upsertMessages}. Guards against
   * concurrent loads and stops once the oldest stored message is reached.
   */
  async loadOlder(groupId: string): Promise<void> {
    const group = this.#groups.get(groupId);
    if (!group) return;
    const store = group.store;
    const state = this.#paginationState(groupId);
    if (state.loadingOlder || state.exhausted) return;

    const oldest = this.#messages.get(groupId)?.[0]?.createdAt;
    state.loadingOlder = true;
    this.#publish();
    try {
      // Include the whole boundary second so timestamp ties are never skipped.
      const boundary =
        oldest === undefined
          ? []
          : await store.getTimeline({
              kinds: [CHAT_MESSAGE_KIND],
              since: oldest,
              until: oldest,
            });
      const page = await store.getTimeline({
        kinds: [CHAT_MESSAGE_KIND],
        until: oldest !== undefined ? oldest - 1 : undefined,
        limit: HISTORY_WINDOW,
      });
      const known = this.#messageIndex.get(groupId)?.size ?? 0;
      this.#upsertMessages(group, [...boundary, ...page]);
      const grew = (this.#messageIndex.get(groupId)?.size ?? 0) > known;
      // Reached the top when the page was short or contributed nothing new.
      if (page.length < HISTORY_WINDOW || !grew) state.exhausted = true;
    } catch (err) {
      this.logError(err);
    } finally {
      state.loadingOlder = false;
      this.#publish();
    }
  }

  #paginationState(id: string): PaginationState {
    let state = this.#pagination.get(id);
    if (!state) {
      state = { loadingOlder: false, exhausted: false };
      this.#pagination.set(id, state);
    }
    return state;
  }

  /**
   * Replaces this client's KeyPackage with a fresh one in the same `clientId`
   * slot (relays supersede the old event), or publishes the first one when
   * this client has none yet. Other devices' KeyPackages are never touched.
   */
  async rotateKeyPackage(): Promise<void> {
    await this.#withBusy(async () => {
      const relays = await this.#requireKeyPackageRelays();
      if (!relays) return;
      const current = this.#currentKeyPackage(
        await this.#client.keyPackages.list(),
      );
      const next = current
        ? await this.#client.keyPackages.rotate(current.keyPackageRef, {
            relays,
            d: this.#clientId,
          })
        : await this.#client.keyPackages.create({
            relays,
            identifier: this.#clientId,
          });
      await this.#dropStaleKeyPackages(next.keyPackageRef);
      await this.#refreshKeyPackageSummary();
      this.log(
        current
          ? `rotated KeyPackage ${hexShort(current.keyPackageRef)} → ${hexShort(next.keyPackageRef)}`
          : `published KeyPackage ${hexShort(next.keyPackageRef)} to ${relays.join(", ")}`,
      );
    });
  }

  /**
   * Fetches the KeyPackages this account's other devices (any slot other than
   * this client's) have published to its outbox relays, keeping the newest
   * event per slot. Failures are logged and leave the previous list in place.
   */
  async refreshOtherDeviceKeyPackages(): Promise<void> {
    if (this.#watchAbort || this.#keyPackages.otherDevicesLoading) return;
    this.#keyPackages = { ...this.#keyPackages, otherDevicesLoading: true };
    this.#publish();
    try {
      await this.#ensureRelayListsLoaded();
      const relays = relaySet(this.#outboxRelays, this.#relays);
      // KeyPackages are public: decline authentication for this lookup.
      const events = await this.#pool.request(
        relays,
        { kinds: [ADDRESSABLE_KEY_PACKAGE_KIND], authors: [this.#pubkey] },
        { waitForAuth: false },
      );
      const newest = new Map<string, NostrEvent>();
      for (const event of events) {
        const slot = getKeyPackageIdentifier(event);
        if (!slot || slot === this.#clientId) continue;
        const seen = newest.get(slot);
        if (!seen || event.created_at > seen.created_at)
          newest.set(slot, event);
      }
      const otherDevices = [...newest.entries()]
        .map(([slot, event]) => ({
          slot,
          eventId: event.id,
          createdAt: event.created_at,
          refHex: getKeyPackageReference(event) ?? null,
        }))
        .sort((a, b) => b.createdAt - a.createdAt);
      this.#keyPackages = { ...this.#keyPackages, otherDevices };
    } catch (err) {
      this.logError(err);
    } finally {
      this.#keyPackages = { ...this.#keyPackages, otherDevicesLoading: false };
      this.#publish();
    }
  }

  /**
   * Republish the account's advertised relay lists. `outbox` becomes the NIP-65
   * (kind 10002) list used for KeyPackage discovery; `inbox` becomes the kind
   * 10050 list used for welcome delivery. Each list is normalised and
   * de-duplicated (`relaySet`); invalid URLs are dropped by the event builders.
   */
  async saveRelayLists(outbox: string[], inbox: string[]): Promise<void> {
    await this.#withBusy(async () => {
      const nextOutbox = normalizeRelays(outbox);
      const nextInbox = normalizeRelays(inbox);
      if (!nextOutbox.length) {
        throw new Error("add at least one mailbox relay");
      }
      if (!nextInbox.length) {
        throw new Error("add at least one relay for invites");
      }
      // Announce both lists to the union of the new and previously-known outbox
      // relays so old and new readers pick up the change — but never the
      // bootstrap defaults. (nextOutbox is non-empty, validated above, so this is
      // always non-empty and won't trip the pool's empty-list fallback.)
      const announce = relaySet(nextOutbox, this.#outboxRelays);
      await this.#publishOutboxList(nextOutbox, announce);
      await this.#publishInboxList(nextInbox, announce);
      this.#outboxRelays = nextOutbox;
      // These lists are now authoritative — a returning account that had not yet
      // discovered its relays must not overwrite them with a later background load.
      this.#relayListsAuthoritative = true;
      const inboxChanged =
        relaySet(nextInbox).join(",") !== relaySet(this.#inboxRelays).join(",");
      this.#inboxRelays = nextInbox;
      // Follow the new kind-10050 inbox list with the invite subscription so
      // future Welcomes land where we're actually listening.
      if (inboxChanged) this.#relistenInvites();
      this.log(
        `saved your mailboxes — ${nextOutbox.join(", ")} · invites: ${nextInbox.join(", ")}`,
      );
      // Both lists are now known — publish a fresh KeyPackage to the newly
      // saved outbox if we don't already have an unused one (R3). Idempotent;
      // does not use #withBusy, so this is safe to call from inside one.
      await this.#ensureKeyPackage();
    });
  }

  /**
   * Publish the user's kind 0 profile (NIP-01 metadata). The supplied fields
   * are merged over the loaded profile so values this UI doesn't expose (banner,
   * lud16, …) are preserved; empty fields are removed.
   */
  async saveProfile(fields: ProfileContent): Promise<void> {
    await this.#withBusy(async () => {
      // Publish to the user's own write relays, never the bootstrap defaults.
      const relays = await this.#requirePublishRelays();
      // Merge over the latest kind 0 already in the shared store so values this
      // UI doesn't expose (banner, lud16, …) survive a save.
      const existing = this.#eventStore.getReplaceable(0, this.#pubkey);
      const merged: ProfileContent = {
        ...(existing ? getProfileContent(existing) : {}),
      };
      for (const [key, value] of Object.entries(fields)) {
        const text = typeof value === "string" ? value.trim() : value;
        if (text === "" || text == null) delete (merged as any)[key];
        else (merged as any)[key] = text;
      }
      const event = await this.#signer.signEvent({
        kind: 0,
        content: JSON.stringify(merged),
        tags: [],
        created_at: Math.floor(Date.now() / 1000),
      });
      await this.#pool.publish(relays, event);
      // Feed the new event into the store so `useProfile` updates immediately.
      this.#eventStore.add(event);
      this.log(`published profile (${merged.name || "no name"})`);
    });
  }

  /**
   * Asks the relays again for the kind 0 of the `pubkeys` the store holds a
   * profile for that is an hour old, or was last asked for an hour ago. What
   * comes back goes through the store, which keeps the newer version, so a
   * relay handing back an old profile can't roll a name back. Members without
   * a profile are left alone: the picker loads those itself. A failed request
   * changes nothing and isn't retried until the hour is up.
   */
  refreshProfiles(pubkeys: readonly string[]): void {
    if (this.#watchAbort) return;
    const now = Date.now();
    for (const pubkey of new Set(pubkeys)) {
      // Only a profile the store has can be stale; one it lacks gets loaded.
      if (!this.#eventStore.getReplaceable(0, pubkey)) continue;
      const fresh = Math.max(
        this.#profileSeenAt.get(pubkey) ?? 0,
        this.#profileAskedAt.get(pubkey) ?? 0,
      );
      if (now - fresh < PROFILE_TTL_MS) continue;
      this.#profileAskedAt.set(pubkey, now);
      // `cache: false` asks the relays even once a local cache is configured.
      this.#profileRefresh.add(
        this.#profileLoader({ kind: 0, pubkey, cache: false })
          .pipe(catchError(() => EMPTY))
          .subscribe(),
      );
    }
  }

  /**
   * Re-attempt relay-list discovery in the background (R2) — fired by the
   * new-group prompt when the outbox is still empty, so its choices can
   * update once discovery resolves. Unlike the action methods above, this
   * does not use {@link #withBusy}: it's a best-effort background retry, not
   * a user-initiated action the UI should block on.
   */
  async refreshRelayLists(): Promise<void> {
    try {
      await this.#ensureRelayListsLoaded();
    } catch (err) {
      if (!this.#watchAbort) this.logError(err);
    }
  }

  /** Public logging hook so the UI can surface command errors uniformly. */
  log(text: string, level: StatusLine["level"] = "info"): void {
    const line = { id: this.#statusSeq++, level, text, at: Date.now() };
    this.#status = [...this.#status.slice(-200), line];
    this.#statusLog?.(line);
    this.#publish();
  }

  logError(err: unknown): void {
    this.log(formatError(err, this.#debug), "error");
  }

  // --- internals -------------------------------------------------------------

  async #withBusy(fn: () => Promise<void>): Promise<void> {
    if (this.#watchAbort) return;
    this.#busy = true;
    this.#publish();
    try {
      await fn();
    } catch (err) {
      this.logError(err);
    } finally {
      this.#busy = false;
      this.#publish();
    }
  }

  /**
   * Discover the account's advertised relay lists, memoised only while both
   * are known (R2) — an empty or partial result is never treated as final, so
   * the next caller that needs relays (KeyPackage publish/rotate, the startup
   * KeyPackage path, profile save, the new-group prompt) runs discovery again.
   * The background load and any on-demand caller (e.g.
   * {@link #requireKeyPackageRelays}, {@link #requirePublishRelays}) share one
   * in-flight pass rather than racing two.
   */
  async #ensureRelayListsLoaded(): Promise<void> {
    if (relayListsComplete(this.#outboxRelays, this.#inboxRelays)) return;
    if (!this.#relayListsPromise) {
      // Publish immediately so the snapshot reflects "loading" for the
      // duration of this pass, even before it settles.
      this.#relayListsPromise = this.#loadRelayLists().finally(() => {
        this.#relayListsPromise = undefined;
        this.#relayListsAttempted = true;
        this.#publish();
      });
      this.#publish();
    }
    await this.#relayListsPromise;
  }

  /**
   * The user's own write relays (NIP-65 outbox) — where their profile is
   * published. Discovers a returning account's advertised relays first (R2:
   * an incomplete prior pass is never memoised, so this re-attempts discovery
   * automatically), then refuses to publish at all when none are known rather
   * than silently falling back to the bootstrap defaults the user never
   * configured.
   */
  async #requirePublishRelays(): Promise<string[]> {
    await this.#ensureRelayListsLoaded();
    const relays = relaySet(this.#outboxRelays);
    if (!relays.length) {
      throw new Error(
        "no outbox relays configured — set up your mailboxes with /mailboxes first",
      );
    }
    return relays;
  }

  /**
   * Signal the UI that the user needs to set up their relay lists (R3): logs
   * `reason` as a warning, increments {@link #relaySetupRequest} so
   * `App.tsx` opens the relay editor once no other modal is in the way, and
   * republishes the snapshot. A no-op while shutting down.
   */
  #requestRelaySetup(reason: string): void {
    if (this.#watchAbort) return;
    this.log(`${reason} — opening the relay editor`, "warn");
    this.#relaySetupRequest++;
    this.#publish();
  }

  /**
   * Resolves the relays a KeyPackage should be published to, requiring both
   * the 10002 outbox and 10050 inbox lists to be known first (R3) — a missing
   * inbox list means a Welcome sent to this KeyPackage could never reach the
   * account. Returns null (after requesting relay setup) when either list is
   * still missing, so callers route the user into the relay editor instead of
   * publishing to bootstrap relays or throwing an opaque error.
   */
  async #requireKeyPackageRelays(): Promise<string[] | null> {
    await this.#ensureRelayListsLoaded();
    if (this.#watchAbort) return null;
    if (!relayListsComplete(this.#outboxRelays, this.#inboxRelays)) {
      const status = deriveRelayListStatus({
        outbox: this.#outboxRelays,
        inbox: this.#inboxRelays,
        inFlight: false,
        attempted: true,
      });
      const gap = describeRelayListGap(status) ?? "relay lists are incomplete";
      this.#requestRelaySetup(
        `${gap} — set up your mailboxes with /mailboxes so people can invite you`,
      );
      return null;
    }
    return relaySet(this.#outboxRelays);
  }

  /**
   * Discover advertised relay lists and adopt them if present. Queries
   * {@link LOOKUP_RELAYS} alongside the bootstrap relays as hints — the
   * applesauce address loader queries pointer hints before its
   * extras→lookup fallback chain, so an account whose lists live only on a
   * well-known indexer (whitenoise, purplepag.es, …) resolves inside
   * {@link Directory}'s 10s `$first` window instead of falling through to
   * bootstrap relays that may be dead or flapping.
   */
  async #loadRelayLists(): Promise<void> {
    this.log("looking up your mailboxes…");
    const hints = relaySet(this.#relays, LOOKUP_RELAYS);
    const [outbox, inbox] = await Promise.all([
      this.#directory.outboxes(this.#pubkey, hints),
      this.#directory.welcomeInboxes(this.#pubkey, hints),
    ]);
    // A saved list is authoritative for this session — never overwrite it
    // with a (possibly stale) discovery result that was already in flight.
    if (this.#watchAbort || this.#relayListsAuthoritative) return;

    if (outbox.length) {
      this.#outboxRelays = outbox;
    }
    // Did the discovered kind-10050 inbox list differ from what the current
    // gift-wrap subscription is watching? Compare against the prior value before
    // adopting the new one.
    const before = relaySet(this.#inboxRelays).join(",");
    if (inbox.length) this.#inboxRelays = inbox;
    const inboxChanged = relaySet(this.#inboxRelays).join(",") !== before;
    if (outbox.length || inbox.length) this.log("loaded your mailboxes");
    // Move the invite subscription onto the published inbox relays. Without this
    // the subscription stays on the bootstrap defaults and any Welcome delivered
    // to a 10050 relay we didn't bootstrap from would be silently missed.
    if (inboxChanged) {
      inviteLog(
        "advertised inbox relays changed — re-subscribing (inbox=%o)",
        this.#inboxRelays,
      );
      this.#relistenInvites();
    }
    // Surface a found-outbox/missing-10050 (or missing-outbox) state (R3) —
    // this pass has settled, so evaluate the gap against the adopted fields.
    const gap = describeRelayListGap(
      deriveRelayListStatus({
        outbox: this.#outboxRelays,
        inbox: this.#inboxRelays,
        inFlight: false,
        attempted: true,
      }),
    );
    if (gap) this.log(`${gap} — use /mailboxes to set them up`, "warn");
    this.#publish();
  }

  /**
   * Sign the NIP-65 outbox list (kind 10002) declaring `relays`, and publish it
   * to `targets` — the user's own write relays, never the bootstrap defaults.
   */
  async #publishOutboxList(relays: string[], targets: string[]): Promise<void> {
    const event = await this.#signer.signEvent(
      createNip65RelayListEvent({ pubkey: this.#pubkey, relays }),
    );
    await this.#pool.publish(targets, event);
    this.#eventStore.add(event);
  }

  /**
   * Sign the inbox list (kind 10050) declaring `relays`, and publish it to
   * `targets` — the user's own write relays, never the bootstrap defaults.
   */
  async #publishInboxList(relays: string[], targets: string[]): Promise<void> {
    const event = await this.#signer.signEvent(
      createInboxRelayListEvent({ pubkey: this.#pubkey, relays }),
    );
    await this.#pool.publish(targets, event);
    this.#eventStore.add(event);
  }

  /**
   * Makes sure this client's slot holds an unused, current KeyPackage so others
   * can invite it: keeps a usable one, rotates a consumed or non-current one,
   * or publishes the first one. Idempotent; safe to call on every startup.
   */
  async #ensureKeyPackage(): Promise<void> {
    const existing = await this.#client.keyPackages.list();
    if (this.#watchAbort) return;
    const current = this.#currentKeyPackage(existing);
    if (current && !current.used && !current.nonCurrent) {
      this.#setKeyPackageSummary(existing);
      return;
    }
    // This client has no usable KeyPackage to offer, so publish a fresh one —
    // to the user's OWN outbox relays, and only once both relay lists are
    // known (R3); #requireKeyPackageRelays has already logged + signalled
    // setup when they aren't.
    const relays = await this.#requireKeyPackageRelays();
    if (this.#watchAbort || !relays) return;
    const next = current
      ? await this.#client.keyPackages.rotate(current.keyPackageRef, {
          relays,
          d: this.#clientId,
        })
      : await this.#client.keyPackages.create({
          relays,
          identifier: this.#clientId,
        });
    if (this.#watchAbort) return;
    await this.#dropStaleKeyPackages(next.keyPackageRef);
    await this.#refreshKeyPackageSummary();
    this.log(
      `published a fresh KeyPackage to ${relays.join(", ")} so others can invite you`,
    );
  }

  /** This client's KeyPackage: the newest-published entry in its slot. */
  #currentKeyPackage(packages: ListedKeyPackage[]): ListedKeyPackage | null {
    let current: ListedKeyPackage | null = null;
    for (const pkg of packages) {
      if (pkg.identifier !== this.#clientId) continue;
      if (!current || publishedAt(pkg) > publishedAt(current)) current = pkg;
    }
    return current;
  }

  /**
   * Removes local private material for older KeyPackages in this client's
   * slot. Their relay events are already superseded by the newer one in the
   * same `d` slot, so this is local-only.
   */
  async #dropStaleKeyPackages(keepRef: Uint8Array): Promise<void> {
    const keep = hex(keepRef);
    for (const pkg of await this.#client.keyPackages.list()) {
      if (pkg.identifier !== this.#clientId) continue;
      if (hex(pkg.keyPackageRef) === keep) continue;
      await this.#client.keyPackages.remove(pkg.keyPackageRef);
    }
  }

  async #refreshKeyPackageSummary(): Promise<void> {
    this.#setKeyPackageSummary(await this.#client.keyPackages.list());
    this.#publish();
  }

  #setKeyPackageSummary(packages: ListedKeyPackage[]): void {
    const current = this.#currentKeyPackage(packages);
    const latest = current ? latestPublished(current) : null;
    this.#keyPackages = {
      ...this.#keyPackages,
      current: current ? keyPackageDetails(current) : null,
      publishedAt: latest?.created_at ?? null,
      publishedId: latest?.id ?? null,
    };
  }

  async #restoreGroups(): Promise<void> {
    const groups = (await this.#client.groups.loadAll()).filter(
      (group) => group.status !== "disbanded",
    );
    if (this.#watchAbort) return;
    for (const group of groups) {
      if (this.#watchAbort) return;
      this.#attachGroup(group);
    }
    if (this.#watchAbort) return;
    if (groups.length && !this.#activeId) this.#activeId = groups[0].idStr;
    if (groups.length) this.log(`restored ${groups.length} group(s)`);
  }

  /**
   * Consume loaded group snapshots to refresh the list and header, and keep
   * per-group history projections in step with the loaded set.
   */
  async #watchGroups(): Promise<void> {
    try {
      for await (const groups of this.#client.groups.watch({
        includeStateChanges: true,
        signal: this.#groupsWatchController.signal,
      })) {
        if (this.#watchAbort) break;
        const live = new Set<string>();
        for (const group of groups) {
          if (this.#watchAbort) break;
          if (group.status === "disbanded") continue;
          live.add(group.idStr);
          if (this.#groups.get(group.idStr) !== group) {
            if (this.#groups.has(group.idStr)) this.#detachGroup(group.idStr);
            this.#attachGroup(group);
          }
        }
        if (this.#watchAbort) break;
        for (const id of [...this.#groups.keys()]) {
          if (!live.has(id)) {
            if (this.#activeId === id) this.#activeId = null;
            this.#detachGroup(id);
          }
        }
        this.#publish();
      }
    } catch (err) {
      if (!this.#watchAbort) this.logError(err);
    }
  }

  /**
   * App-side bookkeeping when a group enters the loaded set: track it
   * and start projecting its rumor history into
   * the timeline. Inbound relay transport (backfill + live kind-445 ingest) is
   * owned by the library's `groups.connectAll()` (installed in {@link start});
   * this no longer touches the network.
   */
  #attachGroup(group: MarmotGroup): void {
    if (this.#watchAbort) return;
    const id = group.idStr;
    this.#groups.set(id, group);
    // Re-publish an ACK-uncertain commit byte-for-byte after restart. The
    // hydrated session stays PendingPublish until the relay really accepts it.
    if (group.status !== "disbanded")
      void group
        .retryPendingPublication()
        .catch((error) => this.logError(error));
    if (!this.#messages.has(id)) this.#messages.set(id, []);
    // Project the group's persisted + live rumor history into the timeline: both
    // self-sent (via `send`) and ingested messages are saved to group.store.
    // The first yield is the persisted backlog from disk, so reopening a group
    // shows its history instantly.
    this.#startHistory(group);
    this.#publish();
  }

  #detachGroup(id: string): void {
    const history = this.#historySubs.get(id);
    if (history) {
      this.#historySubs.delete(id);
      history.unsubscribe();
    }
    const reactions = this.#reactionSubs.get(id);
    if (reactions) {
      this.#reactionSubs.delete(id);
      reactions.unsubscribe();
    }
    this.#reactionIndex.delete(id);
    this.#messageIndex.delete(id);
    this.#messages.delete(id);
    this.#mediaIndex.delete(id);
    this.#pagination.delete(id);
    this.#groups.delete(id);
    this.#publish();
  }

  /**
   * (Re)start the library's gift-wrap invite listener on our *advertised
   * kind-10050 inbox relays* — where inviters deliver Welcomes
   * (`NostrWelcomeDelivery.deliver` → `getUserInboxRelays`). `#inboxRelays` is
   * seeded with the bootstrap relays and updated to the published 10050 list once
   * `#loadRelayLists` resolves it; this tears down any prior listener first, so it
   * can be re-run whenever that list changes. `invites.listen` owns the kind-1059
   * subscribe + ingest + decrypt loop (it also decrypts already-stored gift wraps
   * on start); the invites panel updates itself via `watchInvites`.
   */
  #relistenInvites(): void {
    if (this.#watchAbort) return;
    const relays = relaySet(this.#inboxRelays);
    inviteLog(
      "listen gift-wraps p=%s relays=%o",
      this.#pubkey.slice(0, 8),
      relays,
    );
    this.#inviteConnection?.unsubscribe();
    this.#inviteConnection = undefined;
    void this.#client.invites
      .listen(relays)
      .then((handle) => {
        if (this.#watchAbort) handle.unsubscribe();
        else this.#inviteConnection = handle;
      })
      .catch((err) => inviteLog("invite listen failed: %O", err));
  }

  /**
   * Start projecting a group's rumor history into the timeline. `subscribe`
   * yields the newest {@link HISTORY_WINDOW} messages from disk immediately, then
   * re-yields the (growing) timeline on every saved rumor — both self-sent and
   * ingested. Older messages beyond the window are loaded on demand by
   * {@link loadOlder}. Idempotent per group.
   *
   * Note: relay backfill is owned by the library's `groups.connectAll()` —
   * ingesting a kind-445 event saves its rumor to history, which this
   * subscription delivers. Backfill can only decrypt epochs still retained by the
   * engine's bounded rewind horizon; messages from pruned epochs surface via the
   * `groups.on("unreadable")` event and cannot be recovered.
   */
  #startHistory(group: MarmotGroup): void {
    const id = group.idStr;
    const store = group.store;
    // Messages and reactions are projected from two independent subscriptions so
    // the message window stays a clean count of chat messages — folding reactions
    // into the same `limit` would let a burst of reactions push messages out.
    if (!this.#historySubs.has(id)) {
      const sub = new Subscription();
      this.#historySubs.set(id, sub);
      sub.add(
        store
          .timeline({
            kinds: [CHAT_MESSAGE_KIND],
            limit: HISTORY_WINDOW,
          })
          .subscribe({
            next: (rumors) =>
              this.#upsertMessages(group, rumors, rumors.length === 0),
            error: (error) => this.logError(error),
          }),
      );
      sub.add(
        store.remove$.subscribe((rumor) => {
          if (this.#messageIndex.get(id)?.delete(rumor.id))
            this.#upsertMessages(group, []);
        }),
      );
    }
    if (!this.#reactionSubs.has(id)) {
      const sub = new Subscription();
      this.#reactionSubs.set(id, sub);
      sub.add(
        store
          .timeline({
            kinds: [REACTION_KIND],
            limit: REACTION_WINDOW,
          })
          .subscribe({
            next: (rumors) =>
              this.#upsertReactions(group, rumors, rumors.length === 0),
            error: (error) => this.logError(error),
          }),
      );
      sub.add(
        store.remove$.subscribe((rumor) => {
          if (this.#reactionIndex.get(id)?.delete(rumor.id))
            this.#upsertReactions(group, []);
        }),
      );
    }
  }

  /**
   * Merge `rumors` into the group's message union and re-project the rendered,
   * oldest-first timeline. Used by both the live history subscription and
   * {@link loadOlder} pagination; keying by rumor id makes re-delivery (e.g.
   * relay backfill) idempotent.
   */
  #upsertMessages(group: MarmotGroup, rumors: Rumor[], clear = false): void {
    const id = group.idStr;
    let index = this.#messageIndex.get(id);
    if (!index) {
      index = new Map<string, ChatMessage>();
      this.#messageIndex.set(id, index);
    }
    if (clear) index.clear();
    for (const rumor of rumors)
      index.set(rumor.id, this.#toChatMessage(group, rumor));
    this.#projectTimeline(group);
  }

  /**
   * Merge reaction `rumors` into the group's reaction union and re-project the
   * timeline so the new counts appear under their target messages. Keying by the
   * reaction rumor id makes re-delivery idempotent, just like {@link #upsertMessages}.
   */
  #upsertReactions(group: MarmotGroup, rumors: Rumor[], clear = false): void {
    const id = group.idStr;
    let index = this.#reactionIndex.get(id);
    if (!index) {
      index = new Map<string, ReactionRecord>();
      this.#reactionIndex.set(id, index);
    }
    if (clear) index.clear();
    for (const rumor of rumors) {
      const target = rumor.tags.find((tag) => tag[0] === "e" && tag[1])?.[1];
      const emoji = rumor.content.trim();
      if (!target || !emoji) continue;
      index.set(rumor.id, { targetId: target, emoji, pubkey: rumor.pubkey });
    }
    this.#projectTimeline(group);
  }

  /**
   * Re-project the rendered, oldest-first timeline for a group from its message
   * and reaction unions, attaching each message's aggregated reactions. Called by
   * both {@link #upsertMessages} and {@link #upsertReactions}.
   */
  #projectTimeline(group: MarmotGroup): void {
    const id = group.idStr;
    const messages = this.#messageIndex.get(id);
    if (!messages) return;
    const byTarget = this.#aggregateReactions(this.#reactionIndex.get(id));
    const sorted = [...messages.values()]
      .map((message) => ({
        ...message,
        reactions: byTarget.get(message.id),
        attachments: message.attachments?.map((a) =>
          this.#refreshAttachment(group, a),
        ),
      }))
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
    this.#messages.set(id, sorted);
    this.#publish();
  }

  /**
   * Aggregate a group's reaction records into per-message, per-emoji summaries.
   * Reactors are de-duplicated per emoji (a member reacting twice with the same
   * emoji counts once), and summaries are sorted by count then emoji.
   */
  #aggregateReactions(
    index: Map<string, ReactionRecord> | undefined,
  ): Map<string, ReactionSummary[]> {
    const out = new Map<string, ReactionSummary[]>();
    if (!index) return out;
    // targetId → emoji → set of reactor pubkeys.
    const byTarget = new Map<string, Map<string, Set<string>>>();
    for (const { targetId, emoji, pubkey } of index.values()) {
      let emojis = byTarget.get(targetId);
      if (!emojis) byTarget.set(targetId, (emojis = new Map()));
      let reactors = emojis.get(emoji);
      if (!reactors) emojis.set(emoji, (reactors = new Set()));
      reactors.add(pubkey);
    }
    for (const [targetId, emojis] of byTarget) {
      const summaries = [...emojis.entries()]
        .map(([emoji, reactors]) => ({
          emoji,
          count: reactors.size,
          mine: reactors.has(this.#pubkey),
        }))
        .sort((a, b) => b.count - a.count || (a.emoji < b.emoji ? -1 : 1));
      out.set(targetId, summaries);
    }
    return out;
  }

  #toChatMessage(group: MarmotGroup, rumor: Rumor): ChatMessage {
    const mine = rumor.pubkey === this.#pubkey;
    // NIP-C7: a reply is a kind 9 that quotes its parent with a `q` tag,
    // shaped ["q", <event-id>, <relay-url>, <pubkey>].
    const q = rumor.tags.find((tag) => tag[0] === "q" && tag[1]);
    // Encrypted-media attachments ride on the message as `imeta` tags, each
    // addressed by the message id and its tag index. Register each one (which
    // loads it from the media cache or, for images, downloads it) and build a
    // display skeleton; #projectTimeline refreshes its status as that progresses.
    const accepted = getMediaAttachmentOutcomes(rumor.tags).flatMap(
      (outcome) => (outcome.kind === "accepted" ? [outcome] : []),
    );
    const attachments = accepted.length
      ? accepted.map(({ attachment, attachmentIndex }) => {
          const id = `${rumor.id}:${attachmentIndex}`;
          this.#registerMedia(
            group,
            rumor.id,
            attachmentIndex,
            attachment,
            mine,
          );
          return {
            id,
            index: attachmentIndex,
            filename: attachment.filename,
            mediaType: attachment.mediaType,
            dim: attachment.dim,
            status: "pending" as const,
          };
        })
      : undefined;
    return {
      id: rumor.id,
      groupId: group.idStr,
      authorPubkey: rumor.pubkey,
      authorLabel: mine ? "you" : npubShort(rumor.pubkey),
      content: rumor.content,
      createdAt: rumor.created_at,
      mine,
      replyToId: q?.[1],
      replyToPubkey: q?.[3] || undefined,
      attachments,
    };
  }

  /** Refreshes an already-built attachment's live state from the media index. */
  #refreshAttachment(
    group: MarmotGroup,
    attachment: ChatAttachment,
  ): ChatAttachment {
    const rec = this.#mediaIndex.get(group.idStr)?.get(attachment.id);
    if (!rec) return attachment;
    return {
      ...attachment,
      status: rec.status,
      data: rec.data,
      size: rec.size,
      error: rec.error,
    };
  }

  /** Records an attachment on first sighting and starts loading it. */
  #registerMedia(
    group: MarmotGroup,
    messageId: string,
    index: number,
    attachment: { mediaType: string },
    mine: boolean,
  ): void {
    const gid = group.idStr;
    let media = this.#mediaIndex.get(gid);
    if (!media) this.#mediaIndex.set(gid, (media = new Map()));
    const key = `${messageId}:${index}`;
    if (media.has(key)) return;
    const record: MediaRecord = { status: "pending" };
    media.set(key, record);
    void this.#loadMedia(
      group,
      messageId,
      index,
      attachment.mediaType,
      record,
      mine,
    );
  }

  /**
   * Images are downloaded right away for the preview (a cache hit after the
   * first time). Other files are only checked against the cache, and
   * downloaded when saved.
   */
  async #loadMedia(
    group: MarmotGroup,
    messageId: string,
    index: number,
    mediaType: string,
    record: MediaRecord,
    mine: boolean,
  ): Promise<void> {
    try {
      // Our own file is cached once its send completes.
      const sends = this.#sendsInFlight.get(group.idStr);
      if (mine && sends?.size) await Promise.allSettled([...sends]);
      if (mediaType.startsWith("image/")) {
        record.status = "fetching";
        this.#projectTimeline(group);
        const file = await this.#client.media.download(
          group.id,
          messageId,
          index,
        );
        Object.assign(record, {
          status: "ready",
          data: file.data,
          size: file.size,
        });
      } else {
        const cached = await this.#client.media.has(group.id, messageId, index);
        record.status = cached ? "ready" : "remote";
      }
    } catch (err) {
      record.status = "error";
      record.error = err instanceof Error ? err.message : String(err);
      this.logError(err);
    }
    this.#projectTimeline(group);
  }

  #requireActive(): MarmotGroup {
    if (!this.#activeId)
      throw new Error("no active group — create or join one");
    const group = this.#groups.get(this.#activeId);
    if (!group) throw new Error("active group is not loaded");
    return group;
  }

  // --- snapshot plumbing -----------------------------------------------------

  #publish(): void {
    this.#snapshot = this.#buildSnapshot();
    for (const listener of this.#listeners) listener();
  }

  #buildSnapshot(): ChatSnapshot {
    const messages: Record<string, ChatMessage[]> = {};
    for (const [id, list] of this.#messages) messages[id] = list;
    const pagination: Record<string, PaginationState> = {};
    for (const [id, state] of this.#pagination) pagination[id] = { ...state };
    return {
      me: { pubkey: this.#pubkey, npub: npubEncode(this.#pubkey) },
      relays: this.#relays,
      connectedRelayCount: this.#pool.relayCount,
      outboxRelays: this.#outboxRelays,
      inboxRelays: this.#inboxRelays,
      relayListStatus: deriveRelayListStatus({
        outbox: this.#outboxRelays,
        inbox: this.#inboxRelays,
        inFlight: this.#relayListsPromise !== undefined,
        attempted: this.#relayListsAttempted,
      }),
      relaySetupRequest: this.#relaySetupRequest,
      keyPackages: this.#keyPackages,
      clientId: this.#clientId,
      groups: [...this.#groups.values()],
      activeGroupId: this.#activeId,
      messages,
      pagination,
      status: this.#status,
      busy: this.#busy,
      uploads: Object.fromEntries(this.#uploads),
      audit: {
        enabled: this.canUploadAudit,
        endpoint: this.#auditUpload?.endpoint ?? null,
        state: this.#auditState,
        updatedAt: this.#auditUpdatedAt,
        bytesSent: this.#auditBytesSent,
        httpStatus: this.#auditHttpStatus,
        error: this.#auditError,
      },
    };
  }
}

/** Why a file couldn't be read, in words. */
function readFailure(err: unknown): string {
  switch ((err as NodeJS.ErrnoException).code) {
    case "ENOENT":
      return "no such file";
    case "EISDIR":
      return "that's a folder";
    case "EACCES":
    case "EPERM":
      return "permission denied";
    default:
      return err instanceof Error ? err.message : String(err);
  }
}

/**
 * Render an error for the log. In debug mode this includes the full stack
 * trace and walks the `cause` chain; otherwise just the one-line message.
 */
export function formatError(err: unknown, debug: boolean): string {
  if (!(err instanceof Error)) return String(err);
  if (!debug) return err.message;

  let out = err.stack ?? `${err.name}: ${err.message}`;
  let cause: unknown = (err as { cause?: unknown }).cause;
  while (cause) {
    const rendered =
      cause instanceof Error
        ? (cause.stack ?? `${cause.name}: ${cause.message}`)
        : String(cause);
    out += `\ncaused by: ${rendered}`;
    cause =
      cause instanceof Error ? (cause as { cause?: unknown }).cause : undefined;
  }
  return out;
}
