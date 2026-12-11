/**
 * Decoders for the record formats marmot-ts v0.9 wrote into its key-value
 * stores, each mapped to the v0.10 database row that replaced it. Ported from
 * the v0.9.0 sources; every decoder throws on a malformed record so the
 * caller can skip it and report a warning.
 *
 * @module
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import type { NostrEvent } from "applesauce-core/helpers/event";

import { backfillRelayKey } from "../../client/storage/backfill-cursor.js";
import type {
  BackfillRow,
  DeliveryRow,
  DisbandCandidateRow,
  DisbandConvergenceRecord,
  DisbandRequestRecord,
  DisbandTombstoneRecord,
  EffectRow,
  HistoryNodeRow,
  OwnCommitStampRecord,
  PublicationRow,
  RemovalRecord,
  StateNotificationRecord,
  WrapperRow,
} from "../../client/storage/database/types.js";
import { BinaryReader } from "../../core/binary.js";
import { decodeOwnCommitRecord } from "../../engine/own-commit-stamp.js";

const HEX = /^(?:[0-9a-f]{2})*$/;
const HEX_32 = /^[0-9a-f]{64}$/;
const utf8 = new TextDecoder("utf-8", { fatal: true });

const safeEpoch = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

function fail(what: string): never {
  throw new Error(`Invalid v0.9 ${what} record`);
}

function hex(value: unknown, what: string): string {
  if (typeof value !== "string" || !HEX.test(value)) fail(what);
  return value;
}

function hex32(value: unknown, what: string): string {
  if (typeof value !== "string" || !HEX_32.test(value)) fail(what);
  return value;
}

/** Parses a UTF-8 JSON record. */
export function parseJsonRecord(bytes: Uint8Array, what: string): any {
  if (!(bytes instanceof Uint8Array)) fail(what);
  let value: unknown;
  try {
    value = JSON.parse(utf8.decode(bytes));
  } catch {
    fail(what);
  }
  if (!value || typeof value !== "object") fail(what);
  return value;
}

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

/** v0.9 store keys of one group (`gid` is the lowercase hex MLS group id). */
export const legacyKeys = {
  disbandRequest: (gid: string) => `${gid}/disband/request`,
  disbandConvergence: (gid: string) => `${gid}/disband/convergence`,
  disbandTerminal: (gid: string) => `${gid}/disband/terminal`,
  disbandIntent: (gid: string) => `${gid}/disband/intent/v1`,
  disbandRegistryState: (gid: string) => `${gid}/disband/registry-state`,
  removal: (gid: string) => `${gid}/removal-attribution/v1`,
  removed: (gid: string) => `${gid}/removed`,
  delivered: (gid: string) => `${gid}/delivered-payloads/v1`,
  wrapperPrefix: (gid: string) => `${gid}/ingest/wrapper/v1/`,
  effectPrefix: (gid: string) => `${gid}/ingest/effect/v1/`,
  backfillCursorPrefix: (gid: string) => `${gid}/ingest/backfill-cursor/v1/`,
  backfillProgressPrefix: (gid: string) =>
    `${gid}/ingest/backfill-progress/v1/`,
  publication: (gid: string) => `${gid}/pending-publication/v1`,
  treeMeta: (gid: string) => `${gid}/meta`,
  treeEdge: (gid: string, tag: string) => `${gid}/edge/${tag}`,
  treeState: (gid: string, tag: string) => `${gid}/state/${tag}`,
  treeCommit: (gid: string, tag: string) => `${gid}/commit/${tag}`,
};

// ---------------------------------------------------------------------------
// Lifecycle records
// ---------------------------------------------------------------------------

