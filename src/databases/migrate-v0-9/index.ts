/**
 * Copies an account's data from the marmot-ts v0.9 key-value stores into a
 * v0.10 {@link MarmotDatabase}.
 *
 * ```ts
 * import { migrateV09Database } from "@internet-privacy/marmot-ts/databases/migrate-v0.9";
 *
 * const report = await migrateV09Database(
 *   { groupStateStore, keyPackageStore, inviteStore, ingestStateStore, rewindStore },
 *   indexedDBDatabase(),
 * );
 * ```
 *
 * Run it once, before constructing a `MarmotClient` on the target database.
 * The source stores are only read; delete them yourself once the report
 * shows every group migrated.
 *
 * @module
 * @category Storage
 */
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { base64 } from "@scure/base";
import type { Rumor } from "applesauce-common/helpers/gift-wrap";
import type { NostrEvent } from "applesauce-core/helpers/event";
import type { ClientState } from "ts-mls";

import { backfillRelayKey } from "../../client/storage/backfill-cursor.js";
import { fromDeliveryRow } from "../../client/storage/delivered-payload-store.js";
import { groupTreeStore } from "../../client/storage/database/group-batch.js";
import { memoryGroupDatabase } from "../../client/storage/database/memory.js";
import { messageRow } from "../../client/storage/database/message-database.js";
import type {
  AccountTransaction,
  BackfillRow,
  DeliveryRow,
  DisbandCandidateRow,
  EffectRow,
  GroupRecord,
  GroupRow,
  GroupTransaction,
  HistoryNodeRow,
  HistoryRow,
  InviteRow,
  KeyPackageRow,
  MarmotDatabase,
  MarmotGroupDatabase,
  MessageRow,
  PublicationRow,
  WrapperRow,
} from "../../client/storage/database/types.js";
import {
  keyPackageRow,
  type StoredKeyPackage,
} from "../../client/storage/key-package-store.js";
import { PendingPublicationStore } from "../../client/storage/pending-publication.js";
import {
  deserializeClientState,
  getMarmotGroupView,
  serializeClientState,
} from "../../core/client-state.js";
import { GroupHistoryTree } from "../../engine/history-tree.js";
import {
  decodeBackfillCursor,
  decodeBackfillProgress,
  decodeDelivered,
  decodeDisbandConvergence,
  decodeDisbandIntent,
  decodeDisbandRequest,
  decodeDisbandTombstone,
  decodeEffect,
  decodePublication,
  decodeRemoval,
  decodeTreeCommit,
  decodeTreeEdge,
  decodeTreeMeta,
  decodeWrapper,
  legacyKeys,
  legacyRelayHash,
} from "./legacy.js";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * Read access to one v0.9 store. A v0.9 `GenericKeyValueStore`, a
 * `localforage` instance, or a few lines over a `key`/`value` table all fit.
 */
export interface LegacyKeyValueReader<T> {
  getItem(key: string): Promise<T | null | undefined>;
  keys(): Promise<string[]>;
}

/** A v0.9 `inviteStore` entry. */
export type LegacyInviteEntry =
  | { type: "seen"; ids: string[] }
  | { type: "received"; giftwrap: NostrEvent }
  | { type: "unread"; rumor: Rumor };

/** A v0.9 `keyPackageStore` entry; the same shape v0.10 keeps in memory. */
export type LegacyKeyPackage = StoredKeyPackage;

/** Yields one group's stored messages (the v0.9 `historyFactory` backend). */
export type LegacyMessageSource = (
  groupId: string,
) =>
  | AsyncIterable<Rumor>
  | Iterable<Rumor>
  | Promise<AsyncIterable<Rumor> | Iterable<Rumor>>;

/**
 * The stores a v0.9 `MarmotClient` was constructed with. Pass every store
 * the client had; omit the ones it did not.
 */