/** `<gid>/disband/request` → `GroupRecord.disbandRequest`. */
export function decodeDisbandRequest(bytes: Uint8Array): DisbandRequestRecord {
  const v = parseJsonRecord(bytes, "disband request");
  if (v.version !== 1 || !safeEpoch(v.requestedAtMs)) fail("disband request");
  if (v.status === "pending") {
    if (v.lastPreparedEpoch !== null && !safeEpoch(v.lastPreparedEpoch))
      fail("disband request");
    return {
      status: "pending",
      requestedAtMs: v.requestedAtMs,
      lastPreparedEpoch: v.lastPreparedEpoch,
    };
  }
  if (
    v.status === "failed" &&
    (v.reason === "NoLongerMember" || v.reason === "NoLongerAdmin")
  )
    return {
      status: "failed",
      reason: v.reason,
      requestedAtMs: v.requestedAtMs,
      lastPreparedEpoch: null,
    };
  fail("disband request");
}

/** `<gid>/disband/convergence` → the pass record plus its candidate rows. */
export function decodeDisbandConvergence(bytes: Uint8Array): {
  pass: DisbandConvergenceRecord;
  candidates: DisbandCandidateRow[];
} {
  const v = parseJsonRecord(bytes, "disband convergence");
  const numbers = [
    "generation",
    "baseEpoch",
    "openedAtWallMs",
    "deadlineWallMs",
    "lastRelevantInputWallMs",
  ] as const;
  if (
    v.version !== 1 ||
    numbers.some((field) => !safeEpoch(v[field])) ||
    !Array.isArray(v.candidates)
  )
    fail("disband convergence");
  return {
    pass: {
      generation: v.generation,
      baseEpoch: v.baseEpoch,
      openedAtWallMs: v.openedAtWallMs,
      deadlineWallMs: v.deadlineWallMs,
      lastRelevantInputWallMs: v.lastRelevantInputWallMs,
    },
    candidates: v.candidates.map((c: any): DisbandCandidateRow => {
      if (!c || typeof c !== "object" || !safeEpoch(c.sourceEpoch))
        fail("disband candidate");
      return {
        commitDigest: hex32(c.commitDigest, "disband candidate"),
        actorPubkey: hex32(c.actorPubkey, "disband candidate"),
        sourceEpoch: c.sourceEpoch,
        parentTag: hex(c.parentTag, "disband candidate"),
        childTag: hex(c.childTag, "disband candidate"),
        commitMessage: hexToBytes(hex(c.commitMessage, "disband candidate")),
        resultingState: hexToBytes(hex(c.resultingState, "disband candidate")),
      };
    }),
  };
}

function tombstoneFromJson(
  v: any,
  gid: string,
): DisbandTombstoneRecord & { groupId: string } {
  if (
    !v ||
    v.version !== 1 ||
    v.groupId !== gid ||
    !safeEpoch(v.selectedEpoch) ||
    (v.notificationState !== "pending" && v.notificationState !== "delivered")
  )
    fail("disband tombstone");
  return {
    groupId: v.groupId,
    selectedEpoch: v.selectedEpoch,
    commitDigest: hex32(v.commitDigest, "disband tombstone"),
    actorPubkey: hex32(v.actorPubkey, "disband tombstone"),
    notificationState: v.notificationState,
  };
}

/** `<gid>/disband/terminal` → `GroupRecord.disbandTombstone`. */
export function decodeDisbandTombstone(
  bytes: Uint8Array,
  gid: string,
): DisbandTombstoneRecord {
  const { groupId: _groupId, ...tombstone } = tombstoneFromJson(
    parseJsonRecord(bytes, "disband tombstone"),
    gid,
  );
  return tombstone;
}

/** `<gid>/disband/intent/v1` → tombstone plus scrubbed registry state. */
export function decodeDisbandIntent(
  bytes: Uint8Array,
  gid: string,
): { tombstone: DisbandTombstoneRecord; registryState: Uint8Array } {
  const v = parseJsonRecord(bytes, "disband intent");
  if (v.version !== 1) fail("disband intent");
  const { groupId: _groupId, ...tombstone } = tombstoneFromJson(
    v.tombstone,
    gid,
  );
  return {
    tombstone,
    registryState: hexToBytes(hex(v.registryState, "disband intent")),
  };
}

/** `<gid>/removal-attribution/v1` → `GroupRecord.removal` (format unchanged). */
export function decodeRemoval(bytes: Uint8Array, gid: string): RemovalRecord {
  const v = parseJsonRecord(bytes, "removal attribution");
  if (
    (v.version !== 1 && v.version !== 2) ||
    v.groupId !== gid ||
    !safeEpoch(v.parentEpoch) ||
    !safeEpoch(v.localLeaf) ||
    (v.notificationState !== "pending" && v.notificationState !== "delivered")
  )
    fail("removal attribution");
  const record: RemovalRecord = {
    version: v.version,
    removalDigest: hex32(v.removalDigest, "removal attribution"),
    parentTag: hex(v.parentTag, "removal attribution"),
    parentEpoch: v.parentEpoch,
    groupId: v.groupId,
    localIdentity: hex32(v.localIdentity, "removal attribution"),
    localLeaf: v.localLeaf,
    notificationState: v.notificationState,
  };
  if (v.removingCommitter !== undefined) {
    if (
      typeof v.removingCommitter !== "string" ||
      !/^([0-9a-f]{64})?$/.test(v.removingCommitter)
    )
      fail("removal attribution");
    record.removingCommitter = v.removingCommitter;
  }
  if (v.removingPriority !== undefined) {
    if (
      v.removingPriority !== "privileged" &&
      v.removingPriority !== "ordinary"
    )
      fail("removal attribution");
    record.removingPriority = v.removingPriority;
  }
  if (v.recoveryPending !== undefined) {
    const p = v.recoveryPending;
    if (
      !p ||
      p.removalDigest !== record.removalDigest ||
      p.parentTag !== record.parentTag
    )
      fail("removal attribution");
    record.recoveryPending = {
      removalDigest: p.removalDigest,
      parentTag: p.parentTag,
      selectedTip: hex(p.selectedTip, "removal attribution"),
    };
  }
  return record;
}

// ---------------------------------------------------------------------------
// Fork history tree
// ---------------------------------------------------------------------------

/** The decoded meta record of a v0.9 history tree. */
export interface LegacyTreeMeta {
  rootTag: string;
  /** Retained members (meta v2); `undefined` means every stored edge (meta v1). */
  members?: string[];
  /** Pending snapshot rewrites that take precedence over `state/` keys (meta v2). */
  projections: Record<string, string>;
}

/** Decodes `<gid>/meta` (v1: root tag; v2: JSON retention checkpoint). */
export function decodeTreeMeta(bytes: Uint8Array): LegacyTreeMeta | undefined {
  if (!(bytes instanceof Uint8Array) || !bytes.length) fail("history meta");
  if (bytes[0] === 2) {
    const c = parseJsonRecord(bytes.subarray(1), "history checkpoint");
    if (
      c.version !== 2 ||
      typeof c.rootTag !== "string" ||
      !HEX.test(c.rootTag) ||
      !Array.isArray(c.members) ||
      !c.members.every((tag: unknown) => typeof tag === "string") ||
      !c.members.includes(c.rootTag) ||
      (c.projections !== undefined &&
        (typeof c.projections !== "object" || Array.isArray(c.projections)))
    )
      fail("history checkpoint");
    return {
      rootTag: c.rootTag,
      members: c.members,
      projections: c.projections ?? {},
    };
  }
  const reader = new BinaryReader(bytes);
  if (reader.uint8() !== 1) fail("history meta");
  const root = reader.opaque();
  reader.end();
  return root.length
    ? { rootTag: bytesToHex(root), projections: {} }
    : undefined;
}