export interface V09Stores {
  groupStateStore: LegacyKeyValueReader<Uint8Array>;
  keyPackageStore?: LegacyKeyValueReader<LegacyKeyPackage>;
  inviteStore?: LegacyKeyValueReader<LegacyInviteEntry>;
  /** Defaults to `groupStateStore`, as in v0.9. */
  lifecycleStore?: LegacyKeyValueReader<Uint8Array>;
  ingestStateStore?: LegacyKeyValueReader<Uint8Array>;
  rewindStore?: LegacyKeyValueReader<Uint8Array>;
  removedMarkerStore?: LegacyKeyValueReader<boolean>;
  /** Each group's message history; see {@link legacyKeyValueMessages}. */
  messages?: LegacyMessageSource;
}

/** Options for {@link migrateV09Database}. */
export interface V09MigrationOptions {
  /**
   * Replace groups, key packages and invites the target already holds.
   * By default they are skipped, so re-running a migration is safe.
   * Replacing a group requires {@link GroupTransaction.clear}.
   */
  overwrite?: boolean;
  /** Convert and validate everything, but write nothing. */
  dryRun?: boolean;
  /**
   * Extra relay URLs for recovering backfill cursors. v0.9 stored cursors
   * under a hash of the relay URL; the group's own relays are always tried.
   */
  knownRelays?: string[];
  /** Called before each group and before the account records. */
  onProgress?: (progress: V09MigrationProgress) => void;
}

/** Progress of a running {@link migrateV09Database}. */
export type V09MigrationProgress =
  | { kind: "group"; groupId: string; index: number; total: number }
  | { kind: "account" };

/**
 * What happened to one group:
 * - `migrated`: everything that had a v0.10 home was copied.
 * - `stateOnly`: the group works, but its fork history was invalid and was
 *   dropped (see `warnings`); it restarts from the current state, so forks
 *   from before the migration cannot be recovered.
 * - `skipped`: the target already holds the group (see `warnings` when an
 *   overwrite was refused).
 * - `failed`: the group's state could not be read or written; nothing was
 *   written.
 */
export type V09GroupStatus = "migrated" | "stateOnly" | "skipped" | "failed";

/** The outcome for one group. */
export interface V09GroupReport {
  groupId: string;
  status: V09GroupStatus;
  /** Records that could not be migrated, and why. */
  warnings: string[];
  counts: {
    historyNodes: number;
    messages: number;
    deliveries: number;
    wrappers: number;
    effects: number;
    backfill: number;
  };
}

/** The result of {@link migrateV09Database}. */
export interface V09MigrationReport {
  dryRun: boolean;
  groups: V09GroupReport[];
  keyPackages: { migrated: number; skipped: number };
  invites: { migrated: number; skipped: number };
  /** Account-level records that could not be migrated. */
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Helpers for common v0.9 layouts
// ---------------------------------------------------------------------------

/**
 * Reads messages a v0.9 `KeyValueRumorHistoryBackend` stored in one shared
 * store under a per-group key prefix (by default `"<groupId>:"`, the
 * layout of a `PrefixedKeyValueStore` per group).
 */
export function legacyKeyValueMessages(
  store: LegacyKeyValueReader<Rumor>,
  prefix: (groupId: string) => string = (groupId) => `${groupId}:`,
): LegacyMessageSource {
  return async function* (groupId) {
    const start = prefix(groupId);
    for (const key of await store.keys()) {
      if (!key.startsWith(start)) continue;
      const rumor = await store.getItem(key);
      if (rumor) yield rumor;
    }
  };
}

/**
 * Revives the tagged JSON some v0.9 adapters wrote, such as the opentui
 * example's SQLite store: `{ "__u8a__": base64 }` becomes a `Uint8Array`
 * and `{ "__bigint__": "123" }` a `bigint`.
 */
export function legacyJsonReviver(_key: string, value: unknown): unknown {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const tagged = value as Record<string, unknown>;
    const keys = Object.keys(tagged);
    if (keys.length === 1 && typeof tagged.__u8a__ === "string")
      return base64.decode(tagged.__u8a__);
    if (keys.length === 1 && typeof tagged.__bigint__ === "string")
      return BigInt(tagged.__bigint__);
  }
  return value;
}

/** Wraps a store of tagged JSON text (see {@link legacyJsonReviver}). */
export function legacyJsonStore<T>(
  store: LegacyKeyValueReader<string>,
): LegacyKeyValueReader<T> {
  return {
    keys: () => store.keys(),
    getItem: async (key) => {
      const text = await store.getItem(key);
      return text == null ? null : (JSON.parse(text, legacyJsonReviver) as T);
    },
  };
}