/** Decodes `<gid>/edge/<tag>` into a v0.10 history node row. */
export function decodeTreeEdge(tag: string, bytes: Uint8Array): HistoryNodeRow {
  if (!(bytes instanceof Uint8Array)) fail("history edge");
  const reader = new BinaryReader(bytes);
  if (reader.uint8() !== 1) fail("history edge");
  const row: HistoryNodeRow = { tag, epoch: reader.varint() };
  const parent = reader.opaque();
  if (parent.length) {
    row.parentTag = bytesToHex(parent);
    const digest = reader.opaque();
    if (digest.length !== 32) fail("history edge");
    row.commitDigest = bytesToHex(digest);
    if (reader.uint8()) row.senderLeafIndex = reader.varint();
  }
  reader.end();
  return row;
}

/** Splits a v0.9 commit record (bare MLS bytes or an OCST record). */
export function decodeTreeCommit(bytes: Uint8Array): {
  commit: Uint8Array;
  ownCommitStamp?: OwnCommitStampRecord;
} {
  const decoded = decodeOwnCommitRecord(bytes);
  if (decoded.kind === "legacy") return { commit: decoded.wireBytes };
  return {
    commit: decoded.wireBytes,
    ownCommitStamp: {
      committer: decoded.stamp.committer,
      priority: decoded.stamp.priority,
      consumedProposalRefs: decoded.stamp.consumedProposalRefs
        .map(bytesToHex)
        .sort(),
    },
  };
}

// ---------------------------------------------------------------------------
// Ingest ledgers
// ---------------------------------------------------------------------------

const outcomeValid = (outcome: unknown): outcome is WrapperRow["outcome"] =>
  outcome === "accepted" || outcome === "stale" || outcome === "invalidated";

/**
 * Decodes `<gid>/ingest/wrapper/v1/<id>`. Returns `undefined` for records that
 * never reached a terminal outcome (v2/v3 `prepared`, v3 `applied`): v0.9
 * would have reprocessed those wrappers too. Records without an epoch
 * (v1–v3) take `fallbackEpoch`, the group's current epoch, so they are kept
 * until retention passes it.
 */
export function decodeWrapper(
  id: string,
  bytes: Uint8Array,
  fallbackEpoch: number,
): WrapperRow | undefined {
  const v = parseJsonRecord(bytes, "wrapper");
  if (!HEX_32.test(id)) fail("wrapper");
  let epoch = fallbackEpoch;
  if (v.version === 1) {
    if (!outcomeValid(v.outcome)) fail("wrapper");
  } else if (v.version === 2 || v.version === 3) {
    if (v.state !== "terminal") return undefined;
    if (!outcomeValid(v.outcome)) fail("wrapper");
  } else if (v.version === 4) {
    if (v.state !== "terminal" || !outcomeValid(v.outcome)) fail("wrapper");
    const coordinate = v.sourceEpoch ?? v.completedAtEpoch;
    if (!safeEpoch(coordinate)) fail("wrapper");
    epoch = coordinate;
  } else fail("wrapper");
  return { id, epoch, outcome: v.outcome };
}

const NOTIFICATION_KINDS = new Set([
  "epochAdvanced",
  "memberAdded",
  "memberRemoved",
  "componentChanged",
  "selfRemoved",
  "branchRecovered",
]);

/**
 * Decodes `<gid>/ingest/effect/v1/<digest>`. A v1 `active` verdict recorded
 * nothing to replay and is dropped; a v1 `withdrawn` verdict becomes an
 * observed withdrawal (its fork epoch was never recorded, so `0` stands in;
 * observed rows never use it).
 */
export function decodeEffect(
  digest: string,
  bytes: Uint8Array,
): EffectRow | undefined {
  const v = parseJsonRecord(bytes, "convergence effect");
  if (!HEX_32.test(digest)) fail("convergence effect");
  if (v.version === 1) {
    if (v.state === "active") return undefined;
    if (v.state !== "withdrawn") fail("convergence effect");
    return {
      digest,
      state: "observed",
      direction: "withdrawal",
      forkEpoch: 0,
      notifications: [],
    };
  }
  if (
    (v.version !== 2 && v.version !== 3) ||
    (v.state !== "pending" && v.state !== "observed") ||
    (v.direction !== "withdrawal" && v.direction !== "adoption") ||
    (v.forkEpoch !== undefined && !safeEpoch(v.forkEpoch)) ||
    (v.direction === "withdrawal" && !safeEpoch(v.forkEpoch)) ||
    (v.producingEpoch !== undefined && !safeEpoch(v.producingEpoch)) ||
    (v.version === 3 && v.producingDigest !== digest) ||
    !Array.isArray(v.notifications) ||
    !v.notifications.every(
      (n: any) =>
        n &&
        NOTIFICATION_KINDS.has(n.kind) &&
        typeof n.commitDigest === "string" &&
        HEX_32.test(n.commitDigest),
    )
  )
    fail("convergence effect");
  const row: EffectRow = {
    digest,
    state: v.state,
    direction: v.direction,
    notifications: v.notifications as StateNotificationRecord[],
  };
  if (v.forkEpoch !== undefined) row.forkEpoch = v.forkEpoch;
  if (v.producingEpoch !== undefined) row.producingEpoch = v.producingEpoch;
  return row;
}

/** v0.9 keyed backfill records by the SHA-256 of the normalized relay URL. */
export function legacyRelayHash(relay: string): string {
  return bytesToHex(sha256(utf8ToBytes(backfillRelayKey(relay))));
}

/** Decodes a backfill cursor: `0x01 || uint32be(created_at)`. */
export function decodeBackfillCursor(bytes: Uint8Array): number {
  if (!(bytes instanceof Uint8Array) || bytes.length !== 5 || bytes[0] !== 1)
    fail("backfill cursor");
  return new DataView(bytes.buffer, bytes.byteOffset, 5).getUint32(1);
}

/** Decodes backfill progress: `0x01 || uint32be(from) || uint32be(to)`. */
export function decodeBackfillProgress(
  bytes: Uint8Array,
): NonNullable<BackfillRow["progress"]> {
  if (!(bytes instanceof Uint8Array) || bytes.length !== 9 || bytes[0] !== 1)
    fail("backfill progress");
  const view = new DataView(bytes.buffer, bytes.byteOffset, 9);
  const progress = { from: view.getUint32(1), to: view.getUint32(5) };
  if (progress.from > progress.to) fail("backfill progress");
  return progress;
}

// ---------------------------------------------------------------------------
// Delivered payloads and pending publication
// ---------------------------------------------------------------------------

/** One delivered payload as v0.9 encoded it (bytes as hex). */
export interface LegacyDelivery {
  epoch: number;
  stateTag: string;
  envelope: NostrEvent;
  transportId: string;
  rumorId: string;
  message: string;
  payload: string;
  commitDigest?: string;
}

/**
 * Decodes `<gid>/delivered-payloads/v1` into delivery rows carrying
 * re-adoption evidence, plus the payloads still awaiting retraction.
 */
export function decodeDelivered(bytes: Uint8Array): {
  deliveries: DeliveryRow[];
  pendingRetractions: LegacyDelivery[];
} {
  const v = parseJsonRecord(bytes, "delivered payloads");
  if (v.version !== 1 || !Array.isArray(v.entries) || !Array.isArray(v.pending))
    fail("delivered payloads");
  const check = (entry: any): LegacyDelivery => {
    if (
      !entry ||
      !safeEpoch(entry.epoch) ||
      typeof entry.stateTag !== "string" ||
      !entry.envelope ||
      typeof entry.envelope !== "object"
    )
      fail("delivered payload");
    hex32(entry.transportId, "delivered payload");
    hex32(entry.rumorId, "delivered payload");
    hex(entry.message, "delivered payload");
    hex(entry.payload, "delivered payload");
    if (entry.commitDigest !== undefined && entry.commitDigest !== null)
      hex(entry.commitDigest, "delivered payload");
    return entry;
  };
  return {
    deliveries: v.entries.map((raw: unknown): DeliveryRow => {
      const entry = check(raw);
      return {
        id: `${entry.stateTag}:${entry.transportId}`,
        rumorId: entry.rumorId,
        stateTag: entry.stateTag,
        epoch: entry.epoch,
        transportId: entry.transportId,
        createdAt: entry.envelope.created_at,
        evidence: {
          envelope: entry.envelope,
          message: hexToBytes(entry.message),
          payload: hexToBytes(entry.payload),
          ...(entry.commitDigest ? { commitDigest: entry.commitDigest } : {}),
        },
      };
    }),
    pendingRetractions: v.pending.map(check),
  };
}