// ---------------------------------------------------------------------------
// Migration
// ---------------------------------------------------------------------------

const GROUP_KEY = /^[0-9a-f]+$/;
const TERMINAL_KEY = /^([0-9a-f]+)\/disband\/terminal$/;
const HEX_32 = /^[0-9a-f]{64}$/;

/** Everything one group database receives. */
interface StagedGroup {
  record: GroupRecord;
  history: HistoryRow[];
  candidates: DisbandCandidateRow[];
  wrappers: WrapperRow[];
  effects: EffectRow[];
  backfill: BackfillRow[];
  messages: MessageRow[];
  deliveries: DeliveryRow[];
  publication?: PublicationRow;
  /** A stored fork history could not be converted. */
  historyLost?: boolean;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function writeGroup(
  tx: GroupTransaction,
  staged: StagedGroup,
): Promise<void> {
  await tx.updateGroup(staged.record);
  for (const row of staged.history) await tx.history.put(row);
  for (const row of staged.candidates) await tx.disbandCandidates.put(row);
  for (const row of staged.wrappers) await tx.wrappers.put(row);
  for (const row of staged.effects) await tx.effects.put(row);
  for (const row of staged.backfill) await tx.backfill.put(row);
  for (const row of staged.messages) await tx.messages.put(row);
  for (const row of staged.deliveries) await tx.deliveries.put(row);
  if (staged.publication) await tx.setPublication(staged.publication);
}

/** Lists v0.9 group ids the way the v0.9 group registry did. */
async function listGroupIds(source: V09Stores): Promise<string[]> {
  const ids = new Set<string>();
  for (const key of await source.groupStateStore.keys())
    if (GROUP_KEY.test(key)) ids.add(key);
  const lifecycle = source.lifecycleStore ?? source.groupStateStore;
  for (const key of await lifecycle.keys()) {
    const match = TERMINAL_KEY.exec(key);
    if (match) ids.add(match[1]);
  }
  return [...ids].sort();
}

function isRumor(value: unknown): value is Rumor {
  const rumor = value as Rumor;
  return (
    !!rumor &&
    typeof rumor === "object" &&
    typeof rumor.id === "string" &&
    HEX_32.test(rumor.id) &&
    Number.isSafeInteger(rumor.kind) &&
    typeof rumor.pubkey === "string" &&
    Number.isSafeInteger(rumor.created_at) &&
    typeof rumor.content === "string" &&
    Array.isArray(rumor.tags)
  );
}

/** Reads and converts every v0.9 record of one group. */
async function convertGroup(
  source: V09Stores,
  gid: string,
  options: V09MigrationOptions,
  warnings: string[],
): Promise<StagedGroup> {
  const lifecycle = source.lifecycleStore ?? source.groupStateStore;
  const read = async <T>(
    store: LegacyKeyValueReader<T> | undefined,
    key: string,
  ): Promise<T | undefined> => (await store?.getItem(key)) ?? undefined;
  const attempt = async <T>(
    what: string,
    fn: () => Promise<T> | T,
  ): Promise<T | undefined> => {
    try {
      return await fn();
    } catch (error) {
      warnings.push(`${what}: ${errorText(error)}`);
      return undefined;
    }
  };
  const checkState = (bytes: Uint8Array, what: string): ClientState => {
    if (!(bytes instanceof Uint8Array))
      throw new Error(`${what} is not a Uint8Array`);
    const state = deserializeClientState(bytes);
    if (bytesToHex(state.groupContext.groupId) !== gid)
      throw new Error(`${what} belongs to another group`);
    return state;
  };

  const staged: StagedGroup = {
    record: {},
    history: [],
    candidates: [],
    wrappers: [],
    effects: [],
    backfill: [],
    messages: [],
    deliveries: [],
  };
  const { record } = staged;

  // Canonical state, or the scrubbed shell a disbanded group keeps.
  let state: ClientState | undefined;
  const stateBytes = await read(source.groupStateStore, gid);
  if (stateBytes) {
    state = checkState(stateBytes, "group state");
    record.state = stateBytes;
  }

  const request = await read(lifecycle, legacyKeys.disbandRequest(gid));
  if (request)
    record.disbandRequest = await attempt("disband request", () =>
      decodeDisbandRequest(request),
    );
  const convergence = await read(lifecycle, legacyKeys.disbandConvergence(gid));
  if (convergence) {
    const decoded = await attempt("disband convergence", () =>
      decodeDisbandConvergence(convergence),
    );
    if (decoded) {
      record.disbandConvergence = decoded.pass;
      staged.candidates = decoded.candidates;
    }
  }
  const terminal = await read(lifecycle, legacyKeys.disbandTerminal(gid));
  const intentBytes = await read(lifecycle, legacyKeys.disbandIntent(gid));
  const intent = intentBytes
    ? await attempt("disband intent", () =>
        decodeDisbandIntent(intentBytes, gid),
      )
    : undefined;
  record.disbandTombstone =
    (terminal
      ? await attempt("disband tombstone", () =>
          decodeDisbandTombstone(terminal, gid),
        )
      : undefined) ?? intent?.tombstone;
  const registryState =
    (await read(lifecycle, legacyKeys.disbandRegistryState(gid))) ??
    intent?.registryState;
  if (registryState) {
    const shell = await attempt("disband registry state", () =>
      checkState(registryState, "disband registry state"),
    );
    if (shell) {
      record.registryState = registryState;
      state ??= shell;
    }
  }
  if (!state)
    throw new Error("no readable group state or disband registry state");

  const removal = await read(lifecycle, legacyKeys.removal(gid));
  if (removal)
    record.removal = await attempt("removal attribution", () =>
      decodeRemoval(removal, gid),
    );
  if ((await read(source.removedMarkerStore, legacyKeys.removed(gid))) === true)
    record.removed = true;
  for (const field of Object.keys(record) as (keyof GroupRecord)[])
    if (record[field] === undefined) delete record[field];

  // Fork history.
  const rewind = source.rewindStore;
  const rewindKeys = rewind ? await rewind.keys() : [];
  const meta = rewind
    ? await read(rewind, legacyKeys.treeMeta(gid))
    : undefined;
  const treeWarnings = warnings.length;
  const tree = meta
    ? await attempt("history tree", async () => {
        const decoded = decodeTreeMeta(meta);
        if (!decoded) return undefined;
        const edgePrefix = legacyKeys.treeEdge(gid, "");
        const members =
          decoded.members ??
          rewindKeys
            .filter((key) => key.startsWith(edgePrefix))
            .map((key) => key.slice(edgePrefix.length));
        const nodes = new Map<string, HistoryNodeRow>();
        for (const tag of members) {
          const edge = await read(rewind, legacyKeys.treeEdge(gid, tag));
          if (!edge) throw new Error(`edge ${tag} missing`);
          nodes.set(tag, decodeTreeEdge(tag, edge));
        }
        // v1 trees enumerate every stored edge; keep the root's descendants.
        const reachable = (tag: string): boolean => {
          for (let seen = 0, cursor = nodes.get(tag); cursor; seen++) {
            if (cursor.tag === decoded.rootTag) return true;
            if (seen > nodes.size || !cursor.parentTag) return false;
            cursor = nodes.get(cursor.parentTag);
          }
          return false;
        };
        const rows = [...nodes.values()].filter((row) => reachable(row.tag));
        const history: HistoryRow[] = [];
        for (const row of rows) {
          const projection = decoded.projections[row.tag];
          const snapshot = projection
            ? hexToBytes(projection)
            : await read(rewind, legacyKeys.treeState(gid, row.tag));
          if (!snapshot) throw new Error(`snapshot ${row.tag} missing`);
          const historyRow: HistoryRow = { ...row, snapshot };
          if (row.parentTag) {
            const commit = await read(
              rewind,
              legacyKeys.treeCommit(gid, row.tag),
            );
            if (!commit) throw new Error(`commit ${row.tag} missing`);
            Object.assign(historyRow, decodeTreeCommit(commit));
          }
          history.push(historyRow);
        }
        return { root: decoded.rootTag, history };
      })
    : undefined;
  if (tree) {
    record.historyRoot = tree.root;
    staged.history = tree.history;
  } else if (warnings.length > treeWarnings) staged.historyLost = true;
  else if (
    rewindKeys.some((key) => key.startsWith(legacyKeys.treeEdge(gid, "")))
  ) {
    warnings.push("history tree: stored nodes without a root");
    staged.historyLost = true;
  }

  const publication = rewind
    ? await read(rewind, legacyKeys.publication(gid))
    : undefined;
  if (publication)
    staged.publication = await attempt("pending publication", () =>
      decodePublication(publication),
    );

  // Ingest ledgers.
  const ingest = source.ingestStateStore;
  const epoch = Number(state.groupContext.epoch);
  const hashes = new Map<string, Partial<BackfillRow>>();
  let pendingRetractions: { rumorId: string; id: string }[] = [];
  for (const key of ingest ? await ingest.keys() : []) {
    const suffix = (prefix: string) =>
      key.startsWith(prefix) ? key.slice(prefix.length) : undefined;
    const wrapper = suffix(legacyKeys.wrapperPrefix(gid));
    const effect = suffix(legacyKeys.effectPrefix(gid));
    const cursor = suffix(legacyKeys.backfillCursorPrefix(gid));
    const progress = suffix(legacyKeys.backfillProgressPrefix(gid));
    if (
      wrapper === undefined &&
      effect === undefined &&
      cursor === undefined &&
      progress === undefined &&
      key !== legacyKeys.delivered(gid)
    )
      continue;
    const bytes = await read(ingest, key);
    if (!bytes) continue;
    if (wrapper !== undefined) {
      const row = await attempt(`wrapper ${wrapper}`, () =>
        decodeWrapper(wrapper, bytes, epoch),
      );
      if (row) staged.wrappers.push(row);
    } else if (effect !== undefined) {
      const row = await attempt(`effect ${effect}`, () =>
        decodeEffect(effect, bytes),
      );
      if (row) staged.effects.push(row);
    } else if (cursor !== undefined) {
      const value = await attempt("backfill cursor", () =>
        decodeBackfillCursor(bytes),
      );
      if (value !== undefined)
        hashes.set(cursor, { ...hashes.get(cursor), cursor: value });
    } else if (progress !== undefined) {
      const value = await attempt("backfill progress", () =>
        decodeBackfillProgress(bytes),
      );
      if (value)
        hashes.set(progress, { ...hashes.get(progress), progress: value });
    } else {
      const delivered = await attempt("delivered payloads", () =>
        decodeDelivered(bytes),
      );
      if (delivered) {
        staged.deliveries = delivered.deliveries;
        pendingRetractions = delivered.pendingRetractions.map((entry) => ({
          rumorId: entry.rumorId,
          id: `${entry.stateTag}:${entry.transportId}`,
        }));
      }
    }
  }

  // v0.9 keyed backfill records by a hash of the relay URL: recover the URL
  // from the relays this group has used.
  if (hashes.size) {
    const relays = new Set<string>([
      ...(getMarmotGroupView(state)?.relays ?? []),
      ...(staged.publication?.relays ?? []),
      ...(options.knownRelays ?? []),
    ]);
    const resolve = () => {
      for (const relay of relays) {
        const hash = legacyRelayHash(relay);
        const found = hashes.get(hash);
        if (!found) continue;
        hashes.delete(hash);
        staged.backfill.push({ relay: backfillRelayKey(relay), ...found });
      }
    };
    resolve();
    // Relays the group used before its last relay change.
    for (const row of hashes.size ? staged.history : []) {
      try {
        for (const relay of getMarmotGroupView(
          deserializeClientState(row.snapshot),
        )?.relays ?? [])
          relays.add(relay);
      } catch {
        // Tree validation reports unreadable snapshots.
      }
    }
    resolve();
    if (hashes.size)
      warnings.push(
        `backfill: ${hashes.size} relay cursor(s) for unknown relays were dropped; pass knownRelays to keep them`,
      );
  }

  // Messages. A payload v0.9 was still retracting is retracted here.
  if (source.messages) {
    const seen = new Set<string>();
    for await (const rumor of await source.messages(gid)) {
      if (!isRumor(rumor)) {
        warnings.push("message: skipped a malformed rumor");
        continue;
      }
      const id = rumor.id.toLowerCase();
      if (seen.has(id)) continue;
      seen.add(id);
      staged.messages.push(messageRow({ ...rumor, id }));
    }
  }
  if (pendingRetractions.length) {
    const retracting = new Set(pendingRetractions.map((entry) => entry.id));
    staged.deliveries = staged.deliveries.filter(
      (row) => !retracting.has(row.id),
    );
    const supported = new Set(staged.deliveries.map((row) => row.rumorId));
    const retracted = new Set(
      pendingRetractions
        .map((entry) => entry.rumorId)
        .filter((rumorId) => !supported.has(rumorId)),
    );
    staged.messages = staged.messages.filter((row) => !retracted.has(row.id));
  }
  return staged;
}

/**
 * Checks the converted rows with the same loaders a v0.10 client uses. A
 * fork history that does not load is dropped (`stateOnly`), together with the
 * evidence and pending publication that depend on it.
 */
async function validateGroup(
  gid: string,
  staged: StagedGroup,
  warnings: string[],
): Promise<"migrated" | "stateOnly"> {
  const db = memoryGroupDatabase();
  await db.transaction((tx) => writeGroup(tx, staged));
  let status: "migrated" | "stateOnly" = "migrated";
  let tree: GroupHistoryTree | undefined;
  const stateBytes = staged.record.state;
  if (staged.record.historyRoot !== undefined) {
    try {
      tree = await GroupHistoryTree.load(groupTreeStore(db), gid);
      if (!tree) throw new Error("history root missing");
      for (const tag of tree.tags()) {
        if (!(await tree.snapshotOf(tag)))
          throw new Error(`snapshot ${tag} missing`);
        if (tree.node(tag)?.edge && !(await tree.commitBytesOf(tag)))
          throw new Error(`commit ${tag} missing`);
      }
      if (stateBytes) {
        const state = deserializeClientState(stateBytes);
        const tip = bytesToHex(state.confirmationTag);
        if (
          !tree.hasNode(tip) ||
          tree.epochOf(tip) !== Number(state.groupContext.epoch)
        )
          throw new Error("current state is not in the history tree");
      }
    } catch (error) {
      warnings.push(`history tree dropped: ${errorText(error)}`);
      tree = undefined;
    }
  }
  if (
    !tree &&
    (staged.historyLost || staged.history.length || staged.record.historyRoot)
  ) {
    delete staged.record.historyRoot;
    staged.history = [];
    status = "stateOnly";
  }
  if (!tree && staged.publication) {
    warnings.push(
      "pending publication dropped: it depends on the dropped history tree",
    );
    delete staged.publication;
  }

  let stripped = 0;
  staged.deliveries = staged.deliveries.map((row) => {
    if (!row.evidence) return row;
    try {
      if (!tree) throw new Error("no history");
      fromDeliveryRow(row, tree);
      return row;
    } catch {
      stripped++;
      const { evidence: _evidence, ...rest } = row;
      return rest;
    }
  });
  if (stripped)
    warnings.push(
      `deliveries: ${stripped} lost their re-adoption evidence (it no longer matches the history tree)`,
    );

  if (staged.publication) {
    const row = staged.publication;
    try {
      await new PendingPublicationStore({
        get: async () => row,
        set: async () => {},
      }).read();
    } catch (error) {
      warnings.push(`pending publication dropped: ${errorText(error)}`);
      delete staged.publication;
    }
  }
  await db.close();
  return status;
}

function inviteRows(
  entries: [string, LegacyInviteEntry | null | undefined][],
  warnings: string[],
): InviteRow[] {
  const rows = new Map<string, InviteRow>();
  for (const [key, entry] of entries) {
    if (key !== "__seen" || entry?.type !== "seen") continue;
    if (!Array.isArray(entry.ids)) {
      warnings.push("invites: malformed seen set");
      continue;
    }
    for (const id of entry.ids)
      if (typeof id === "string")
        rows.set(id, { id, state: "seen", receivedAt: 0 });
  }
  for (const [key, entry] of entries) {
    if (entry?.type === "received" && key.startsWith("received:")) {
      const giftwrap = entry.giftwrap;
      if (
        !giftwrap ||
        giftwrap.kind !== 1059 ||
        typeof giftwrap.id !== "string"
      )
        warnings.push(`invites: malformed ${key}`);
      else
        rows.set(giftwrap.id, {
          id: giftwrap.id,
          state: "received",
          receivedAt: giftwrap.created_at,
          giftwrap,
        });
    } else if (entry?.type === "unread" && key.startsWith("unread:")) {
      const rumor = entry.rumor;
      if (!isRumor(rumor)) warnings.push(`invites: malformed ${key}`);
      else
        rows.set(rumor.id, {
          id: rumor.id,
          state: "unread",
          rumorId: rumor.id,
          receivedAt: rumor.created_at,
          rumor,
        });
    }
  }
  return [...rows.values()];
}

/** Canonical encoding of stored ClientState bytes, or undefined if unreadable. */
function canonicalState(bytes: Uint8Array | undefined): string | undefined {
  if (!bytes) return undefined;
  try {
    return bytesToHex(serializeClientState(deserializeClientState(bytes)));
  } catch {
    return undefined;
  }
}

/**
 * Why an overwrite must not replace a group the target already holds, or
 * undefined when it is safe. Once a client has used a migrated group, its MLS
 * state has moved on (new epochs, advanced message ratchets); writing the
 * v0.9 state back would roll it back, and the next message sent would reuse
 * an already-used message key. A group left, removed or disbanded in the
 * target must not be revived either.
 */
function overwriteRefusal(
  registration: GroupRow | undefined,
  record: GroupRecord,
  staged: StagedGroup,
): string | undefined {
  if (registration && registration.status !== "active")
    return `not overwritten: the target marks the group as ${registration.status}`;
  if (record.state === undefined) return undefined;
  const current = canonicalState(record.state);
  if (current === undefined || current !== canonicalState(staged.record.state))
    return "not overwritten: the group's state in the target has changed since it was migrated (a client has used it), and replacing it would roll its MLS state back";
  return undefined;
}

/**
 * Copies a v0.9 account into a v0.10 {@link MarmotDatabase}: every group
 * (MLS state, fork history, disband and removal records, pending
 * publication, replay and convergence ledgers, backfill cursors, delivery
 * evidence and messages), key packages and invites.
 *
 * Groups already present in the target (including ones only registered, such
 * as a group left in v0.10) are skipped unless `options.overwrite` is set, so
 * an interrupted migration can be re-run. Each group's data commits on its
 * own. An overwrite requires transactional `GroupTransaction.clear` support,
 * preserves the previous data on failure, and never replaces a group whose
 * MLS state in the target differs from the source or that the target marks
 * as left, removed or disbanded.
 *
 * Run it once, before any `MarmotClient` opens the target database. A later
 * run cannot tell a group, key package or invite the client deleted from one
 * that was never migrated, and copies it again.
 */
export async function migrateV09Database(
  source: V09Stores,
  target: MarmotDatabase,
  options: V09MigrationOptions = {},
): Promise<V09MigrationReport> {
  const report: V09MigrationReport = {
    dryRun: options.dryRun === true,
    groups: [],
    keyPackages: { migrated: 0, skipped: 0 },
    invites: { migrated: 0, skipped: 0 },
    warnings: [],
  };

  const ids = await listGroupIds(source);
  // Opening a group database creates it on some adapters (IndexedDB), so a
  // dry run or a failed group would leave an empty one behind. When the
  // adapter can list its databases, open only the ones that exist.
  const existingDatabases = await target.groups.list?.().catch(() => undefined);
  for (const [index, gid] of ids.entries()) {
    options.onProgress?.({
      kind: "group",
      groupId: gid,
      index,
      total: ids.length,
    });
    const warnings: string[] = [];
    const entry: V09GroupReport = {
      groupId: gid,
      status: "failed",
      warnings,
      counts: {
        historyNodes: 0,
        messages: 0,
        deliveries: 0,
        wrappers: 0,
        effects: 0,
        backfill: 0,
      },
    };
    report.groups.push(entry);

    let targetRecord: GroupRecord = {};
    if (!existingDatabases || existingDatabases.includes(gid)) {
      const existing = await target.groups.open(gid);
      try {
        targetRecord = await existing.group();
      } finally {
        await existing.close();
      }
    }
    const registration = await target.account.groups.get(gid);
    // A registration alone counts: a group left in v0.10 keeps only its row.
    const present =
      registration !== undefined ||
      targetRecord.state !== undefined ||
      targetRecord.disbandTombstone !== undefined;
    if (present && !options.overwrite) {
      entry.status = "skipped";
      continue;
    }
    let staged: StagedGroup;
    try {
      staged = await convertGroup(source, gid, options, warnings);
    } catch (error) {
      warnings.unshift(errorText(error));
      continue;
    }
    if (present) {
      const refusal = overwriteRefusal(registration, targetRecord, staged);
      if (refusal) {
        warnings.unshift(refusal);
        entry.status = "skipped";
        continue;
      }
    }
    const status = await validateGroup(gid, staged, warnings);
    entry.counts = {
      historyNodes: staged.history.length,
      messages: staged.messages.length,
      deliveries: staged.deliveries.length,
      wrappers: staged.wrappers.length,
      effects: staged.effects.length,
      backfill: staged.backfill.length,
    };
    if (!options.dryRun) {
      // Like a join, register a new group with an intent that lets the client
      // reconcile a restart before or after the group transaction commits.
      const intentId = `join:${gid}`;
      const previous = await target.account.transaction(async (tx) => {
        const registration = await tx.groups.get(gid);
        if (!registration) await tx.groups.put({ id: gid, status: "active" });
        await tx.intents.put({ id: intentId, kind: "join", groupId: gid });
        return registration;
      });
      let db: MarmotGroupDatabase | undefined;
      try {
        db = await target.groups.open(gid);
        await db.transaction(async (tx) => {
          if (present) {
            if (!tx.clear)
              throw new Error(
                "the database does not support atomic group overwrite",
              );
            await tx.clear();
          }
          await writeGroup(tx, staged);
        });
      } catch (error) {
        warnings.unshift(`write failed: ${errorText(error)}`);
        await target.account.transaction(async (tx) => {
          if (!previous) await tx.groups.delete(gid);
          await tx.intents.delete(intentId);
        });
        continue;
      } finally {
        await db?.close();
      }
      await target.account.transaction(async (tx) => {
        if (previous && previous.status !== "active")
          await tx.groups.put({ id: gid, status: "active" });
        await tx.intents.delete(intentId);
      });
    }
    entry.status = status;
  }

  options.onProgress?.({ kind: "account" });
  const keyPackages: KeyPackageRow[] = [];
  for (const key of source.keyPackageStore
    ? await source.keyPackageStore.keys()
    : []) {
    try {
      const stored = await source.keyPackageStore!.getItem(key);
      if (!stored) continue;
      if (!(stored.keyPackageRef instanceof Uint8Array))
        throw new Error("keyPackageRef is not a Uint8Array");
      keyPackages.push(keyPackageRow(bytesToHex(stored.keyPackageRef), stored));
    } catch (error) {
      report.warnings.push(`key package ${key}: ${errorText(error)}`);
    }
  }
  const inviteEntries: [string, LegacyInviteEntry | null | undefined][] = [];
  for (const key of source.inviteStore ? await source.inviteStore.keys() : [])
    inviteEntries.push([key, await source.inviteStore!.getItem(key)]);
  const invites = inviteRows(inviteEntries, report.warnings);

  const account = async (tx: AccountTransaction | undefined) => {
    const reader = tx ?? target.account;
    for (const row of keyPackages) {
      if (!options.overwrite && (await reader.keyPackages.get(row.ref))) {
        report.keyPackages.skipped++;
        continue;
      }
      await tx?.keyPackages.put(row);
      report.keyPackages.migrated++;
    }
    for (const row of invites) {
      if (!options.overwrite && (await reader.invites.get(row.id))) {
        report.invites.skipped++;
        continue;
      }
      await tx?.invites.put(row);
      report.invites.migrated++;
    }
  };
  if (options.dryRun) await account(undefined);
  else await target.account.transaction((tx) => account(tx));
  return report;
}