/** JSON reviver for v0.9 pending publications (`{ "$bytes": hex }`). */
function bytesReviver(_key: string, item: any): unknown {
  return item &&
    typeof item === "object" &&
    Object.keys(item).length === 1 &&
    typeof item.$bytes === "string"
    ? hexToBytes(hex(item.$bytes, "pending publication"))
    : item;
}

/** Decodes `<gid>/pending-publication/v1` into the v0.10 publication row. */
export function decodePublication(bytes: Uint8Array): PublicationRow {
  if (!(bytes instanceof Uint8Array)) fail("pending publication");
  let v: any;
  try {
    v = JSON.parse(utf8.decode(bytes), bytesReviver);
  } catch {
    fail("pending publication");
  }
  const work = v?.work;
  const pending = work?.pending;
  if (
    v?.version !== 1 ||
    (work.kind !== "groupEvolution" && work.kind !== "selfUpdate") ||
    !pending ||
    (pending.kind !== "commit" && pending.kind !== "selfUpdate") ||
    !(pending.parentState instanceof Uint8Array) ||
    !(pending.newState instanceof Uint8Array) ||
    !(pending.commitMessage instanceof Uint8Array) ||
    !work.envelope ||
    !Array.isArray(v.relays) ||
    typeof v.acknowledged !== "boolean"
  )
    fail("pending publication");
  const row: PublicationRow = {
    kind: work.kind,
    envelope: work.envelope,
    pendingKind: pending.kind,
    parentState: pending.parentState,
    newState: pending.newState,
    commitMessage: pending.commitMessage,
    relays: [...v.relays],
    acknowledged: v.acknowledged,
  };
  const stamp = pending.ownCommitStamp;
  if (stamp) {
    if (
      typeof stamp.committer !== "string" ||
      (stamp.priority !== "privileged" && stamp.priority !== "ordinary") ||
      !Array.isArray(stamp.consumedProposalRefs) ||
      !stamp.consumedProposalRefs.every(
        (ref: unknown) => ref instanceof Uint8Array,
      )
    )
      fail("pending publication");
    row.ownCommitStamp = {
      committer: stamp.committer,
      priority: stamp.priority,
      consumedProposalRefs: stamp.consumedProposalRefs
        .map((ref: Uint8Array) => bytesToHex(ref))
        .sort(),
    };
  }
  const evidence = pending.terminalEvidence;
  if (evidence) {
    if (
      !(evidence.commitDigest instanceof Uint8Array) ||
      evidence.terminalOutcome !== "disbanded"
    )
      fail("pending publication");
    row.terminalEvidence = {
      commitDigest: bytesToHex(evidence.commitDigest),
      actorPubkey: evidence.actorPubkey,
      sourceEpoch: evidence.sourceEpoch,
      parentTag: evidence.parentTag,
      terminalOutcome: "disbanded",
    };
  }
  if (work.kind === "groupEvolution") {
    if (work.welcome instanceof Uint8Array) row.welcome = work.welcome;
    if (typeof work.actorPubkey === "string")
      row.actorPubkey = work.actorPubkey;
    if (Array.isArray(work.welcomeRecipients))
      row.welcomeRecipients = work.welcomeRecipients.map((recipient: any) => ({
        pubkey: recipient.pubkey,
        keyPackageEventId: recipient.keyPackageEventId,
        keyPackageEvent: recipient.keyPackageEvent,
      }));
  }
  if (v.response && typeof v.response === "object")
    row.response = { ...v.response };
  return row;
}
