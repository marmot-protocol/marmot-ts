/** @module @category Engine */
import { parseMediaImetaTag } from "../core/media/imeta.js";
import { getEncryptedMediaPolicy } from "../core/components/dictionary.js";
import {
  mediaSourceStateToken,
  StaleMediaPreparationError,
} from "../core/media/source-state.js";

import { completeSettledRetentionOwner } from "./settled-retention-owner.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { Debugger } from "debug";
import {
  appDataDictionaryExtensionType,
  appDataUpdateProposalType,
  CiphersuiteImpl,
  ClientState,
  contentTypes,
  createApplicationMessage,
  createCommit,
  decode,
  CreateCommitOptions,
  createProposal,
  defaultProposalTypes,
  encode,
  getCredentialFromLeafIndex,
  type IncomingMessageCallback,
  isSelfRemoveProposal,
  type LeafIndex,
  type MlsFramedMessage,
  type MlsMessage,
  mlsMessageEncoder,
  mlsMessageDecoder,
  nodeTypes,
  processMessage,
  type ProcessMessageResult,
  Proposal,
  proposalOrRefTypes,
  type ProposalWithSender,
  wireformats,
} from "ts-mls";

import { marmotAuthService } from "../core/auth-service.js";
import { deserializeApplicationData } from "../core/application-rumor.js";
import { defaultMarmotClientConfig } from "../core/client-config.js";
import { getMarmotGroupView } from "../core/client-state.js";
import { membersLackingProposalSupport } from "../core/capabilities.js";
import {
  deserializeClientState,
  serializeClientState,
} from "../core/client-state.js";
import { decideCommitAuthorization } from "../core/commit-authorization.js";
import { encodeAdminPolicyV1 } from "../core/components/admin-policy.js";
import { encodeComponentsList } from "../core/components/app-components-list.js";
import { encodeGroupLifecycleV1 } from "../core/components/group-lifecycle.js";
import {
  getAdminPolicy,
  getAppComponents,
  getGroupLifecycle,
} from "../core/components/dictionary.js";
import {
  type CommitIntegrityViolation,
  type CommitLegalityOutcome,
  validateAddProposalAccountIdentityProofs,
  validateCommitLegality,
  validateUpdateProposalAccountIdentityProofs,
} from "../core/components/integrity.js";
import {
  getGroupProfileSupport,
  validateKeyPackageAccountIdentityProof,
  type AccountIdentityProofRejectReason,
  type GroupProfileSupport,
} from "../core/components/account-identity-proof.js";
import {
  APP_COMPONENTS_COMPONENT_ID,
  GROUP_ADMIN_POLICY_COMPONENT_ID,
  GROUP_LIFECYCLE_COMPONENT_ID,
} from "../core/components/ids.js";
import { getCredentialPubkey } from "../core/credential.js";
import {
  getGroupMemberPubkeys,
  getPubkeyLeafNodeIndexes,
} from "../core/group-members.js";
import { decideAutoCommit } from "./auto-committer.js";
import {
  type ConvergenceStatus,
  convergenceStatuses,
  deriveConvergenceStatus,
} from "../core/convergence-status.js";
import {
  type AppWitness,
  type BranchCandidate,
  commitDigest,
  commitOrderingPriority,
  type ConvergencePolicy,
  DEFAULT_CONVERGENCE_POLICY,
  isWitnessEligible,
  normalizeConvergencePolicy,
  selectCanonicalBranch,
  validateConvergencePolicy,
} from "../core/convergence.js";
import {
  canTransitionLifecycle,
  type GroupLifecycleState,
  groupLifecycleStates,
  mayApplyRetainedInbound,
  mayPrepareLocalCommit,
  transitionLifecycle,
} from "../core/group-lifecycle.js";
import {
  auditEpochStateName,
  createAuditEmitter,
  digestString,
  errorDetail,
  messageArtifactKindFromNostrKind,
  type AuditContextOptions,
  type AuditEmitter,
  type AuditEventKind,
  type AuditSink,
  type AuditTransportWireEnvelope,
} from "../audit/index.js";
import {
  framedCommitProposals,
  framedCommitProposalsWithSender,
  framedContentType,
  framedEpoch,
} from "./wire-format.js";
import {
  validateGroupImageLegality,
  validateGroupImageProposals,
} from "../core/components/image-validation.js";
import { logger } from "../utils/debug.js";
import {
  createAdminCommitPolicyCallback,
  findProposalSenderViolation,
  requiredComponentIdsOf,
  validatePreApplyProposals,
  withCapturedProposals,
  resolveCapturedCommitLegality,
} from "./admin-policy.js";
import { DeliveredPayloadLedger } from "./delivered-payloads.js";
import { expirationIsDue, messageExpiration } from "./message-expiration.js";
import {
  type ChainLink,
  collectWitnessesAt,
  ForkRecovery,
  buildRemovalBranchSet,
  treeTipCommitter,
  type RemovalAttribution,
  type RemovalRecovery,
  resolveCandidateParent,
  type ForkResolution,
} from "./fork-recovery.js";
import { GroupHistoryTree } from "./history-tree.js";
import type {
  HistoryRetentionPin,
  HistoryRetentionOptions,
  HistoryRetentionPlan,
} from "./retention.js";
import { retentionFloor, projectHistoricalReceivers } from "./retention.js";
import { buildTreeBranchSet, type TreeBranchSet } from "./tree-convergence.js";
import { IngestionPool, type IngestionPoolOptions } from "./ingestion-pool.js";
import { contentDedupId } from "./message-dedup.js";
import { rejectPublicationPreparation } from "./publication-preparation.js";
import { isAppPayloadExpired } from "../core/retained-history.js";
import {
  deriveStateNotifications,
  groupWithdrawnNotificationsByCommit,
  type StateNotification,
  StateNotificationLedger,
} from "./state-notifications.js";
import {
  type AppliedForkResolution,
  type IngestContext,
  ingestEnvelopes,
  isAuthenticApplicationMessage,
} from "./ingest.js";
import { ingestResultDisposition } from "./ingest-disposition.js";
import {
  RetainedHistoryStore,
  type RetainedAppliedLink,
} from "./retained-store.js";
import type {
  CommitOrderingPriority,
  OwnCommitConvergenceStamp,
} from "./own-commit-stamp.js";
import type {
  AutoCommitIngestResult,
  ConvergencePassState,
  DisbandCandidateEvidence,
  DispositionedIngestResult,
  GroupPeeler,
  IngestResult,
  PendingState,
  ProposalContext,
  CommitProposalInputs,
  SendIntent,
  SendResult,
} from "./types.js";
import { openConvergencePass, refreshConvergencePass } from "./types.js";
import {
  type DisbandRecordStore,
  validateDisbandConvergence,
  validateDisbandRequest,
  type DisbandRequest,
} from "./disband-request.js";

/**
 * Thrown by {@link MarmotGroupEngine.send} (`case "commit"`) when a removal
 * commit's auto-coupled admin-policy update would leave the resulting epoch
 * with no surviving admin account (D-07). Thrown BEFORE `createCommit` — no
 * proposal is staged and the lifecycle stays `Stable`. The message names only
 * the count of admins that would be orphaned, never pubkeys
 * (diagnostics-privacy rule, `foundation/errors.md`).
 *
 * @see refs/mdk/crates/cgka-engine/src/message_processor/send.rs `do_send_remove_members` `AdminDepletion` guard
 */
export class AdminDepletionError extends Error {
  constructor(orphanedAdminCount: number) {
    super(
      `This commit would remove the last member leaf of ${orphanedAdminCount} admin account(s), leaving the group with no admin. Refused before staging.`,
    );
    this.name = "AdminDepletionError";
  }
}

/**
 * Thrown when a locally-staged commit violates a Marmot component-integrity
 * rule. The structured violation is retained so callers can branch on its
 * stable reason without matching the human-readable diagnostic message.
 */
export class CommitLegalityError extends Error {
  constructor(readonly violation: CommitIntegrityViolation) {
    super(violation.detail);
    this.name = "CommitLegalityError";
  }
}

/**
 * Thrown before publishing a standalone proposal its sender is not authorized
 * to make (`app-components/admin-policy-v1.md`, `protocol-core/group-messaging.md`):
 * a non-admin's Add, Remove, Update, GroupContextExtensions or AppDataUpdate,
 * an admin's SelfRemove, or an unsupported proposal type. Every peer would
 * refuse it.
 */
export class ProposalAuthorizationError extends Error {
  constructor(readonly reason: string) {
    super(`Not authorized to send this proposal: ${reason}`);
    this.name = "ProposalAuthorizationError";
  }
}

/** Typed ordinary-outbound refusal while irreversible terminal intent is pending. */
export class DisbandingError extends Error {
  readonly reason = "disbanding" as const;

  constructor() {
    super(
      "Cannot send ordinary outbound work while group disbanding is pending.",
    );
    this.name = "DisbandingError";
  }
}

/**
 * Thrown by {@link MarmotGroupEngine.send} for EVERY outbound intent kind
 * (application message, proposal, commit, self-update) when the group's
 * canonical GroupContext no longer classifies as the current account identity
 * proof profile (D-11): a legacy group, a mixed legacy/current group, or a
 * group with no `0x8009` requirement at all. Such a group loads and stays
 * listable/`destroy()`-able (D-11), but this client never validated its
 * members under the current profile, so all traffic is refused rather than
 * exchanged. The message is pubkey-free (diagnostics-privacy rule,
 * `foundation/errors.md`).
 *
 * @see refs/marmot/app-components/account-identity-proof-v2.md "Migration from v1"
 */
export class UnsupportedGroupProfileError extends Error {
  readonly reason = "unsupported-profile" as const;

  constructor(readonly proofReason: AccountIdentityProofRejectReason) {
    super(
      "Cannot send: this group is outside the current account identity proof profile (0x8009).",
    );
    this.name = "UnsupportedGroupProfileError";
  }
}

/** An opaque handle returned by {@link ConvergenceScheduler.setTimer}. */
export type TimerHandle = unknown;

/**
 * Injectable timer used to fire the convergence settle-check once the quiescence
 * window elapses (B5). Defaults to `setTimeout`/`clearTimeout`; tests pass a
 * controllable fake so the settle moment is deterministic.
 */
export interface ConvergenceScheduler {
  setTimer(ms: number, cb: () => void): TimerHandle;
  clearTimer(handle: TimerHandle): void;
}

const DEFAULT_SCHEDULER: ConvergenceScheduler = {
  setTimer: (ms, cb) => setTimeout(cb, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export type MarmotGroupEngineOptions<TEnvelope> = {
  state: ClientState;
  ciphersuite: CiphersuiteImpl;
  peeler: GroupPeeler<TEnvelope>;
  onStateChanged?: (state: ClientState) => void;
  /** Lifecycle or derived convergence inputs changed; read current getters. */
  onChanged?: () => void;
  /** Synchronous terminal fence before exposing the selected state to observers. */
  onSelectedDisband?: (
    evidence: DisbandCandidateEvidence,
    state: ClientState,
  ) => void;
  /**
   * The bounded convergence window (canonical states + applied commits within
   * the rollback horizon), derived from the history tree on load. When omitted
   * it is seeded with only the current tip (no past-epoch rewind until new
   * commits accrue). Never persisted separately — the tree is the source.
   */
  retained?: RetainedHistoryStore;
  /**
   * A pre-populated full-fork history tree, rehydrated from persistence. When
   * omitted the tree is seeded with the current tip as its root and grows as
   * commits arrive.
   */
  historyTree?: GroupHistoryTree;
  /**
   * The signed convergence policy governing branch selection and the rollback
   * horizon (`maxRewindCommits`). Defaults to {@link DEFAULT_CONVERGENCE_POLICY}.
   * Keep that finite default for production. `Infinity` is an explicit
   * debugging/forensics choice that can retain unbounded fork evidence.
   * The horizon does not guarantee full-history tree pruning. Validated on construction.
   */
  convergencePolicy?: import("../core/convergence.js").CompatibleConvergencePolicy;
  /**
   * Tuning for the persistent ingestion pool — undecryptable events held and
   * retried as the history tree grows, instead of being dropped. Defaults to a
   * size- and epoch-age-bounded pool.
   */
  ingestionPool?: IngestionPoolOptions;
  /**
   * Injectable monotonic clock (ms) for bounded convergence passes. Defaults
   * to `performance.now()`; tests pass a fake clock for determinism.
   */
  now?: () => number;
  /**
   * Quiescence window (ms) before a convergence pass may be treated as settled
   * (`convergence.md` `settlementQuiescenceMs`). Defaults to the profile-1 value.
   */
  settlementQuiescenceMs?: number;
  /** Injectable timer for the settle-check; defaults to `setTimeout` (B5). */
  scheduler?: ConvergenceScheduler;
  /**
   * Called once the quiescence window elapses after convergence-relevant input,
   * so the owner can re-check {@link MarmotGroupEngine.convergenceStatus} and release any queued
   * outbound work (B5). The engine itself holds no outbound queue.
   */
  onSettleCheck?: () => void | Promise<void>;
  /** Optional forensic audit sink. Omitted by default; audit logging is app opt-in. */
  audit?: AuditSink;
  /** Required when `audit` is set; contains stable engine/account/session metadata. */
  auditContext?: AuditContextOptions;
  /** The group's durable store for lifecycle (disband) records. */
  storage?: DisbandRecordStore;
};

/**
 * Transport-agnostic MLS group state machine: ingest, send intents, fork
 * recovery, and publish-before-apply lifecycle for local commits.
 *
 * This class is a coordinator. The heavy concerns live in focused modules it
 * composes: retained history ({@link RetainedHistoryStore}), convergence fork
 * recovery ({@link ForkRecovery}), and the inbound pipeline ({@link
 * ingestEnvelopes}). The engine owns only the live state and lifecycle, the
 * send path, and the wiring between those modules — mirroring darkmatter's
 * `cgka-engine` split across `message_processor/{ingest,send,store}`,
 * `fork_recovery`, and `epoch_manager`.
 */
export class MarmotGroupEngine<TEnvelope> {
  readonly ciphersuite: CiphersuiteImpl;
  readonly peeler: GroupPeeler<TEnvelope>;

  #state: ClientState;
  /** Group lifecycle state (group-state.md); only `Stable` may prepare a commit. */
  #lifecycle: GroupLifecycleState = groupLifecycleStates.stable;
  /** Engine-mediated mutation history, including changes away and back. */
  #mutationRevision = 0n;
  #activeAdmissions = 0;
  #retentionLease: { done: Promise<void>; release: () => void } | undefined;
  readonly #pendingConfirmations = new Set<PendingState>();
  /**
   * Source (parent) epoch of a staged local commit awaiting publish
   * confirmation. Set on entering `PendingPublish`, cleared once the commit
   * merges or its publish is abandoned. Pinned against retained-history pruning
   * while set, so an unrelated inbound commit advancing the tip cannot drop the
   * state needed to apply the staged commit on confirmation (`retained-history.md`
   * "Pruning").
   */
  #stagedCommit:
    | {
        parentTag: string;
        sourceEpoch: number;
        childTag: string;
        contentId: string;
      }
    | undefined;

  /** Retained canonical states + applied commits for fork recovery. */
  readonly #retained: RetainedHistoryStore;
  /** Full-fork history tree: every observed state (canonical + every fork). */
  readonly #tree: GroupHistoryTree;
  /** The active convergence policy (branch selection + rollback horizon). */
  readonly #policy: ConvergencePolicy;
  /** Undecryptable events held for retry as the tree grows (cross-batch). */
  readonly #pool: IngestionPool<TEnvelope>;
  /** Convergence candidate-branch construction and selection. */
  readonly #forkRecovery: ForkRecovery<TEnvelope>;
  /** App payloads delivered eagerly, retracted as `invalidated` on rewind (M7). */
  readonly #delivered = new DeliveredPayloadLedger<TEnvelope>();
  /**
   * Group-state-change notifications derived from accepted commits, keyed by
   * commit digest, withdrawn on rewind supersession (D-10/D-11, CONV-03).
   * Structural sibling of {@link #delivered}.
   */
  readonly #stateNotifications = new StateNotificationLedger();

  /**
   * Content ids of inbound messages already terminally processed — replay dedup
   * (`inbound-processing.md`; reference `seen_message_ids`). Process-lifetime,
   * in-memory; an already-applied commit also re-dedups via epoch/canonical
   * state, so this primarily gives a clean `duplicate` disposition for re-wrapped
   * replays and stops a duplicate application message from re-delivering.
   */
  readonly #seenContentIds = new Map<string, number>();
  /**
   * Content ids of our own sends, so an echo re-wrapped in a fresh transport
   * envelope (new event id) is still recognized as our own (reference
   * `sent_message_ids`). The session also strips own echoes by outer event id
   * before ingest; this covers the re-wrapped case.
   */
  readonly #sentContentIds = new Map<string, number>();
  #applicationRatchet: Promise<void> = Promise.resolve();

  readonly #onStateChanged?: (state: ClientState) => void;
  readonly #onChanged?: () => void;
  readonly #onSelectedDisband?: MarmotGroupEngineOptions<TEnvelope>["onSelectedDisband"];

  /** Injectable wall-clock for the convergence quiescence window (B5). */
  readonly #now: () => number;
  /** Quiescence window (ms) before a convergence pass may be treated as settled. */
  readonly #settlementQuiescenceMs: number;
  /** Wall-clock (ms) of the most recent convergence-relevant inbound input. */
  #lastConvergenceRelevantInputMs: number | undefined;
  /** Whether the last convergence pass left a non-proposal input undispositioned. */
  #lastPassUnresolved = false;
  /** Whether the last convergence pass hit a blocking (missing-anchor) error. */
  #lastPassBlocked = false;
  /** Active immutable collection pass, retained until its cutoff. */
  #convergencePass: ConvergencePassState | undefined;
  #nextPassGeneration = 1;
  /** Input retained while lifecycle gates admission or a prior pass reaches cutoff. */
  readonly #retainedPassInput: TEnvelope[] = [];
  /** Fully validated terminal edges awaiting the current pass cutoff. */
  readonly #disbandCandidates = new Map<
    string,
    {
      parentState: ClientState;
      message: MlsMessage;
      resultingState: ClientState;
      evidence: DisbandCandidateEvidence;
    }
  >();
  #selectedDisbandEvidence: DisbandCandidateEvidence | undefined;
  /** Capacity-refused input retained independently so a full pool cannot deadlock it. */
  readonly #capacityRefusedInput = new Map<string, TEnvelope>();

  /** Injectable timer for the settle-check (B5). */
  readonly #scheduler: ConvergenceScheduler;
  /** Settle-window elapsed callback; re-checks status to release queued outbound. */
  readonly #onSettleCheck?: () => void | Promise<void>;
  /** Handle of the pending settle-check timer, if any (cleared/reset per pass). */
  #settleTimer: TimerHandle | undefined;
  readonly #audit?: AuditEmitter;
  readonly #storage?: DisbandRecordStore;
  #disbandRequest: DisbandRequest | undefined;
  readonly #disbandHydrated: Promise<void>;
  readonly #wallNow: () => number;
  #passOpenedWallMs: number | undefined;

  constructor(options: MarmotGroupEngineOptions<TEnvelope>) {
    this.#state = options.state;
    this.ciphersuite = options.ciphersuite;
    this.peeler = options.peeler;
    this.#onStateChanged = options.onStateChanged;
    this.#onChanged = options.onChanged;
    this.#onSelectedDisband = options.onSelectedDisband;
    this.#now = options.now ?? (() => performance.now());
    this.#wallNow = Date.now;
    this.#settlementQuiescenceMs =
      options.settlementQuiescenceMs ??
      DEFAULT_CONVERGENCE_POLICY.settlementQuiescenceMs;
    this.#scheduler = options.scheduler ?? DEFAULT_SCHEDULER;
    this.#onSettleCheck = options.onSettleCheck;
    this.#storage = options.storage;
    this.#disbandHydrated = this.#hydrateDisbandState();

    this.#policy = normalizeConvergencePolicy(
      options.convergencePolicy ?? DEFAULT_CONVERGENCE_POLICY,
    );
    validateConvergencePolicy(this.#policy);
    this.#retained =
      options.retained ?? new RetainedHistoryStore(options.state, this.#policy);
    this.#tree = options.historyTree ?? new GroupHistoryTree(options.state);
    this.#forkRecovery = new ForkRecovery(
      options.ciphersuite,
      options.peeler,
      this.#policy,
    );
    this.#pool = new IngestionPool<TEnvelope>({
      maxRewindCommits: this.#policy.maxRewindCommits,
      ...options.ingestionPool,
    });
    this.#audit = createAuditEmitter(
      options.audit && options.auditContext
        ? { ...options.auditContext, sink: options.audit }
        : undefined,
    );
    this.#emitEngineContext();
    this.#emitGroupContext("engine_started");
  }

  /** Number of undecryptable events currently held in the ingestion pool. */
  get pendingCount(): number {
    return this.#pool.size + this.#capacityRefusedInput.size;
  }

  /** @internal Fence engine-mediated mutation through durable retention cleanup. */
  async retainSettled(
    operation: (
      capture: Readonly<HistoryRetentionOptions & { revision: bigint }>,
      publish: (plan: HistoryRetentionPlan) => Promise<void>,
    ) => Promise<HistoryRetentionPlan> = async (capture, publish) => {
      await this.#tree.flush();
      const plan = await this.#tree.prepareRetention(capture);
      await publish(plan);
      return plan;
    },
    dependencies: {
      pins?: readonly HistoryRetentionPin[];
      contentIds?: readonly string[];
      unresolvedDependency?: boolean;
    } = {},
  ): Promise<
    | { kind: "committed"; floorEpoch: number }
    | { kind: "postponed"; reason: string }
  > {
    await this.#disbandHydrated;
    if (
      this.#retentionLease ||
      this.#activeAdmissions ||
      this.convergenceStatus !== convergenceStatuses.settled ||
      this.#convergencePass ||
      this.#lifecycle !== groupLifecycleStates.stable ||
      this.#pendingConfirmations.size ||
      this.#stagedCommit !== undefined ||
      this.#disbandCandidates.size ||
      this.#selectedDisbandEvidence ||
      this.#disbandRequest?.status === "pending" ||
      this.#retainedPassInput.length ||
      this.#capacityRefusedInput.size
    )
      return { kind: "postponed", reason: "active-dependencies" };
    let release!: () => void;
    const lease = {
      done: new Promise<void>((resolve) => {
        release = resolve;
      }),
      release: () => release(),
    };
    this.#retentionLease = lease;
    try {
      const pinnedContentIds = Object.freeze([
        ...(dependencies.contentIds ?? []),
      ]);
      const tipEpoch = Number(this.#state.groupContext.epoch);
      let floorEpoch: number;
      try {
        floorEpoch = retentionFloor(tipEpoch, this.#policy.maxRewindCommits);
        retentionFloor(tipEpoch, this.#policy.appPayloadPastEpochLimit);
      } catch {
        return { kind: "postponed", reason: "unsafe-epoch" };
      }
      const pins: HistoryRetentionPin[] = (dependencies.pins ?? []).map(
        (pin) => ({ ...pin }),
      );
      if (dependencies.unresolvedDependency)
        return { kind: "postponed", reason: "unresolved-dependency" };
      // Stale authenticated parents are conclusively outside the supported window.
      this.#pool.evictStale(tipEpoch);
      for (const entry of this.#pool.entries()) {
        if (entry.sourceEpoch === undefined)
          return { kind: "postponed", reason: "unknown-input-epoch" };
        const candidates = this.#tree
          .tags()
          .filter((tag) => this.#tree.epochOf(tag) === entry.sourceEpoch);
        if (entry.stateTag && this.#tree.hasNode(entry.stateTag))
          candidates.push(entry.stateTag);
        if (!candidates.length)
          return { kind: "postponed", reason: "missing-input-parent" };
        for (const stateTag of new Set(candidates)) {
          const state = await this.#tree.stateAt(stateTag);
          if (!state)
            return { kind: "postponed", reason: "missing-input-parent" };
          if (
            entry.message &&
            framedContentType(entry.message) === contentTypes.application
          ) {
            if (
              entry.sourceEpoch >=
              retentionFloor(tipEpoch, this.#policy.appPayloadPastEpochLimit)
            )
              pins.push({
                stateTag,
                reason: "application",
                receiverEpoch: entry.sourceEpoch,
              });
          } else pins.push({ stateTag, reason: "recovery" });
          if (entry.message)
            pins.push(...this.#receiverPins(state, entry.message));
        }
      }
      for (const entry of this.#delivered.exportInvalidated())
        pins.push({ stateTag: entry.stateTag, reason: "retraction" });
      pins.push(...this.#receiverPins(this.#state));
      for (const pin of pins) {
        if (!this.#tree.hasNode(pin.stateTag))
          return { kind: "postponed", reason: "missing-pinned-state" };
        if (
          pin.receiverEpoch !== undefined &&
          (!Number.isSafeInteger(pin.receiverEpoch) || pin.receiverEpoch < 0)
        )
          return { kind: "postponed", reason: "unsafe-receiver-epoch" };
      }
      const capture = Object.freeze({
        revision: this.#mutationRevision,
        canonicalTipTag: bytesToHex(this.#state.confirmationTag),
        maxRewindCommits: this.#policy.maxRewindCommits,
        appPayloadPastEpochLimit: this.#policy.appPayloadPastEpochLimit,
        pins: Object.freeze(pins.map((pin) => Object.freeze(pin))),
      });
      let durablePlan: HistoryRetentionPlan | undefined;
      const plan = await operation(capture, async (candidate) => {
        if (
          candidate.canonicalTipTag !== capture.canonicalTipTag ||
          candidate.floorEpoch !== floorEpoch ||
          candidate.tipEpoch !== tipEpoch ||
          candidate.appFloorEpoch !==
            retentionFloor(tipEpoch, capture.appPayloadPastEpochLimit)
        )
          throw new Error("Retention checkpoint differs from settled capture");
        for (const pin of capture.pins) {
          if (!candidate.retainedTags.includes(pin.stateTag))
            throw new Error("Retention checkpoint omitted an exact pin");
          const receivers = candidate.receiverEpochs.get(pin.stateTag);
          if (pin.unresolvedReceiverDependency && receivers !== undefined)
            throw new Error(
              "Retention checkpoint projected an unresolved receiver dependency",
            );
          if (
            pin.receiverEpoch !== undefined &&
            pin.receiverEpoch !== this.#tree.epochOf(pin.stateTag) &&
            !deserializeClientState(
              candidate.snapshots.get(pin.stateTag)!,
            ).historicalReceiverData.has(BigInt(pin.receiverEpoch))
          )
            throw new Error(
              "Retention checkpoint omitted an exact receiver pin",
            );
        }
        try {
          await this.#tree.publishRetention(candidate);
        } finally {
          if (this.#tree.isRetentionPublished(candidate)) {
            this.#commitRetentionProjection(
              candidate,
              capture.pins,
              pinnedContentIds,
            );
            durablePlan = candidate;
          }
        }
      });
      if (plan !== durablePlan || !this.#tree.isRetentionPublished(plan))
        throw new Error("Retention callback did not publish its checkpoint");
      return { kind: "committed", floorEpoch: plan.floorEpoch };
    } finally {
      if (this.#retentionLease === lease) this.#retentionLease = undefined;
      lease.release();
    }
  }

  #commitRetentionProjection(
    plan: HistoryRetentionPlan,
    pins: readonly HistoryRetentionPin[],
    contentIds: readonly string[] = [],
  ): void {
    // Preserve live ratchet generations instead of restoring a pristine tree snapshot.
    const projectedState = deserializeClientState(
      projectHistoricalReceivers(
        serializeClientState(this.#state),
        plan.appFloorEpoch,
        pins.filter((pin) => pin.stateTag === plan.canonicalTipTag),
      ).snapshot,
    );
    this.#retained.commitRetention(plan);
    this.#delivered.commitRetention(plan.retainedTags);
    this.#pool.commitRetention(plan.retainedTags);
    this.#state = projectedState;
    if (this.#policy.maxRewindCommits !== Infinity) {
      const pinned = new Set(contentIds);
      if (this.#stagedCommit) pinned.add(this.#stagedCommit.contentId);
      for (const entry of this.#delivered.exportInvalidated())
        pinned.add(contentDedupId(entry.message));
      for (const identities of [this.#sentContentIds, this.#seenContentIds])
        for (const [id, epoch] of identities)
          if (epoch < plan.floorEpoch && !pinned.has(id)) identities.delete(id);
    }
    this.#mutationRevision++;
    this.#onChanged?.();
  }

  /** @internal Observable retention pressure, including unfinished exact pins. */
  retentionIdentityCounts(): Readonly<{ sent: number; seen: number }> {
    return { sent: this.#sentContentIds.size, seen: this.#seenContentIds.size };
  }

  #rememberSent(message: MlsMessage): void {
    const epoch = framedEpoch(message);
    if (
      epoch === undefined ||
      !Number.isSafeInteger(Number(epoch)) ||
      epoch < 0n
    )
      throw new Error("Local MLS message has an unsafe source epoch");
    this.#sentContentIds.set(contentDedupId(message), Number(epoch));
  }

  #rememberSeen(message: MlsMessage): void {
    const epoch = framedEpoch(message);
    if (
      epoch !== undefined &&
      Number.isSafeInteger(Number(epoch)) &&
      epoch >= 0n
    )
      this.#seenContentIds.set(contentDedupId(message), Number(epoch));
  }

  #receiverPins(
    state: ClientState,
    message?: MlsMessage,
  ): HistoryRetentionPin[] {
    const stateTag = bytesToHex(state.confirmationTag);
    let proposals: Proposal[] | undefined = Object.values(
      state.unappliedProposals,
    ).map((entry) => entry.proposal);
    if (message && framedContentType(message) === contentTypes.commit)
      proposals = framedCommitProposals(message, state);
    else if (
      message?.wireformat === wireformats.mls_public_message &&
      message.publicMessage.content.contentType === contentTypes.proposal
    )
      proposals = [message.publicMessage.content.proposal];
    if (!proposals)
      return [
        { stateTag, reason: "resumption", unresolvedReceiverDependency: true },
      ];
    return proposals.flatMap((proposal) => {
      if (
        proposal.proposalType !== defaultProposalTypes.psk ||
        !("psk" in proposal)
      )
        return [];
      const psk = proposal.psk.preSharedKeyId;
      if (
        !("pskEpoch" in psk) ||
        bytesToHex(psk.pskGroupId) !== bytesToHex(state.groupContext.groupId)
      )
        return [];
      return [
        {
          stateTag,
          reason: "resumption" as const,
          receiverEpoch: Number(psk.pskEpoch),
        },
      ];
    });
  }

  async #enterAdmission(): Promise<() => void> {
    while (this.#retentionLease) await this.#retentionLease.done;
    this.#activeAdmissions++;
    return () => {
      this.#activeAdmissions--;
    };
  }

  #assertMutationAllowed(): void {
    if (this.#retentionLease)
      throw new Error("Engine mutation refused during retention");
  }

  /**
   * The undecryptable events currently held in the ingestion pool, oldest-first:
   * received transport envelopes that have not yet decrypted/processed into the
   * history tree (e.g. a newer-epoch message awaiting its commit, or a fork
   * message awaiting its branch). They are retried as the tree grows; an entry
   * that never clears is a received event the unlocking state never arrived for.
   */
  pendingEnvelopes(): TEnvelope[] {
    return [...this.#pool.envelopes(), ...this.#capacityRefusedInput.values()];
  }

  /**
   * The full-fork history tree: every group state observed — the canonical
   * branch and every fork — keyed by MLS confirmation tag. Read-only structural
   * access; the engine grows it as commits and proposals arrive.
   */
  get history(): GroupHistoryTree {
    return this.#tree;
  }

  /**
   * The retained canonical states within the rollback horizon, newest epoch
   * first. Used for cross-epoch encrypted-media decryption: media is keyed by
   * its source-epoch exporter secret, which is not carried on the wire, so a
   * receiver tries each still-retained epoch's key. States older than
   * `max_rewind_commits` are pruned (`retained-history.md`); media from a pruned
   * epoch can no longer be decrypted.
   */
  retainedStates(): ClientState[] {
    return [...this.#retained.states()].sort(
      (a, b) => Number(b.groupContext.epoch) - Number(a.groupContext.epoch),
    );
  }

  /**
   * Records an applied commit into both retained history and the history tree.
   * The freshly-produced `newState` is captured pristine; a tree hiccup (e.g. a
   * parent not yet present) is logged and never breaks protocol processing.
   */
  #recordCommitNode(
    parentState: ClientState,
    message: Parameters<RetainedHistoryStore["record"]>[1],
    newState: ClientState,
    ownCommitStamp?: OwnCommitConvergenceStamp,
  ): void {
    this.#retained.record(
      parentState,
      message,
      newState,
      this.#pinnedEpochs(),
      ownCommitStamp,
    );
    try {
      const parentTag = bytesToHex(parentState.confirmationTag);
      if (!this.#tree.hasNode(parentTag)) this.#tree.setRoot(parentState);
      this.#tree.recordCommit(
        parentTag,
        message,
        newState,
        undefined,
        ownCommitStamp,
      );
    } catch (error) {
      this.#log()("history tree recordCommit failed: %o", error);
    }
  }

  /**
   * Refreshes the history-tree node snapshot for a state whose
   * `unappliedProposals` just changed, so the persisted snapshot reflects the
   * proposals staged against it.
   *
   * CR-08: this MUST run for our OWN staged proposals as well as inbound ones.
   * A tree node snapshot is captured when its commit is recorded and is never
   * refreshed by `recordCommit`, so a proposal staged afterwards was invisible
   * to the persisted tree. After a restart `GroupRegistry.#retainedFromTree`
   * rebuilds `RetainedHistoryStore` purely from those snapshots, leaving
   * `retained.stateAt(forkEpoch).unappliedProposals === {}` — so
   * `framedCommitProposals` could not resolve the `ProposalRef` of a commit
   * that bundled our own staged proposal by reference, the CONV-04
   * short-circuit fell through to replay, replaying our own commit threw
   * (RFC 9420: an `UpdatePath` never encrypts a path secret to the committer's
   * own leaf), and our own deeper canonical branch was dropped as a candidate
   * entirely — handing the rewind to a shallower competitor.
   */
  #recordProposalStaged(state: ClientState): void {
    try {
      const tag = bytesToHex(state.confirmationTag);
      if (this.#tree.hasNode(tag)) this.#tree.updateSnapshot(tag, state);
    } catch (error) {
      this.#log()("history tree recordProposalStaged failed: %o", error);
    }
  }

  /**
   * Epochs the active lifecycle still needs and that retained-history pruning
   * MUST NOT drop, even when older than the rollback horizon (`retained-history.md`
   * "Pruning"). Currently a staged local commit awaiting publish confirmation
   * pins its source epoch; `Recovering` and `Unrecoverable` replay/observe
   * synchronously and need no separate prune-time pin.
   */
  #pinnedEpochs(): number[] {
    return [
      ...this.#pool.sourceEpochs(),
      ...(this.#stagedCommit === undefined
        ? []
        : [this.#stagedCommit.sourceEpoch]),
    ];
  }

  /** Oldest epoch that retained history or the full-fork tree can still name. */
  #ledgerHorizon(): number | undefined {
    const anchor = this.#retained.anchorEpoch();
    const oldestTreeEpoch = this.#tree.oldestEpoch();
    if (anchor === undefined) return oldestTreeEpoch;
    if (oldestTreeEpoch === undefined) return anchor;
    return Math.min(anchor, oldestTreeEpoch);
  }

  get state(): ClientState {
    return this.#state;
  }

  set state(newState: ClientState) {
    this.#setState(newState);
  }

  /**
   * Whether the group's canonical GroupContext still classifies as the
   * current account identity proof profile (D-11). A derived read, computed
   * fresh from `this.#state` on every access — never cached — so it always
   * reflects the latest adopted state. Never throws.
   */
  get profileSupport(): GroupProfileSupport {
    return getGroupProfileSupport(this.#state.groupContext.extensions);
  }

  /**
   * The group's lifecycle state (`group-state.md`). A new local commit may only
   * be prepared while `Stable`; the commit flow moves through `PendingPublish`
   * (commit prepared, publish unconfirmed) and `Merging` (publish acked, staged
   * commit applying) and back to `Stable`.
   */
  get lifecycle(): GroupLifecycleState {
    return this.#lifecycle;
  }

  /**
   * The derived convergence status (`group-state.md` §Convergence status, B5):
   * `Syncing` while the quiescence window since the last convergence-relevant
   * input has not elapsed, then `Resolving` / `Blocked` / `Settled` per the last
   * pass. Recomputed on every read against the injected clock, so it advances to
   * `Settled` as wall-clock time passes even with no new input.
   */
  get convergenceStatus(): ConvergenceStatus {
    // A fresh engine has no pass and is settled regardless of the monotonic
    // clock's process-relative origin. Treating an absent timestamp as `0`
    // makes the first quiescence interval after process start spuriously
    // Syncing and queues outbound forever because no pass exists to arm a wake.
    if (this.#lastConvergenceRelevantInputMs === undefined)
      return convergenceStatuses.settled;
    return deriveConvergenceStatus({
      nowMs: this.#now(),
      lastConvergenceRelevantInputMs: this.#lastConvergenceRelevantInputMs,
      settlementQuiescenceMs: this.#settlementQuiescenceMs,
      hasUnresolvedInput: this.#lastPassUnresolved,
      hasBlockingError: this.#lastPassBlocked,
    });
  }

  exportDeliveredPayloads() {
    return this.#delivered.exportEntries();
  }

  /** Release elapsed plaintext evidence, preserving protocol history and dedup. */
  expireDeliveredPayloads(now: bigint): void {
    this.#delivered.expire(now);
  }

  importDeliveryWitness(
    stateTag: string,
    epoch: number,
    envelope: TEnvelope,
    transportId: string,
    rumorId: string,
  ): void {
    this.#delivered.rememberWitness({
      stateTag,
      epoch,
      envelope,
      transportId,
      rumorId,
    });
  }

  exportDeliveryWitnesses() {
    return this.#delivered.witnesses();
  }

  /** Permanently close plaintext delivery bookkeeping on local destruction. */
  destroyDeliveredPayloads(): void {
    this.#assertMutationAllowed();
    this.#delivered.destroy();
  }

  /** Rewind obligations awaiting the transport owner's durable handoff. */
  exportInvalidatedPayloads() {
    return this.#delivered.exportInvalidated();
  }

  acknowledgeInvalidatedPayloads(
    entries: Iterable<
      import("./delivered-payloads.js").InvalidatedDelivery<TEnvelope>
    >,
  ): void {
    this.#assertMutationAllowed();
    this.#delivered.acknowledgeInvalidated(entries);
  }

  importDeliveredPayloads(
    entries: import("./delivered-payloads.js").DeliveredAppPayload<TEnvelope>[],
  ): void {
    this.#assertMutationAllowed();
    this.#delivered.importEntries(entries);
    const horizon = this.#ledgerHorizon();
    if (horizon !== undefined) this.#delivered.pruneBelow(horizon);
  }

  #deliveryAttribution(
    stateTag: string,
    envelope: TEnvelope,
    payload: Uint8Array,
  ) {
    let rumorId: string | undefined;
    try {
      rumorId = deserializeApplicationData(payload).id.toLowerCase();
    } catch {
      /* opaque engine callers have no strict rumor identity */
    }
    return {
      commitDigest: this.history.node(stateTag)?.edge?.commitDigest,
      transportId: this.peeler.idOf(envelope),
      rumorId,
    };
  }

  /** Snapshot of the active immutable pass, exposed for scheduler diagnostics. */
  get convergencePass(): ConvergencePassState | undefined {
    return this.#convergencePass && { ...this.#convergencePass };
  }

  /** Canonical terminal evidence retained until the client persists its tombstone. */
  get selectedDisbandEvidence(): DisbandCandidateEvidence | undefined {
    return this.#selectedDisbandEvidence;
  }

  /** Number of envelopes retained but not yet admitted to a convergence pass. */
  get retainedConvergenceInputCount(): number {
    return this.#retainedPassInput.length;
  }

  /**
   * The envelopes retained but not yet admitted to a convergence pass (held
   * while a commit publication or merge gates inbound, or a pass reaches its
   * cutoff). Like {@link pendingEnvelopes}, they exist only in memory.
   */
  retainedConvergenceInput(): TEnvelope[] {
    return [...this.#retainedPassInput];
  }

  /** Opens or refreshes the current collection pass from the monotonic clock. */
  admitConvergencePass(): ConvergencePassState {
    this.#assertMutationAllowed();
    const nowMs = this.#now();
    this.#convergencePass = this.#convergencePass
      ? refreshConvergencePass(this.#convergencePass, nowMs)
      : openConvergencePass(
          nowMs,
          this.#policy.maxConvergencePassMs,
          this.#nextPassGeneration++,
          Number(this.#state.groupContext.epoch),
        );
    return { ...this.#convergencePass };
  }

  /** Current durable irreversible request, hydrated before this promise resolves. */
  async disbandRequest(): Promise<DisbandRequest | undefined> {
    await this.#disbandHydrated;
    return this.#disbandRequest && { ...this.#disbandRequest };
  }

  /** Flushes restart-critical terminal candidate/pass evidence. */
  async persistDisbandConvergence(): Promise<void> {
    const leaveAdmission = await this.#enterAdmission();
    try {
      await this.#disbandHydrated;
      if (!this.#storage) return;
      if (!this.#convergencePass || this.#disbandCandidates.size === 0) {
        await this.#storage.saveConvergence(null);
        return;
      }
      const wallNow = this.#wallNow();
      const monoNow = this.#now();
      await this.#storage.saveConvergence(
        validateDisbandConvergence({
          generation: this.#convergencePass.generation,
          baseEpoch: this.#convergencePass.baseEpoch,
          openedAtWallMs: this.#passOpenedWallMs ?? wallNow,
          deadlineWallMs:
            wallNow + (this.#convergencePass.deadlineMs - monoNow),
          lastRelevantInputWallMs:
            wallNow + (this.#convergencePass.lastRelevantInputMs - monoNow),
          candidates: [...this.#disbandCandidates.values()].map(
            ({ evidence, resultingState, message }) => ({
              commitDigest: bytesToHex(evidence.commitDigest),
              actorPubkey: evidence.actorPubkey,
              sourceEpoch: evidence.sourceEpoch,
              parentTag: evidence.parentTag,
              childTag: bytesToHex(resultingState.confirmationTag),
              commitMessage: encode(mlsMessageEncoder, message),
              resultingState: serializeClientState(resultingState),
            }),
          ),
        }),
      );
    } finally {
      leaveAdmission();
    }
  }

  /** Persist irreversible intent, then prepare its exact candidate against this epoch. */
  async requestDisband(): Promise<SendResult<TEnvelope> | undefined> {
    const leaveAdmission = await this.#enterAdmission();
    try {
      await this.#disbandHydrated;
      // CR-04/D-11: refuse BEFORE any durable side effect — this method persists
      // an irreversible pending disband request before it prepares a candidate,
      // so checking only at #sendInner would leave a group outside the current
      // profile with a persisted intent it can never publish.
      //
      // Only the profile half: the removedFromGroup case is answered a few lines
      // below by durably failing the request (`NoLongerMember`) and returning
      // `undefined`, which is this seam's deliberate disposition and must not be
      // converted into a throw.
      this.#assertOutboundProfileSupported();
      if (!this.#storage)
        throw new Error("Durable storage is required to request disbanding");
      if (this.#state.groupActiveState.kind === "removedFromGroup") {
        await this.#failDisbandRequest("NoLongerMember");
        return undefined;
      }
      const groupData = getMarmotGroupView(this.#state);
      const actorLeafIndex = Number(this.#state.privatePath.leafIndex);
      const actorPubkey = getCredentialPubkey(
        getCredentialFromLeafIndex(
          this.#state.ratchetTree,
          this.#state.privatePath.leafIndex as LeafIndex,
        ),
      );
      if (!groupData?.adminPubkeys.includes(actorPubkey)) {
        // A request this admin already persisted is durably failed with the
        // typed authority loss. A member who never held a request has no
        // irreversible intent to record: refuse them up front instead.
        if (!this.#disbandRequest)
          throw new Error("Only an active group admin may disband the group");
        await this.#failDisbandRequest("NoLongerAdmin");
        return undefined;
      }
      if (
        getGroupLifecycle(this.#state.groupContext.extensions) !== "active" ||
        !(getAppComponents(this.#state.groupContext.extensions) ?? []).includes(
          GROUP_LIFECYCLE_COMPONENT_ID,
        )
      )
        throw new Error("Group disbanding is not enabled");

      const epoch = Number(this.#state.groupContext.epoch);
      if (!this.#disbandRequest) {
        this.#disbandRequest = {
          status: "pending",
          requestedAtMs: Date.now(),
          lastPreparedEpoch: null,
        };
        await this.#persistDisbandRequest();
      }
      if (this.#disbandRequest.status === "failed") return undefined;
      if (
        this.#disbandRequest.lastPreparedEpoch === epoch &&
        this.#lifecycle !== groupLifecycleStates.stable
      )
        return undefined;
      this.#disbandRequest = {
        ...this.#disbandRequest,
        lastPreparedEpoch: epoch,
      };
      await this.#persistDisbandRequest();

      const proposals: Proposal[] = this.#occupiedLeafIndices()
        .filter((index) => index !== actorLeafIndex)
        .map((removed) => ({
          proposalType: defaultProposalTypes.remove,
          remove: { removed },
        }));
      proposals.push(
        {
          proposalType: appDataUpdateProposalType,
          appDataUpdate: {
            componentId: GROUP_LIFECYCLE_COMPONENT_ID,
            operation: "update",
            update: encodeGroupLifecycleV1("disbanded"),
          },
        },
        {
          proposalType: appDataUpdateProposalType,
          appDataUpdate: {
            componentId: GROUP_ADMIN_POLICY_COMPONENT_ID,
            operation: "update",
            update: encodeAdminPolicyV1([actorPubkey]),
          },
        },
      );
      const result = await this.#sendInner({
        kind: "commit",
        actorPubkey,
        extraProposals: proposals,
      });
      if (result.kind !== "groupEvolution" || !result.pending.commitMessage)
        throw new Error("Disband request did not produce a commit");
      result.pending.terminalEvidence = {
        commitDigest: commitDigest(
          encode(mlsMessageEncoder, result.pending.commitMessage),
        ),
        actorPubkey,
        sourceEpoch: epoch,
        parentTag: bytesToHex(this.#state.confirmationTag),
        terminalOutcome: "disbanded",
      };
      return result;
    } finally {
      leaveAdmission();
    }
  }

  /** Atomically enables lifecycle-v1 for a legacy group when every leaf supports it. */
  async enableGroupDisbanding(): Promise<SendResult<TEnvelope> | undefined> {
    const leaveAdmission = await this.#enterAdmission();
    try {
      await this.#disbandHydrated;
      // CR-04: this seam had NO removed-from-group refusal at all, and no
      // profile refusal, because it reaches #sendInner directly.
      this.#assertOutboundIntentAllowed();
      // Authorize before the already-enabled early return, so a non-admin is
      // refused rather than told enablement is a no-op success.
      const actorPubkey = getCredentialPubkey(
        getCredentialFromLeafIndex(
          this.#state.ratchetTree,
          this.#state.privatePath.leafIndex as LeafIndex,
        ),
      );
      const groupData = getMarmotGroupView(this.#state);
      if (!groupData?.adminPubkeys.includes(actorPubkey))
        throw new Error("Only an active group admin may enable disbanding");
      const required =
        getAppComponents(this.#state.groupContext.extensions) ?? [];
      const lifecycle = getGroupLifecycle(this.#state.groupContext.extensions);
      if (required.includes(GROUP_LIFECYCLE_COMPONENT_ID)) {
        if (lifecycle === "active") return undefined;
        throw new Error("Lifecycle component is required but not active");
      }
      const proposals: Proposal[] = [
        {
          proposalType: appDataUpdateProposalType,
          appDataUpdate: {
            componentId: APP_COMPONENTS_COMPONENT_ID,
            operation: "update",
            update: encodeComponentsList([
              ...required,
              GROUP_LIFECYCLE_COMPONENT_ID,
            ]),
          },
        },
        {
          proposalType: appDataUpdateProposalType,
          appDataUpdate: {
            componentId: GROUP_LIFECYCLE_COMPONENT_ID,
            operation: "update",
            update: encodeGroupLifecycleV1("active"),
          },
        },
      ];
      return await this.#sendInner({
        kind: "commit",
        actorPubkey,
        extraProposals: proposals,
      });
    } finally {
      leaveAdmission();
    }
  }

  /**
   * CR-04/D-11: the profile refusal, in ONE place.
   *
   * Every outbound intent kind is refused for a group outside the current
   * account identity proof profile — this client never validated that group's
   * members under the current profile, so nothing is sent.
   *
   * Split out from {@link #assertOutboundIntentAllowed} because
   * `requestDisband` needs THIS half without the membership half: it answers a
   * removed-from-group state by durably failing the irreversible request
   * (`NoLongerMember`) and returning `undefined`, which is a deliberately
   * different disposition from throwing. Sharing one method for both policies
   * would have silently overridden that.
   */
  #assertOutboundProfileSupported(): void {
    const profileSupport = this.profileSupport;
    if (profileSupport.kind === "unsupported")
      throw new UnsupportedGroupProfileError(profileSupport.proofReason);
  }

  /**
   * CR-04: the two universal outbound refusals for seams that throw on both.
   *
   * D-14: once canonical state is the removedFromGroup tombstone, no outbound
   * intent may proceed. Canonical state is serialized/persisted, so this also
   * blocks a send on a freshly-constructed engine after a restart, not just
   * within the process that observed the removal.
   *
   * D-11: see {@link #assertOutboundProfileSupported}.
   *
   * Called from `send()` (before any audit emit), from the top of
   * `#sendInner` (the path EVERY outbound intent actually funnels through),
   * and from `enableGroupDisbanding`, which had neither refusal. Previously
   * both lived inline in `send()` alone, which `requestDisband` and
   * `enableGroupDisbanding` bypass by calling `#sendInner` directly — so a
   * legacy or mixed-profile group could still build, wrap and publish a
   * disband commit.
   */
  #assertOutboundIntentAllowed(): void {
    if (this.#state.groupActiveState.kind === "removedFromGroup") {
      throw new Error(
        "Cannot send: this client has been removed from the group.",
      );
    }
    this.#assertOutboundProfileSupported();
  }

  /** Executes a local send intent and returns the wrapped transport envelope. */
  async send(
    intent: SendIntent,
    /** Ephemeral caller fence; checked after fallible commit preparation, never stored in state. */
    assertPreparation?: (proposals: readonly Proposal[]) => void,
  ): Promise<SendResult<TEnvelope>> {
    const leaveAdmission = await this.#enterAdmission();
    try {
      await this.#disbandHydrated;
      assertPreparation?.([]);
      if (this.#disbandRequest?.status === "pending")
        throw new DisbandingError();
      // Refused before the audit `send_entry` emit, so a refused intent leaves
      // no trace of having been attempted.
      this.#assertOutboundIntentAllowed();
      const intentKind = auditSendIntentKind(intent);
      this.#emitAudit({ type: "send_entry", intent_kind: intentKind });
      try {
        const result = await this.#sendInner(intent, assertPreparation);
        this.#emitAudit({
          type: "send_outcome",
          intent_kind: intentKind,
          result_kind: auditSendResultKind(result),
          // FOUND-01: `foundingGroupCreated` carries no `envelope` — no
          // transport artifact was ever constructed for it (see the
          // `SendResult` doc comment in types.ts). An empty `outbound_messages`
          // list is therefore the honest audit record here; synthesizing a
          // fabricated envelope reference would be dishonest (T-10-04) and
          // `#transportEnvelope(undefined)` would throw at runtime (T-10-05).
          outbound_messages:
            result.kind === "foundingGroupCreated"
              ? []
              : [
                  {
                    msg_id: this.peeler.idOf(result.envelope),
                    artifact_kind: this.#artifactKind(
                      result.envelope,
                      result.kind,
                    ),
                    transport: this.#transportEnvelope(result.envelope),
                  },
                ],
        });
        return result;
      } catch (error) {
        this.#emitAudit({
          type: "send_error",
          intent_kind: intentKind,
          error_kind: "engine_error",
          detail: errorDetail(error),
        });
        throw error;
      }
    } finally {
      leaveAdmission();
    }
  }

  async #sendInner(
    intent: SendIntent,
    assertPreparation?: (proposals: readonly Proposal[]) => void,
  ): Promise<SendResult<TEnvelope>> {
    // This scope belongs to one invocation, including disband/enablement. A
    // post-wrap fence may reject without returning any caller-owned handle.
    const preparedIds: string[] = [];
    try {
      const result = await this.#prepareSend(
        intent,
        async (message, state, metadata) => {
          const envelope = await this.peeler.wrapGroupMessage(
            message,
            state,
            metadata,
          );
          preparedIds.push(this.peeler.idOf(envelope));
          return envelope;
        },
        assertPreparation,
      );
      if ("pending" in result) this.#pendingConfirmations.add(result.pending);
      return result;
    } catch (error) {
      rejectPublicationPreparation(this, preparedIds);
      throw error;
    }
  }

  /** Reserve a distinct sender generation before handing ciphertext to the transport. */
  async #encryptApplication(
    intent: Extract<SendIntent, { kind: "applicationMessage" }>,
  ) {
    while (true) {
      this.#assertOutboundIntentAllowed();
      const sourceState = this.state;
      if (
        intent.expectedParent !== undefined &&
        intent.expectedParent !== mediaSourceStateToken(sourceState)
      )
        throw new StaleMediaPreparationError();
      let outgoing: ReturnType<typeof deserializeApplicationData> | undefined;
      try {
        outgoing = deserializeApplicationData(intent.payload);
      } catch {
        /* Opaque app bytes remain supported. */
      }
      if (outgoing?.kind === 9) {
        const mediaTags = outgoing.tags.filter((tag) => tag[0] === "imeta");
        if (mediaTags.length) {
          if (intent.expectedParent === undefined)
            throw new Error(
              "Media messages require expectedParent from media preparation",
            );
          const policy = getEncryptedMediaPolicy(
            sourceState.groupContext.extensions,
          );
          if (!policy) throw new Error("Encrypted media v2 is not enabled");
          for (const tag of mediaTags) {
            const reference = parseMediaImetaTag(tag);
            if (
              !reference ||
              reference.locators.some(
                (locator) => !policy.allowedLocatorKinds.includes(locator.kind),
              )
            )
              throw new Error(
                "Invalid or out-of-policy outbound v2 attachment",
              );
          }
        }
      }
      const expiration = messageExpiration(
        intent.payload,
        sourceState,
        sourceState.groupContext.epoch,
      );
      const { newState, message } = await createApplicationMessage({
        context: {
          cipherSuite: this.ciphersuite,
          authService: marmotAuthService,
          clientConfig: defaultMarmotClientConfig,
          externalPsks: {},
        },
        state: sourceState,
        message: intent.payload,
      });

      // State may advance while the asynchronous MLS operation is in flight.
      // Discard unpublished ciphertext and recheck policy against the current state.
      if (this.state !== sourceState) continue;
      this.#rememberSent(message);
      this.#setState(newState);
      return { sourceState, newState, message, expiration };
    }
  }

  async #prepareSend(
    intent: SendIntent,
    wrap: GroupPeeler<TEnvelope>["wrapGroupMessage"],
    assertPreparation?: (proposals: readonly Proposal[]) => void,
  ): Promise<SendResult<TEnvelope>> {
    // CR-04: every outbound intent funnels through here — `send()`,
    // `requestDisband()` and `enableGroupDisbanding()` alike — so this is the
    // one place that can honestly claim to gate them all. `send()` also calls
    // this before its audit emit; the repeat is a cheap pure check, not a
    // second copy of the policy.
    this.#assertOutboundIntentAllowed();
    switch (intent.kind) {
      case "applicationMessage": {
        const preparation = this.#applicationRatchet.then(() =>
          this.#encryptApplication(intent),
        );
        this.#applicationRatchet = preparation.then(
          () => {},
          () => {},
        );
        const { sourceState, newState, message, expiration } =
          await preparation;
        const envelope = await wrap(message, sourceState, { expiration });
        this.#delivered.record({
          epoch: Number(newState.groupContext.epoch),
          stateTag: bytesToHex(newState.confirmationTag),
          envelope,
          message,
          payload: intent.payload,
          expiration,
          ...this.#deliveryAttribution(
            bytesToHex(newState.confirmationTag),
            envelope,
            intent.payload,
          ),
        });
        const horizon = this.#ledgerHorizon();
        if (horizon !== undefined) this.#delivered.pruneBelow(horizon);
        return { kind: "applicationMessage", envelope, newState, expiration };
      }

      case "proposal": {
        // D-09: validates any raw Add proposal before createProposal, so a
        // hand-built ProposalAction returning an Add cannot bypass
        // proposeInviteUser's own check -- throws the same
        // AccountIdentityProofError either way.
        if (
          intent.proposal.proposalType === defaultProposalTypes.add &&
          "add" in intent.proposal
        ) {
          validateKeyPackageAccountIdentityProof(
            intent.proposal.add.keyPackage,
            this.ciphersuite.id,
          );
        }

        // UPD-04/D-09: `SendIntent` accepts any raw `Proposal`, so without
        // this branch a hand-built Update proposal reaches `createProposal`
        // unchecked -- neither the Add branch above nor
        // `validatePreApplyProposals` below inspects Updates. A locally built
        // standalone Update's sender is always the local client itself (no
        // resolution ambiguity), so this passes the local leaf index
        // directly. Throws the same `CommitLegalityError` the
        // `validatePreApplyProposals` gate below throws, since the validator
        // returns a structured violation rather than throwing itself.
        if (
          intent.proposal.proposalType === defaultProposalTypes.update &&
          "update" in intent.proposal
        ) {
          const updateViolation = validateUpdateProposalAccountIdentityProofs(
            [
              {
                proposal: intent.proposal,
                senderLeafIndex: Number(this.state.privatePath.leafIndex),
              },
            ],
            this.state.ratchetTree,
            this.ciphersuite.id,
          );
          if (updateViolation) throw new CommitLegalityError(updateViolation);
        }

        // CR-02: the rest of the pre-apply gate — AppDataUpdate payloads and
        // the component ids no proposal may write. Previously only Adds were
        // checked here, so a locally built AppDataUpdate proposal whose
        // payload does not decode was wrapped and published, then bundled by
        // reference into the next commit, which every peer then refused.
        // `requiredIds` is deliberately omitted: a standalone proposal is
        // judged on its own, exactly as MDK's
        // `validate_standalone_app_data_update` does, so a Remove that is only
        // legal alongside an un-require in the same commit is not refused here.
        // The Add branch above runs first, so an invalid Add still throws
        // AccountIdentityProofError — the documented error for this seam.
        const proposalViolation = validatePreApplyProposals(
          [intent.proposal],
          this.ciphersuite.id,
        );
        if (proposalViolation) throw new CommitLegalityError(proposalViolation);

        const imageOutcome = validateGroupImageLegality({
          parentState: this.state,
          proposals: [intent.proposal],
          committerLeafIndex: Number(this.state.privatePath.leafIndex),
        });
        if (imageOutcome.kind === "violation")
          throw new CommitLegalityError(imageOutcome.violation);
        if (imageOutcome.kind === "undecidable")
          throw new CommitLegalityError({
            reason: "component-integrity",
            detail: imageOutcome.detail,
          });

        // Every peer (marmot-ts and MDK alike) refuses a standalone proposal
        // its sender may not make, so refuse it before publishing. In v1 a
        // non-admin may only send SelfRemove, and an admin may not send
        // SelfRemove until it has left the admin set.
        const senderViolation = findProposalSenderViolation(
          [
            {
              proposal: intent.proposal,
              senderLeafIndex: Number(this.state.privatePath.leafIndex),
            },
          ],
          this.state.ratchetTree,
          this.#adminPubkeysOf(this.state),
          true,
        );
        if (senderViolation)
          throw new ProposalAuthorizationError(senderViolation);

        const { message, newState } = await createProposal({
          context: {
            cipherSuite: this.ciphersuite,
            authService: marmotAuthService,
            clientConfig: defaultMarmotClientConfig,
            externalPsks: {},
          },
          state: this.state,
          proposal: intent.proposal,
          // Handshake content is wired as MLS PublicMessage (see wire-format.ts).
          wireAsPublicMessage: true,
        });

        this.#rememberSent(message);
        const envelope = await wrap(message, this.state);
        return {
          kind: "proposal",
          envelope,
          pending: { kind: "proposal", newState, parentState: this.state },
        };
      }

      case "commit": {
        const groupData = getMarmotGroupView(this.state);
        if (!groupData) {
          throw new Error("MarmotGroupData not found in ClientState.");
        }

        if (!mayPrepareLocalCommit(this.#lifecycle)) {
          throw new Error(
            `Cannot prepare a commit while the group is ${this.#lifecycle}`,
          );
        }

        const context: ProposalContext = {
          state: this.state,
          ciphersuite: this.ciphersuite,
          groupData,
        };

        const newProposals = await this.#resolveCommitProposals(
          intent.extraProposals ?? [],
          context,
        );

        const guardedProposals = [
          ...Object.values(this.state.unappliedProposals).map(
            ({ proposal }) => proposal,
          ),
          ...newProposals,
        ];
        assertPreparation?.(guardedProposals);

        if (intent.proposalRefs) {
          for (const ref of intent.proposalRefs) {
            const proposalWithSender = this.state.unappliedProposals[ref];
            if (!proposalWithSender) {
              throw new Error(
                `Proposal reference not found in unappliedProposals: ${ref}`,
              );
            }
            // WR-05: an explicitly selected staged Add with an invalid proof
            // is refused rather than silently dropped from the commit.
            const refViolation = validateAddProposalAccountIdentityProofs(
              [proposalWithSender],
              this.ciphersuite.id,
            );
            if (refViolation) throw new CommitLegalityError(refViolation);
          }
        }

        const prepared = this.#prepareOutboundCommitProposals(
          this.state,
          groupData.adminPubkeys,
          newProposals,
        );

        const commitOptions: CreateCommitOptions = {
          // Handshake content is wired as MLS PublicMessage (see wire-format.ts).
          wireAsPublicMessage: true,
          ratchetTreeExtension: true,
        };

        if (prepared.extraProposals.length > 0) {
          commitOptions.extraProposals = prepared.extraProposals;
        }

        const parentState = this.state;
        const { commit, newState, welcome } = await createCommit({
          context: {
            cipherSuite: this.ciphersuite,
            authService: marmotAuthService,
            clientConfig: defaultMarmotClientConfig,
          },
          // WR-05: staged invalid Adds pruned, so never bundled by reference.
          state: prepared.commitState,
          ...commitOptions,
        });
        assertPreparation?.(guardedProposals);

        // D-01/D-02: validate the staged commit before it is wrapped or
        // published, and before the lifecycle transitions to PendingPublish.
        // The throw happens before the lifecycle transition below, so the
        // engine is left in Stable with no pending state and no staged commit
        // to roll back.
        this.#assertStagedCommitLegal(
          parentState,
          newState,
          prepared.committedWithSenders,
          Number(parentState.privatePath.leafIndex),
        );

        this.#rememberSent(commit);
        const envelope = await wrap(commit, this.state);
        assertPreparation?.(guardedProposals);

        this.#transitionLifecycle(
          groupLifecycleStates.pendingPublish,
          "begin_pending",
          "commit",
        );
        this.#stagedCommit = {
          parentTag: bytesToHex(parentState.confirmationTag),
          sourceEpoch: Number(parentState.groupContext.epoch),
          childTag: bytesToHex(newState.confirmationTag),
          contentId: contentDedupId(commit),
        };

        return {
          kind: "groupEvolution",
          envelope,
          welcome,
          pending: {
            kind: "commit",
            newState,
            parentState,
            commitMessage: commit,
            ownCommitStamp: this.#ownCommitStamp(commit, prepared),
          },
        };
      }

      case "foundingAdd": {
        // D-01/D-02, FOUND-01/02/03: a founding Current-profile Add commit
        // (epoch 0 -> 1) merged locally with no group-message publication
        // obligation (refs/marmot/protocol-core/joining.md lines 21-30 — "the
        // founding-creation exception"). Modelled on `case "commit"` above:
        // identical proposal preparation and the identical
        // `#assertStagedCommitLegal` gate (FOUND-02), so this cannot drift
        // from ordinary commit legality. The caller (D-01) is expected to
        // hand `pending` straight to `confirmPublished()` in the same
        // uninterrupted continuation, with no intervening `await` — that
        // invariant is convention, not enforced by this method (R-01).
        const parentState = this.state;
        const parentLifecycle = this.#lifecycle;
        const parentRevision = this.#mutationRevision;
        const groupData = getMarmotGroupView(parentState);
        if (!groupData) {
          throw new Error("MarmotGroupData not found in ClientState.");
        }

        if (!mayPrepareLocalCommit(this.#lifecycle)) {
          throw new Error(
            `Cannot prepare a commit while the group is ${this.#lifecycle}`,
          );
        }

        // CR-03 (10-REVIEW.md / 10-VERIFICATION.md truth 2, FOUND-02
        // "PARTIAL"): `SendIntent` is public through the `./engine` subpath,
        // so this cannot rely on `GroupFactory` being the only caller. Per
        // refs/marmot/protocol-core/publish-lifecycle.md line 77, "the
        // empty-obligation exception is limited to the epoch-0 creation and,
        // when applicable, its immediately following founding Add Commit" --
        // every subsequent Commit follows the normal publish-before-apply
        // rule. MDK keeps the founding Add internal to `do_create_group`
        // (refs/mdk/crates/cgka-engine/src/group_lifecycle.rs), so that
        // invariant is structural there; here it must be enforced in the
        // case itself. Every check below runs before any await, any
        // proposal resolution and any `createCommit`, so a refusal leaves no
        // staged state, no lifecycle transition and no
        // `#stagedCommitParentEpoch` pin -- invoked on a live group past
        // epoch 0, this is exactly the public-surface silent-fork hazard
        // CR-03 closes.
        if (parentState.groupContext.epoch !== 0n) {
          throw new Error(
            `foundingAdd: only legal at epoch 0 (the founding-creation exception); group is at epoch ${parentState.groupContext.epoch}`,
          );
        }
        const occupiedLeaves = this.#occupiedLeafIndices(parentState);
        if (
          occupiedLeaves.length !== 1 ||
          occupiedLeaves[0] !== Number(parentState.privatePath.leafIndex)
        ) {
          throw new Error(
            `foundingAdd: requires a one-member group whose sole leaf is the local member; tree has ${occupiedLeaves.length} occupied leaves`,
          );
        }
        const unappliedCount = Object.keys(
          parentState.unappliedProposals,
        ).length;
        if (unappliedCount > 0) {
          throw new Error(
            `foundingAdd: requires no unapplied proposals; ${unappliedCount} staged`,
          );
        }

        const context: ProposalContext = {
          state: parentState,
          ciphersuite: this.ciphersuite,
          groupData,
        };

        const newProposals = await this.#resolveCommitProposals(
          intent.extraProposals,
          context,
        );

        this.#assertFoundingPreparation(
          parentState,
          parentLifecycle,
          parentRevision,
        );

        // No `proposalRefs` handling here: the intent has no such field, and
        // this is now enforced above -- the no-unapplied-proposals check
        // means there are no staged proposals to bundle by reference at the
        // point a foundingAdd is legal to invoke (CR-03).

        // CR-03: the Add-only rule applies to the intent's own, resolved
        // proposals only -- NOT to `prepared.extraProposals` /
        // `prepared.committedProposals` below, which may gain an
        // engine-generated admin-policy splice (`#adminPolicySpliceFor` via
        // `#prepareOutboundCommitProposals`). That splice is not
        // caller-supplied and remains validated by the shared
        // `#assertStagedCommitLegal` gate.
        if (newProposals.length === 0) {
          throw new Error("foundingAdd: requires at least one Add proposal");
        }
        const nonAddProposal = newProposals.find(
          (p) => p.proposalType !== defaultProposalTypes.add,
        );
        if (nonAddProposal) {
          throw new Error(
            `foundingAdd: may only carry Add proposals; got proposal type ${nonAddProposal.proposalType}`,
          );
        }

        const prepared = this.#prepareOutboundCommitProposals(
          parentState,
          groupData.adminPubkeys,
          newProposals,
        );

        const commitOptions: CreateCommitOptions = {
          // Handshake content is wired as MLS PublicMessage (see wire-format.ts).
          wireAsPublicMessage: true,
          ratchetTreeExtension: true,
        };

        if (prepared.extraProposals.length > 0) {
          commitOptions.extraProposals = prepared.extraProposals;
        }

        const { commit, newState, welcome } = await createCommit({
          context: {
            cipherSuite: this.ciphersuite,
            authService: marmotAuthService,
            clientConfig: defaultMarmotClientConfig,
          },
          // WR-05: staged invalid Adds pruned, so never bundled by reference.
          state: prepared.commitState,
          ...commitOptions,
        });

        this.#assertFoundingPreparation(
          parentState,
          parentLifecycle,
          parentRevision,
        );

        // D-01/D-02: validate the staged commit before any lifecycle
        // transition — the identical FOUND-02 gate `case "commit"` and `case
        // "selfUpdate"` call, with the same argument order. The throw
        // happens before the lifecycle transition below, so the engine is
        // left in Stable with no pending state and no staged commit to roll
        // back.
        this.#assertStagedCommitLegal(
          parentState,
          newState,
          prepared.committedWithSenders,
          Number(parentState.privatePath.leafIndex),
        );

        // FOUND-01: unlike `case "commit"`, the peeler's transport-envelope
        // wrap method is deliberately never invoked for a founding Add. Per
        // refs/marmot/protocol-core/joining.md lines 21-30, the founding Add
        // "has no group-message publication obligation because no
        // pre-existing peer needs it" — and per MDK's own
        // `do_create_group` comment (refs/mdk/crates/cgka-engine/src/group_lifecycle.rs),
        // publishing it would make every invitee's Welcome-before-commit
        // processing bounce with `AlreadyAtEpoch`. FOUND-01 is satisfied by
        // never constructing the transport envelope at all, not by building
        // one and leaving it unpublished.

        if (welcome === undefined) {
          throw new Error(
            "foundingAdd: createCommit produced no Welcome for a founding Add that adds members",
          );
        }

        this.#transitionLifecycle(
          groupLifecycleStates.pendingPublish,
          "begin_pending",
          "foundingAdd",
        );
        this.#rememberSent(commit);
        this.#stagedCommit = {
          parentTag: bytesToHex(parentState.confirmationTag),
          sourceEpoch: Number(parentState.groupContext.epoch),
          childTag: bytesToHex(newState.confirmationTag),
          contentId: contentDedupId(commit),
        };

        return {
          kind: "foundingGroupCreated",
          welcome,
          pending: {
            // D-01: reuses the existing "commit" literal on purpose, so
            // `confirmPublished()` is not modified by this plan.
            kind: "commit",
            newState,
            parentState,
            commitMessage: commit,
            ownCommitStamp: this.#ownCommitStamp(commit, prepared),
          },
        };
      }

      case "selfUpdate": {
        const parentState = this.state;

        // WR-17: a selfUpdate IS a commit — it advances the epoch and produces
        // a new confirmation tag — so it runs the same lifecycle gate as
        // `case "commit"`. Without it, a selfUpdate issued while another commit
        // is staged in PendingPublish builds a second commit off the same
        // parent and whichever `confirmPublished` lands second silently
        // overwrites the other's state, forking the group against itself.
        if (!mayPrepareLocalCommit(this.#lifecycle)) {
          throw new Error(
            `Cannot prepare a commit while the group is ${this.#lifecycle}`,
          );
        }

        // CR-03: `extraProposals: []` does NOT make this a proposal-free
        // commit. `createCommit` bundles every entry of
        // `state.unappliedProposals` by reference in addition to
        // `extraProposals`, so a selfUpdate can carry a peer's Remove that
        // de-leafs the last admin account, or an AppDataUpdate rewriting the
        // dictionary. This seam therefore runs the SAME D-05 auto-coupling
        // splice, D-07 depletion guard, and D-01/D-02 legality check as
        // `case "commit"` — otherwise the engine would wrap and publish a
        // commit that its own inbound seam (`ingest.ts`) and every conformant
        // peer reject (the mdk#707 "guard on one seam only" bug class).
        //
        // `MarmotGroup.selfUpdate()` is public and non-admin-callable, and
        // per refs/marmot/protocol-core/joining.md it is called right after
        // joining from a Welcome — a
        // moment when staged proposals from other members are plausible.
        const groupData = getMarmotGroupView(parentState);
        if (!groupData) {
          throw new Error("MarmotGroupData not found in ClientState.");
        }
        const prepared = this.#prepareOutboundCommitProposals(
          parentState,
          groupData.adminPubkeys,
          [],
        );

        const { commit, newState } = await createCommit({
          context: {
            cipherSuite: this.ciphersuite,
            authService: marmotAuthService,
            clientConfig: defaultMarmotClientConfig,
          },
          // WR-05: staged invalid Adds pruned, so never bundled by reference.
          state: prepared.commitState,
          // Handshake content is wired as MLS PublicMessage (see wire-format.ts).
          wireAsPublicMessage: true,
          ratchetTreeExtension: true,
          extraProposals: prepared.extraProposals,
        });

        this.#assertStagedCommitLegal(
          parentState,
          newState,
          prepared.committedWithSenders,
          Number(parentState.privatePath.leafIndex),
        );

        // WR-17: same post-staging bookkeeping as `case "commit"` — the
        // throw above happens first, so a rejected selfUpdate leaves the
        // engine Stable with nothing to roll back. The parent-epoch pin keeps
        // retained pruning from dropping the epoch this commit branches from
        // while its publish is unconfirmed.
        this.#rememberSent(commit);
        const envelope = await wrap(commit, this.state);

        this.#transitionLifecycle(
          groupLifecycleStates.pendingPublish,
          "begin_pending",
          "selfUpdate",
        );
        this.#stagedCommit = {
          parentTag: bytesToHex(parentState.confirmationTag),
          sourceEpoch: Number(parentState.groupContext.epoch),
          childTag: bytesToHex(newState.confirmationTag),
          contentId: contentDedupId(commit),
        };

        // CR-09: carry `parentState` and `commitMessage` so `confirmPublished`
        // can record this commit into retained history and the fork tree. A
        // selfUpdate that is only `#setState`d leaves the tree with no node for
        // the new tip, which makes `GroupRegistry.#loadHistory` discard the
        // whole persisted fork history on the next load.
        return {
          kind: "selfUpdate",
          envelope,
          pending: {
            kind: "selfUpdate",
            newState,
            parentState,
            commitMessage: commit,
            ownCommitStamp: this.#ownCommitStamp(commit, prepared),
          },
        };
      }
    }
  }

  /**
   * Resolves the exact proposal union `createCommit` will commit, applies the
   * D-05 coupling splice once, and runs the same actor authorization callback
   * used by inbound processing before MLS construction begins.
   *
   * Unapplied proposals remain references in `createCommit`; selected refs are
   * therefore validated by the caller but are never copied into
   * `extraProposals`. This preserves proposal identity and prevents a selected
   * reference from being counted a second time as a by-value proposal.
   */
  /** Resolve all inputs before legality checks or staging any commit output. */
  async #resolveCommitProposals(
    inputs: CommitProposalInputs,
    context: ProposalContext,
  ): Promise<Proposal[]> {
    const proposals: Proposal[] = [];
    for (const entry of inputs) {
      const items = Array.isArray(entry) ? entry : [entry];
      if (items.length === 0) throw new Error("Empty proposal input array");
      for (const item of items) {
        const result = typeof item === "function" ? await item(context) : item;
        const resolved = Array.isArray(result) ? result : [result];
        if (resolved.length === 0)
          throw new Error("Empty proposal builder result");
        for (const proposal of resolved) {
          if (
            !proposal ||
            Array.isArray(proposal) ||
            typeof proposal !== "object" ||
            !Number.isInteger(proposal.proposalType) ||
            proposal.proposalType < 0 ||
            proposal.proposalType > 0xffff
          ) {
            throw new Error("Malformed proposal input or builder result");
          }
          const payloadKeys: Record<number, string> = {
            [defaultProposalTypes.add]: "add",
            [defaultProposalTypes.update]: "update",
            [defaultProposalTypes.remove]: "remove",
            [defaultProposalTypes.psk]: "psk",
            [defaultProposalTypes.reinit]: "reinit",
            [defaultProposalTypes.external_init]: "externalInit",
            [defaultProposalTypes.group_context_extensions]:
              "groupContextExtensions",
            [appDataUpdateProposalType]: "appDataUpdate",
          };
          const payloadKey = payloadKeys[proposal.proposalType];
          if (payloadKey) {
            const payload: unknown = Reflect.get(proposal, payloadKey);
            if (
              !payload ||
              typeof payload !== "object" ||
              Array.isArray(payload)
            ) {
              throw new Error("Malformed proposal payload");
            }
          } else if (
            !isSelfRemoveProposal(proposal) &&
            !(
              "proposalData" in proposal &&
              proposal.proposalData instanceof Uint8Array
            )
          ) {
            throw new Error("Malformed custom proposal payload");
          }
          proposals.push(proposal);
        }
      }
    }
    return proposals;
  }

  #prepareOutboundCommitProposals(
    state: ClientState,
    adminPubkeys: readonly string[],
    byValueProposals: readonly Proposal[],
  ): {
    extraProposals: Proposal[];
    committedProposals: Proposal[];
    committedWithSenders: ProposalWithSender[];
    committer: string;
    priority: CommitOrderingPriority;
    /**
     * The state `createCommit` must build from: `state` with any staged Add
     * proposal carrying an invalid `0x8009` proof pruned from
     * `unappliedProposals` (WR-05), so it is never bundled by reference.
     */
    commitState: ClientState;
  } {
    const actorLeaf = state.privatePath.leafIndex as LeafIndex;
    const actorPubkey = getCredentialPubkey(
      getCredentialFromLeafIndex(state.ratchetTree, actorLeaf),
    );

    const imageOutcome = validateGroupImageLegality({
      parentState: state,
      proposals: [
        ...Object.values(state.unappliedProposals),
        ...byValueProposals,
      ],
      committerLeafIndex: Number(actorLeaf),
    });
    if (imageOutcome.kind === "violation")
      throw new CommitLegalityError(imageOutcome.violation);
    if (imageOutcome.kind === "undecidable")
      throw new CommitLegalityError({
        reason: "component-integrity",
        detail: imageOutcome.detail,
      });

    // WR-05/CR-02: `createCommit` bundles every unapplied proposal by
    // reference, so refusing the commit over a staged inadmissible proposal
    // would block every local commit (including selfUpdate and the
    // self_remove auto-commit) for the rest of the epoch. Such a proposal can
    // only be staged by an older build or a rewind onto a pre-upgrade
    // snapshot; it is dropped from the commit instead, mirroring MDK's
    // discard of invalid standalone proposals.
    const commitState = withoutInadmissibleStagedProposals(
      state,
      this.ciphersuite.id,
    );
    const referenced: ProposalWithSender[] = Object.values(
      commitState.unappliedProposals,
    );
    const localByValue: ProposalWithSender[] = byValueProposals.map(
      (proposal) => ({ proposal, senderLeafIndex: Number(actorLeaf) }),
    );
    const committedWithSenders = [...referenced, ...localByValue];

    // D-08/D-04: pre-apply Add-proof symmetry with the inbound admin
    // callback -- a raw Add this call passes by value is refused with the
    // identical structured violation the inbound seam uses (staged references
    // were already pruned above). #assertStagedCommitLegal remains the
    // post-apply backstop.
    const addViolation = validateAddProposalAccountIdentityProofs(
      localByValue,
      this.ciphersuite.id,
    );
    if (addViolation) throw new CommitLegalityError(addViolation);

    const committedProposals = committedWithSenders.map((p) => p.proposal);
    const extraProposals = [...byValueProposals];

    const adminPolicySplice = this.#adminPolicySpliceFor(
      state,
      adminPubkeys,
      committedProposals,
    );
    if (adminPolicySplice) {
      extraProposals.push(adminPolicySplice);
      committedProposals.push(adminPolicySplice);
      committedWithSenders.push({
        proposal: adminPolicySplice,
        senderLeafIndex: Number(actorLeaf),
      });
    }

    const dictionaryLast = dictionaryLastRepairFor(
      state,
      committedProposals,
      referenced.map((p) => p.proposal),
    );
    if (dictionaryLast) {
      extraProposals.unshift(dictionaryLast);
      committedProposals.unshift(dictionaryLast);
      committedWithSenders.unshift({
        proposal: dictionaryLast,
        senderLeafIndex: Number(actorLeaf),
      });
    }

    // CR-02: the SAME pre-apply payload gate every inbound seam runs, on the
    // exact proposal union `createCommit` will bundle (staged references +
    // by-value + the D-05 splice). Without it the send path published — and,
    // via confirmPublished, locally applied and recorded into retained history
    // and the fork tree — commits that its own ingest and every conformant
    // peer reject: permanent divergence with no error surfaced. That is the
    // mdk#707 "a guard that exists on one seam only" class this phase closes
    // inbound. Staged proposals were pruned above, so a violation here is
    // attributable either to what this call supplied or to a batch-level rule
    // (for example a duplicate component id) that pruning must not decide.
    const payloadViolation = validatePreApplyProposals(
      committedWithSenders,
      this.ciphersuite.id,
      requiredComponentIdsOf(state),
    );
    if (payloadViolation) throw new CommitLegalityError(payloadViolation);

    const authorization = decideCommitAuthorization({
      actorPubkey,
      actorLeafIndex: Number(actorLeaf),
      adminPubkeys,
      proposals: committedWithSenders,
    });
    if (!authorization.authorized) {
      throw new Error(
        "Not a group admin. Non-admins may only commit a self-update-only or self_remove-only commit. Wait for the staged proposal to be committed, or ask an admin to commit it.",
      );
    }

    return {
      extraProposals,
      committedProposals,
      committedWithSenders,
      committer: actorPubkey,
      priority: commitOrderingPriority(committedWithSenders),
      commitState,
    };
  }

  /** Captures recovery evidence from the exact staged public commit. */
  #ownCommitStamp(
    commit: MlsMessage,
    prepared: { committer: string; priority: CommitOrderingPriority },
  ): OwnCommitConvergenceStamp {
    if (
      commit.wireformat !== wireformats.mls_public_message ||
      commit.publicMessage.content.contentType !== contentTypes.commit
    )
      throw new Error("Own commit stamp requires a public MLS commit");
    const consumedProposalRefs = commit.publicMessage.content.commit.proposals
      .filter(
        (entry) => entry.proposalOrRefType === proposalOrRefTypes.reference,
      )
      .map((entry) => entry.reference.slice());
    return {
      committer: prepared.committer,
      priority: prepared.priority,
      consumedProposalRefs,
    };
  }

  /**
   * D-05/D-06/D-07/D-08: the shared admin-leaf-coupling guard both
   * commit-producing send seams (`case "commit"` and `case "selfUpdate"`) run
   * before `createCommit`. Returns the admin-policy `AppDataUpdate` proposal
   * that MUST be spliced into this commit so the resulting epoch stays legal,
   * or `undefined` when no admin account loses its last member leaf.
   *
   * `committedProposals` is the already-normalized exact proposal union from
   * {@link #prepareOutboundCommitProposals}. It includes every unapplied
   * reference exactly once plus caller-supplied by-value proposals.
   *
   * Deliberately EXCLUDES `selfRemoveProposalType` entries (SelfRemove
   * carve-out, Pitfall 4): a SelfRemove must not trigger auto-coupling or the
   * depletion guard. An admin's SelfRemove is already refused by
   * `createAdminCommitPolicyCallback`, and a non-admin's SelfRemove cannot
   * change the admin set.
   *
   * @throws AdminDepletionError when the commit would leave the resulting
   * epoch with no surviving admin account (D-07) — refused before any staging,
   * before `createCommit`, and before the wrong-layer `encodeAdminPolicyV1`
   * "at least one admin" error could fire.
   * @see refs/mdk/crates/cgka-engine/src/message_processor/send.rs `do_send_remove_members`
   */
  #adminPolicySpliceFor(
    state: ClientState,
    currentAdmins: readonly string[],
    committedProposals: readonly Proposal[],
  ): Proposal | undefined {
    const removedLeaves = new Set<number>();
    for (const proposal of committedProposals) {
      if (
        proposal.proposalType === defaultProposalTypes.remove &&
        "remove" in proposal
      ) {
        removedLeaves.add(Number(proposal.remove.removed));
      }
    }
    if (removedLeaves.size === 0) return undefined;

    // D-08: account-level survival — an account survives if at least one of
    // its leaves is NOT in removedLeaves; leaf-level would diverge the moment
    // an account has two leaves, which the wire format already permits.
    const survivingAccounts = new Set<string>();
    for (const pubkey of getGroupMemberPubkeys(state)) {
      const leaves = getPubkeyLeafNodeIndexes(state, pubkey);
      if (leaves.some((leaf) => !removedLeaves.has(leaf))) {
        survivingAccounts.add(pubkey);
      }
    }

    const resultingAdmins = currentAdmins.filter((pk) =>
      survivingAccounts.has(pk),
    );

    if (currentAdmins.length > 0 && resultingAdmins.length === 0) {
      throw new AdminDepletionError(currentAdmins.length);
    }

    // D-05 splice: same commit — never a follow-up commit.
    if (resultingAdmins.length === currentAdmins.length) return undefined;

    return {
      proposalType: appDataUpdateProposalType,
      appDataUpdate: {
        componentId: GROUP_ADMIN_POLICY_COMPONENT_ID,
        operation: "update",
        update: encodeAdminPolicyV1(resultingAdmins),
      },
    };
  }

  /**
   * D-01/D-02: the shared send/staging commit-legality gate, run by both
   * commit-producing send seams against the SAME proposal union
   * `createCommit` actually bundles — the by-reference unapplied proposals
   * plus this call's `byValueProposals` (including any spliced admin-policy
   * update).
   *
   * Validating only `byValueProposals` would be a false-positive generator: a
   * caller who staged an AppDataUpdate proposal separately and committed with
   * no explicit refs has it bundled by reference, and the integrity validator
   * would otherwise see a dictionary change with no backing op.
   *
   * `committerLeafIndex` is always defined on this local send path (both
   * callers pass `Number(parentState.privatePath.leafIndex)`), so an
   * `undecidable` outcome (Phase 9, D-03) is unreachable in practice — every
   * changed leaf is attributable to the committer's own index at minimum.
   * There is no deferral disposition on a synchronous send (unlike inbound
   * ingest or fork recovery, there is no pool to hold this in), so failing
   * closed with the same `CommitLegalityError` is the only correct local
   * behavior if it were ever reached.
   *
   * @throws CommitLegalityError carrying the structured violation.
   */
  #assertStagedCommitLegal(
    parentState: ClientState,
    resultingState: ClientState,
    committedProposals: readonly ProposalWithSender[],
    committerLeafIndex: number,
  ): void {
    const outcome = validateCommitLegality({
      parentState,
      resultingState,
      proposals: committedProposals,
      committerLeafIndex,
    });
    switch (outcome.kind) {
      case "legal":
        return;
      case "violation":
        throw new CommitLegalityError(outcome.violation);
      case "undecidable":
        throw new CommitLegalityError({
          reason: "account-identity-proof",
          detail: outcome.detail,
          proofReason: "unattributable-leaf",
        });
    }
  }

  /** Restore an unapplied, locally persisted exact publish obligation. */
  restorePendingPublication(pending: PendingState): void {
    this.#assertMutationAllowed();
    if (
      !pending.parentState ||
      !pending.commitMessage ||
      !pending.ownCommitStamp ||
      (pending.kind !== "commit" && pending.kind !== "selfUpdate")
    )
      throw new Error("Incomplete pending publication recovery state");
    const parentTag = bytesToHex(pending.parentState.confirmationTag);
    if (
      this.#lifecycle !== groupLifecycleStates.stable ||
      mediaSourceStateToken(pending.parentState) !==
        mediaSourceStateToken(this.#state) ||
      framedEpoch(pending.commitMessage) !==
        pending.parentState.groupContext.epoch ||
      bytesToHex(pending.newState.groupContext.groupId) !==
        bytesToHex(this.#state.groupContext.groupId) ||
      bytesToHex(pending.parentState.groupContext.groupId) !==
        bytesToHex(this.#state.groupContext.groupId) ||
      pending.newState.groupContext.epoch !==
        this.#state.groupContext.epoch + 1n
    )
      throw new Error("Pending publication does not match canonical parent");
    this.#rememberSent(pending.commitMessage);
    this.#pendingConfirmations.add(pending);
    this.#stagedCommit = {
      parentTag,
      sourceEpoch: Number(pending.parentState.groupContext.epoch),
      childTag: bytesToHex(pending.newState.confirmationTag),
      contentId: contentDedupId(pending.commitMessage),
    };
    this.#transitionLifecycle(
      groupLifecycleStates.pendingPublish,
      "restore_pending",
      pending.kind,
    );
  }

  /**
   * Applies staged state after publish confirmation (publish-before-apply).
   *
   * CR-09: `selfUpdate` takes the identical path to `commit` — it is a commit
   * in every sense that matters here (it advances the epoch and produces a new
   * confirmation tag), so it must be recorded into retained history and the
   * fork tree. Recording it only via `#setState` left `RetainedHistoryStore`
   * with no `stateAt(newEpoch)` (so `resolveFork` could never rebuild across a
   * selfUpdate) and the tree with no node for the new tip (so the next
   * `GroupRegistry.#loadHistory` discarded the entire persisted fork history).
   * Since `refs/marmot/protocol-core/joining.md` tells clients to selfUpdate
   * immediately after joining from a Welcome, the normal join path destroyed
   * its own convergence persistence.
   */
  confirmPublished(pending: PendingState): StateNotification[] {
    this.#assertMutationAllowed();
    this.#pendingConfirmations.delete(pending);
    if (pending.kind === "commit" || pending.kind === "selfUpdate") {
      if (!pending.parentState || !pending.commitMessage) {
        throw new Error(
          "Commit pending state requires parentState and commitMessage",
        );
      }

      const fromEpoch = Number(pending.parentState.groupContext.epoch);
      const toEpoch = Number(pending.newState.groupContext.epoch);
      this.#transitionLifecycle(
        groupLifecycleStates.merging,
        "publish_confirmed",
        pending.kind,
      );
      if (pending.terminalEvidence) {
        try {
          this.#transitionLifecycle(
            groupLifecycleStates.stable,
            "terminal_publish_retained",
            pending.kind,
          );
          this.#admitDisbandCandidate(
            pending.parentState,
            pending.commitMessage,
            pending.newState,
            pending.terminalEvidence,
          );
          this.#emitAudit({
            type: "epoch_confirmed",
            from_epoch: fromEpoch,
            to_epoch: toEpoch,
            pending_kind: pending.kind,
          });
          return [];
        } finally {
          this.#stagedCommit = undefined;
          this.#scheduleRetainedContinuation();
        }
      }
      try {
        this.#setState(pending.newState);
        this.#recordCommitNode(
          pending.parentState,
          pending.commitMessage,
          pending.newState,
          pending.ownCommitStamp,
        );
        const digest = commitDigest(
          encode(mlsMessageEncoder, pending.commitMessage),
        );
        let notifications: StateNotification[];
        try {
          notifications = deriveStateNotifications({
            parentState: pending.parentState,
            resultingState: pending.newState,
            commitDigest: digest,
          });
        } catch (error) {
          this.#log()(
            "state notification derivation failed for local commit: %o",
            error,
          );
          notifications = [];
        }
        this.#stateNotifications.record(digest, toEpoch, notifications);
        const horizon = this.#ledgerHorizon();
        if (horizon !== undefined) this.#stateNotifications.pruneBelow(horizon);
        this.#emitAudit({
          type: "epoch_confirmed",
          from_epoch: fromEpoch,
          to_epoch: toEpoch,
          pending_kind: pending.kind,
        });
        return notifications;
      } finally {
        this.#transitionLifecycle(
          groupLifecycleStates.stable,
          "merge_complete",
          pending.kind,
        );
        this.#stagedCommit = undefined;
        this.#scheduleRetainedContinuation();
      }
    }

    if (pending.kind === "proposal") {
      // The pending state is a snapshot from when the proposal was created.
      // Messages sent or ingested while it was being published have moved
      // the state on since, so installing the snapshot would undo them (own
      // and peers' ratchet generations, staged peer proposals, even a whole
      // epoch). Creating a PublicMessage proposal only adds it to
      // `unappliedProposals`, so merge just that entry into the current state,
      // and drop it if the epoch it was proposed in has ended.
      const staged = this.#stageConfirmedProposal(pending);
      if (!staged) return [];
      this.#setState(staged);
    } else this.#setState(pending.newState);
    // CR-08: a proposal WE staged must land in the tree node snapshot exactly
    // as an inbound one does (`ingest.ts` → `recordProposalStaged`). Without
    // this, the persisted snapshot for the current tip keeps
    // `unappliedProposals === {}` and a later commit that bundles this
    // proposal by reference becomes unvalidatable — and therefore unbuildable
    // as a candidate — after a restart.
    if (pending.kind === "proposal") this.#recordProposalStaged(this.#state);
    return [];
  }

  /**
   * The current state plus the proposal(s) a confirmed pending proposal
   * staged, or undefined when the group has left the proposal's epoch.
   */
  #stageConfirmedProposal(pending: PendingState): ClientState | undefined {
    const parent = pending.parentState;
    if (!parent) return pending.newState;
    const current = this.#state;
    if (
      current.groupContext.epoch !== parent.groupContext.epoch ||
      bytesToHex(current.confirmationTag) !== bytesToHex(parent.confirmationTag)
    ) {
      this.#log()(
        "dropping confirmed proposal from epoch %d: group is at epoch %d",
        Number(parent.groupContext.epoch),
        Number(current.groupContext.epoch),
      );
      return undefined;
    }
    const added = Object.entries(pending.newState.unappliedProposals).filter(
      ([ref]) => !Object.hasOwn(parent.unappliedProposals, ref),
    );
    return {
      ...current,
      unappliedProposals: {
        ...current.unappliedProposals,
        ...Object.fromEntries(added),
      },
    };
  }

  /**
   * Reverts lifecycle when a staged commit publish fails or is abandoned.
   * Covers both commit-producing seams (CR-09/WR-17): a selfUpdate now also
   * transitions to `PendingPublish`, so a failed publish must roll it back or
   * the engine would be stuck unable to prepare any further commit.
   */
  publishFailed(pending: PendingState): void {
    this.#assertMutationAllowed();
    this.#pendingConfirmations.delete(pending);
    if (pending.kind !== "commit" && pending.kind !== "selfUpdate") return;
    if (this.#lifecycle !== groupLifecycleStates.pendingPublish) return;
    const pendingEpoch = Number(pending.newState.groupContext.epoch);
    const restoredEpoch = Number(this.#state.groupContext.epoch);
    this.#emitAudit({
      type: "epoch_rolled_back",
      pending_epoch: pendingEpoch,
      restored_epoch: restoredEpoch,
      pending_kind: pending.kind,
    });
    this.#transitionLifecycle(
      groupLifecycleStates.stable,
      "publish_failed",
      pending.kind,
    );
    this.#stagedCommit = undefined;
    this.#scheduleRetainedContinuation();
  }

  /**
   * Ingests transport envelopes and applies MLS messages to group state.
   *
   * WR-04 — terminal facts after an envelope-free rewind: most results name
   * their triggering envelope, but a rewind driven entirely by pool replay or
   * by the persisted history tree has none. Such a rewind reports itself as
   * `appliedNotifications` results, which now carry `selectedTerminal` and
   * `removedFromGroup` so a consumer building its own transport can see a
   * disband selection or its own removal without reaching into engine state.
   *
   * A rewind that produced NO notifications yields no result at all, so those
   * two facts have nothing to ride on. Consumers that must not miss them —
   * rather than merely observe them — should re-read
   * {@link selectedDisbandEvidence} and `state.groupActiveState` after fully
   * draining this generator. The client layer (`MarmotGroup`,
   * `GroupSession`) already does exactly that.
   *
   * @yields DispositionedIngestResult - processing result plus inbound
   *   {@link @internet-privacy/marmot-ts/core!Disposition}.
   */
  async *ingest(
    envelopes: TEnvelope[],
    options?: { maxRetries?: number },
  ): AsyncGenerator<DispositionedIngestResult<TEnvelope>> {
    const leaveAdmission = await this.#enterAdmission();
    try {
      await this.#disbandHydrated;
      // WR-06 (D-11): the authoritative gate for direct engine callers (and
      // `driveConvergence`). Refuse every envelope before the pool re-feed, the
      // tree sweep, tree-fed re-convergence (whose witness gathering would peel
      // and process these refused envelopes), and the self_remove auto-commit
      // (whose send() would throw out of this generator). The same gate inside
      // `ingestEnvelopes` stays as the pipeline-level backstop.
      const profileSupport = this.profileSupport;
      if (profileSupport.kind === "unsupported") {
        for (const envelope of envelopes) {
          this.#emitIngestEntry(envelope);
          const skipped: IngestResult<TEnvelope> = {
            kind: "skipped",
            envelope,
            reason: "unsupported-profile",
          };
          const dispositioned = {
            ...skipped,
            disposition: ingestResultDisposition(skipped),
          };
          this.#emitIngestOutcome(dispositioned);
          yield dispositioned;
        }
        return;
      }
      if (!mayApplyRetainedInbound(this.#lifecycle)) {
        for (const envelope of envelopes)
          this.#retainedPassInput.push(envelope);
        return;
      }
      if (
        this.#convergencePass &&
        this.#now() >= this.#convergencePass.deadlineMs
      ) {
        for (const envelope of envelopes)
          this.#retainedPassInput.push(envelope);
        this.#closeConvergencePass();
        this.#scheduleRetainedContinuation();
        return;
      }
      // Track this batch's convergence signal (B5): whether it carried any
      // convergence-relevant input (commits / fork material), whether anything was
      // left undispositioned (a deferred commit ⇒ Resolving), and whether it hit a
      // blocking missing-anchor error (⇒ Blocked).
      let convergenceRelevant = false;
      let unresolved = false;
      let blocked = false;
      for (const envelope of envelopes) this.#emitIngestEntry(envelope);

      for await (const result of this.#ingestWithPool(envelopes, options)) {
        if (this.#isConvergenceRelevant(result)) convergenceRelevant = true;
        if (result.kind === "deferred") unresolved = true;
        if (
          result.kind === "skipped" &&
          result.reason === "missing-retained-anchor"
        )
          blocked = true;

        const dispositioned = {
          ...result,
          disposition: ingestResultDisposition(result),
        };
        this.#emitIngestOutcome(dispositioned);
        yield dispositioned;
        if (
          (result.kind === "processed" || result.kind === "removed") &&
          result.notifications !== undefined
        ) {
          for (const group of groupWithdrawnNotificationsByCommit(
            result.notifications,
          )) {
            const appliedNotifications = {
              kind: "appliedNotifications" as const,
              commitDigest: group.commitDigest,
              notifications: group.withdrawn,
            };
            const appliedDispositioned = {
              ...appliedNotifications,
              disposition: ingestResultDisposition(appliedNotifications),
            };
            this.#emitIngestOutcome(appliedDispositioned);
            yield appliedDispositioned;
          }
        }
      }

      // A convergence pass ran only if convergence-relevant input arrived; a batch
      // of pure application messages or lone proposals MUST NOT reset the
      // quiescence window or overwrite the last pass's status inputs.
      if (convergenceRelevant) {
        const nowMs = this.#now();
        this.#lastConvergenceRelevantInputMs = nowMs;
        this.admitConvergencePass();
        this.#lastPassUnresolved = unresolved;
        this.#lastPassBlocked = blocked;
        this.#onChanged?.();
        // The window just reset; arm the settle-check so queued outbound is
        // re-evaluated once it elapses (B5). Reschedules any prior pending check.
        this.#scheduleSettleCheck();
      }

      // After the batch, if this client is the deterministically-elected committer
      // for any pending self_remove proposals, build and stage a self_remove-only
      // commit (B6, member-departure.md). It is surfaced as an `autoCommit` result;
      // the layer that owns the transport publishes it (publish-before-apply).
      // WR-01: an auto-commit failure must never abort the public ingest()
      // generator after results have already been yielded — the caller's
      // trailing save() (`GroupSession.ingest`) would be skipped and the rest of
      // the batch lost. The client layer already treats a failed auto-commit as
      // retry-on-next-ingest, so log and continue.
      let auto: AutoCommitIngestResult<TEnvelope> | undefined;
      try {
        auto = await this.#maybeAutoCommitSelfRemoves();
      } catch (error) {
        this.#log()(
          "auto-commit of staged self_remove proposals failed: %o",
          error,
        );
      }
      if (auto) {
        const dispositioned = {
          ...auto,
          disposition: ingestResultDisposition(auto),
        };
        this.#emitIngestOutcome(dispositioned);
        yield dispositioned;
      }
    } finally {
      leaveAdmission();
    }
  }

  /**
   * Admits retained input into a later pass once lifecycle and the prior fixed
   * deadline permit it. Each call is a deterministic one-shot scheduler edge.
   */
  async driveConvergence(): Promise<DispositionedIngestResult<TEnvelope>[]> {
    const leaveAdmission = await this.#enterAdmission();
    try {
      if (!mayApplyRetainedInbound(this.#lifecycle)) return [];
      if (this.#convergencePass) {
        const cutoffMs = Math.min(
          this.#convergencePass.deadlineMs,
          this.#convergencePass.lastRelevantInputMs +
            this.#settlementQuiescenceMs,
        );
        if (this.#now() < cutoffMs) return [];
        this.#closeConvergencePass();
      }
      if (this.#disbandCandidates.size > 0) {
        await this.#settleDisbandCandidates();
        if (this.#lifecycle === groupLifecycleStates.disbanded) return [];
      }
      if (this.#retainedPassInput.length === 0) return [];
      const retained = this.#retainedPassInput.splice(0);
      this.admitConvergencePass();
      const results: DispositionedIngestResult<TEnvelope>[] = [];
      for await (const result of this.ingest(retained)) results.push(result);
      return results;
    } finally {
      leaveAdmission();
    }
  }

  /**
   * Runs the ingest pipeline, but instead of surfacing a decrypt failure as
   * terminal `unreadable`, holds the event in the {@link IngestionPool} and
   * retries the whole pool whenever the canonical tip advances (a new epoch may
   * unlock a pooled event's key). This is what lets a newer-epoch message that
   * streamed in before its commit be read once the commit arrives, across ingest
   * batches. Entries the tip ages past the retention window are finally surfaced
   * as terminal `unreadable`.
   */
  async *#ingestWithPool(
    envelopes: TEnvelope[],
    options?: { maxRetries?: number },
  ): AsyncGenerator<IngestResult<TEnvelope>> {
    const MAX_SWEEPS = 16;
    let pass = envelopes;
    let sweeps = 0;
    while (pass.length > 0) {
      const tipBefore = bytesToHex(this.#state.confirmationTag);
      for await (const result of ingestEnvelopes(
        this.#ingestContext(),
        pass,
        options,
      )) {
        if (result.kind === "unreadable" && result.decryptFailure) {
          const id = this.peeler.idOf(result.envelope);
          const admission = this.#pool.add(id, result.envelope);
          if (admission.kind === "refused") {
            this.#capacityRefusedInput.set(id, result.envelope);
            yield {
              kind: "refused",
              envelope: result.envelope,
              reason: "capacity",
            };
          }
          continue;
        }
        if (result.kind === "deferred") {
          const id = this.peeler.idOf(result.envelope);
          const admission = this.#pool.add(
            id,
            result.envelope,
            result.sourceEpoch,
            result.message,
          );
          if (admission.kind === "refused") {
            this.#capacityRefusedInput.set(id, result.envelope);
            yield {
              kind: "refused",
              envelope: result.envelope,
              reason: "capacity",
            };
            continue;
          }
          // Both retained and capacity-refused work remains visibly retryable;
          // neither path enters terminal wrapper deduplication.
          yield result;
          continue;
        }
        if (result.kind === "processed" || result.kind === "removed") {
          const id = this.peeler.idOf(result.envelope);
          this.#pool.remove(id);
          this.#capacityRefusedInput.delete(id);
        }
        yield result;
      }
      const tipAfter = bytesToHex(this.#state.confirmationTag);
      // Re-feed the pool only when the tip advanced — an unchanged tip would
      // reproduce the same failures. Bounded by MAX_SWEEPS per ingest call.
      if (tipAfter !== tipBefore && ++sweeps < MAX_SWEEPS) {
        const refused = [...this.#capacityRefusedInput.values()];
        this.#capacityRefusedInput.clear();
        pass = [...refused, ...this.#pool.envelopes()];
      } else pass = [];
    }

    // Tree-targeted sweep: read/apply pooled events against any retained fork or
    // past-epoch node state, so late-arriving old-epoch and divergent-fork
    // messages are read and all reachable forks are grown into the tree.
    if (this.#pool.size > 0) yield* this.#sweepTree();

    // Re-score the persisted forks and switch branches if a competitor now wins
    // — e.g. pooled/late fork material the sweep just grew into the tree, or a
    // fork that only lived on disk. On a switch, re-sweep once so messages held
    // on the now-canonical branch are delivered as `processed`. Witness envelopes
    // are this batch plus the pool, so re-convergence sees at least the witnesses
    // pool-replay recovery saw and never reverts a witness-boosted decision.
    //
    // Deliberate asymmetry (D-12/CONV-02, CONV-03): when canonical state is the
    // removedFromGroup tombstone, `ingestEnvelopes` above short-circuits fresh
    // transport input as `self-evicted` (D-13), so the pool re-feed loop is a
    // no-op for a removed group. This tree-fed re-convergence pass must still
    // run regardless — it evaluates already-retained/persisted fork material,
    // not fresh input — so a later rewind can supersede the removing commit and
    // clear the removal marker (CONV-03, plan 03-07).
    const tipBeforeReconverge = bytesToHex(this.#state.confirmationTag);
    yield* this.#reconvergeFromTree([...envelopes, ...this.#pool.envelopes()]);
    if (
      bytesToHex(this.#state.confirmationTag) !== tipBeforeReconverge &&
      this.#pool.size > 0
    )
      yield* this.#sweepTree();

    // Give up on entries aged past the retention window — surface them terminal.
    const evicted = this.#pool.evictStale(
      Number(this.#state.groupContext.epoch),
    );
    for (const entry of evicted) {
      yield {
        kind: "unreadable",
        envelope: entry.envelope,
        errors: [
          new Error(
            "ingestion pool gave up: undecryptable within the retention window",
          ),
        ],
      };
    }
  }

  /**
   * Reads/applies pooled events against retained history-tree node states (not
   * just the current tip): an app message that decrypts on a node is read
   * (`processed` if that node is on the canonical path, else `invalidated` per
   * M7); a commit/proposal is applied against its node to grow that fork into
   * the tree. Each `(event, node)` pair is tried at most once (memoized on the
   * pool entry); growing the tree can unlock further pooled events, so it loops
   * to a fixed point. This is the "read epoch-1 messages while on epoch 15" and
   * "capture every reachable fork" path.
   */
  async *#sweepTree(): AsyncGenerator<IngestResult<TEnvelope>> {
    const MAX_ITERS = 32;
    const log = this.#log();
    for (let iter = 0; iter < MAX_ITERS && this.#pool.size > 0; iter++) {
      const canonicalPath = new Set(
        this.#tree.path(bytesToHex(this.#state.confirmationTag)) ?? [],
      );
      // Recent epochs first — most pooled events sit near the current tip.
      const tags = this.#tree
        .tags()
        .sort(
          (a, b) => (this.#tree.epochOf(b) ?? 0) - (this.#tree.epochOf(a) ?? 0),
        );

      let progress = false;
      for (const entry of this.#pool.entries()) {
        for (const tag of tags) {
          if (entry.triedTags.has(tag)) continue;
          entry.triedTags.add(tag);
          const state = await this.#tree.stateAt(tag);
          if (!state) continue;

          let message: MlsMessage | undefined;
          try {
            const peeled = await this.peeler.peelGroupMessages(
              [entry.envelope],
              state,
            );
            message = peeled.read[0]?.message;
          } catch {
            message = undefined;
          }
          // Only framed messages (commit/proposal/application) are processable.
          if (
            !message ||
            (message.wireformat !== wireformats.mls_private_message &&
              message.wireformat !== wireformats.mls_public_message)
          )
            continue;

          const result = await this.#sweepResult(
            entry.envelope,
            tag,
            state,
            message,
            canonicalPath.has(tag),
            log,
          );
          if (!result) continue;
          this.#pool.remove(entry.id);
          progress = true;
          yield result;
          break;
        }
      }
      if (!progress) break;
    }
  }

  /**
   * Processes a pooled message that decrypted against retained node `tag` and
   * classifies the outcome. Returns `undefined` to keep trying other nodes (the
   * message did not process against this state); otherwise the ingest result.
   */
  async #sweepResult(
    envelope: TEnvelope,
    tag: string,
    state: ClientState,
    message: MlsMessage,
    onCanonical: boolean,
    log: Debugger,
  ): Promise<IngestResult<TEnvelope> | undefined> {
    // Narrow to a framed message (the caller already guards this).
    if (
      message.wireformat !== wireformats.mls_private_message &&
      message.wireformat !== wireformats.mls_public_message
    )
      return undefined;
    const isCommit = framedContentType(message) === contentTypes.commit;
    const contentId = contentDedupId(message);
    if (
      this.#sentContentIds.has(contentId) ||
      this.#seenContentIds.has(contentId)
    )
      return {
        kind: "skipped",
        envelope,
        message,
        reason: this.#sentContentIds.has(contentId) ? "self-echo" : "duplicate",
      };
    // D-09 symmetry: an invalid standalone Add must never be staged into a
    // non-canonical fork snapshot either, so the admin callback (which now
    // validates both commit-embedded and standalone Adds) runs for BOTH
    // framed-message kinds here, not just commits. withCapturedProposals is a
    // pure side channel -- see its docstring; no validation logic is added by
    // wrapping it.
    const capture = withCapturedProposals(
      this.#createAdminVerificationCallback(state),
    );
    capture.take();
    let result: ProcessMessageResult;
    try {
      result = await processMessage({
        context: {
          cipherSuite: this.ciphersuite,
          authService: marmotAuthService,
          clientConfig: defaultMarmotClientConfig,
          externalPsks: {},
        },
        state,
        message,
        callback: capture.callback,
      });
    } catch {
      return undefined; // decrypted but not processable against this node
    }
    const captured = capture.take();
    if (
      result.kind === "applicationMessage" ||
      (result.kind === "newState" && result.actionTaken === "accept")
    )
      this.#pool.bindReceiver(this.peeler.idOf(envelope), tag, message);

    if (result.kind === "newState") {
      if (result.actionTaken === "reject") {
        const violation = validatePreApplyProposals(
          captured.proposals,
          this.ciphersuite.id,
          requiredComponentIdsOf(state),
        );
        return {
          kind: "rejected",
          result,
          envelope,
          message,
          // WR-02: same fallback label as both ingest.ts rejection sites.
          reason: violation?.reason ?? "admin-policy",
          proofReason: violation?.proofReason,
        };
      }
      if (isCommit) {
        // CR-01: the same shared WIRE-03/CONV-01 legality adapter every other
        // commit seam runs (ingest.ts, fork-recovery.ts `resolveCandidateParent`,
        // the send path) — after processMessage, before the edge is grown
        // into the persisted tree. Without it an illegal commit that only
        // decrypts on a fork node would be recorded and reported `processed`,
        // and its edge would then pin tree-fed branch selection.
        let outcome: CommitLegalityOutcome;
        try {
          outcome = resolveCapturedCommitLegality(
            validateCommitLegality({
              parentState: state,
              resultingState: result.newState,
              proposals: captured.proposals,
              committerLeafIndex: captured.committerLeafIndex,
            }),
            captured,
          );
        } catch {
          // Mirrors resolveCandidateParent's `deferred`: keep it pooled.
          return undefined;
        }
        if (outcome.kind === "undecidable") {
          // Same keep-pooled idiom as the catch above: authorization cannot
          // yet be evaluated against this candidate parent (Phase 9, D-03).
          log(
            "sweep commit undecidable at node %s detail:%s",
            tag,
            outcome.detail,
          );
          return undefined;
        }
        if (outcome.kind === "violation") {
          const { violation } = outcome;
          log(
            "sweep commit rejected at node %s reason:%s detail:%s",
            tag,
            violation.reason,
            violation.detail,
          );
          return {
            kind: "rejected",
            result,
            envelope,
            message,
            reason: violation.reason,
            proofReason: violation.proofReason,
            leafIndex: violation.leafIndex,
          };
        }
      }
      try {
        if (isCommit) {
          // Grow this fork into the tree (capture it, off node `tag`).
          this.#tree.recordCommit(tag, message, result.newState);
        } else {
          // A proposal staged onto this node (its tag is unchanged).
          this.#tree.updateSnapshot(tag, result.newState);
        }
      } catch (error) {
        log("history tree sweep update failed: %o", error);
      }
      this.#rememberSeen(message);
      return { kind: "processed", result, envelope, message };
    }

    if (result.kind === "applicationMessage") {
      const sourceEpoch = framedEpoch(message);
      const tipEpoch = Number(this.#state.groupContext.epoch);
      if (
        sourceEpoch !== undefined &&
        Number.isSafeInteger(Number(sourceEpoch)) &&
        Number.isSafeInteger(tipEpoch) &&
        isAppPayloadExpired(
          Number(sourceEpoch),
          tipEpoch,
          this.#policy.appPayloadPastEpochLimit,
        )
      )
        return { kind: "skipped", envelope, message, reason: "past-epoch" };
      if (
        !isAuthenticApplicationMessage(result, state, log, "sweep", sourceEpoch)
      )
        return {
          kind: "skipped",
          envelope,
          message,
          reason: "invalid-app-payload",
        };
      // A read on the canonical path is delivered. One that only decrypts on a
      // non-canonical fork is HELD silently — retained in the pool, not surfaced —
      // until either we switch to that branch (a later sweep then delivers it as
      // `processed`, after `#applyForkResolution` resets the tried-tag memo) or it
      // ages out. Returning `undefined` keeps the entry pooled and moves on.
      // `invalidated` is reserved for retracting a payload previously delivered as
      // `accepted` when a rewind abandons its branch (`#applyForkResolution`).
      if (
        !onCanonical ||
        this.#state.groupActiveState.kind === "removedFromGroup"
      )
        return undefined;
      this.#rememberSeen(message);
      const mediaSource =
        state.groupContext.epoch === sourceEpoch
          ? state
          : this.retainedStates().find(
              (candidate) => candidate.groupContext.epoch === sourceEpoch,
            );
      const expiration = messageExpiration(result.message, state, sourceEpoch);
      {
        const deliveryState = mediaSource ?? state;
        const sourceTag = bytesToHex(deliveryState.confirmationTag);
        this.#delivered.record({
          epoch: Number(deliveryState.groupContext.epoch),
          stateTag: sourceTag,
          envelope,
          message,
          payload: result.message,
          expiration,
          ...this.#deliveryAttribution(sourceTag, envelope, result.message),
        });
      }
      this.#tree.updateSnapshot(tag, result.newState);
      if (expirationIsDue(expiration))
        return {
          kind: "skipped",
          envelope,
          message,
          reason: "expired-message",
        };
      return {
        kind: "processed",
        result,
        envelope,
        message,
        sourceParent: mediaSource
          ? mediaSourceStateToken(mediaSource)
          : undefined,
        expiration,
      };
    }

    return undefined;
  }

  /**
   * Whether an ingest result represents convergence-relevant input — a commit
   * (applied, rejected, deferred, or one that removed us), fork material
   * (past-epoch / beyond-anchor / missing-anchor skips), or a rewind retraction.
   * Application messages, lone proposals, self-echoes, our own staged
   * auto-commit, and undecryptable garbage are NOT convergence-relevant and MUST
   * NOT reset the quiescence window (B5; lone-proposal exemption darkmatter#154).
   */
  #isConvergenceRelevant(result: IngestResult<TEnvelope>): boolean {
    switch (result.kind) {
      case "processed":
      case "rejected":
        return framedContentType(result.message) === contentTypes.commit;
      case "deferred":
      case "refused":
      case "invalidated":
      case "removed":
        return true;
      case "stateInvalidated":
        // A rewind retraction is convergence-relevant, matching "invalidated".
        return true;
      case "stateRevalidated":
        return true;
      case "skipped":
        return (
          (result.reason === "past-epoch" &&
            (!result.message ||
              framedContentType(result.message) === contentTypes.commit)) ||
          result.reason === "beyond-anchor" ||
          result.reason === "missing-retained-anchor"
        );
      case "autoCommit":
      case "appliedNotifications":
      case "unreadable":
        return false;
    }
  }

  /**
   * Arms (or re-arms) the settle-check timer to fire when the quiescence window
   * since the last convergence-relevant input elapses (B5). Cancels any pending
   * check first, so a fresh input always restarts the window. A no-op when no
   * settle callback is wired (the engine has nothing to notify).
   *
   * `minDelayMs` floors the delay of a re-arm after an early wake, so a timer
   * that keeps firing before {@link #now} reaches the cutoff cannot spin.
   */
  #scheduleSettleCheck(minDelayMs = 0): void {
    if (!this.#onSettleCheck) return;
    if (this.#settleTimer !== undefined) {
      this.#scheduler.clearTimer(this.#settleTimer);
      this.#settleTimer = undefined;
    }
    const nowMs = this.#now();
    if (this.#lastConvergenceRelevantInputMs === undefined) return;
    const quiescenceAt =
      this.#lastConvergenceRelevantInputMs + this.#settlementQuiescenceMs;
    const cutoffAt = this.#convergencePass
      ? Math.min(quiescenceAt, this.#convergencePass.deadlineMs)
      : quiescenceAt;
    const delay = Math.max(minDelayMs, cutoffAt - nowMs);
    this.#settleTimer = this.#scheduler.setTimer(delay, () => {
      if (this.#retentionLease) {
        void this.#retentionLease.done.then(() => this.#runSettleCheck());
        return;
      }
      this.#settleTimer = undefined;
      // The timer may fire before the injected clock reaches the cutoff (a
      // different clock source, or timer coarsening). Waking the owner now
      // would see Syncing and arm nothing, stranding queued outbound (#109);
      // re-arm for the remainder of the window instead.
      if (this.#now() < cutoffAt) {
        this.#scheduleSettleCheck(1);
        return;
      }
      if (this.#convergencePass) this.#closeConvergencePass();
      // Fire-and-forget; the owner's drain handles and logs its own errors.
      void this.#runSettleCheck();
    });
  }

  #closeConvergencePass(): void {
    this.#assertMutationAllowed();
    this.#convergencePass = undefined;
    if (this.#lastConvergenceRelevantInputMs !== undefined)
      this.#lastConvergenceRelevantInputMs = Math.min(
        this.#lastConvergenceRelevantInputMs,
        this.#now() - this.#settlementQuiescenceMs,
      );
    if (this.#settleTimer !== undefined) {
      this.#scheduler.clearTimer(this.#settleTimer);
      this.#settleTimer = undefined;
    }
  }

  /** Wakes the owner after an unsafe publish lifecycle returns to Stable. */
  #scheduleRetainedContinuation(): void {
    if (!this.#onSettleCheck || this.#retainedPassInput.length === 0) return;
    if (this.#settleTimer !== undefined)
      this.#scheduler.clearTimer(this.#settleTimer);
    this.#settleTimer = this.#scheduler.setTimer(0, () => {
      this.#settleTimer = undefined;
      void this.#runSettleCheck();
    });
  }

  #runSettleCheck(): Promise<void> {
    if (this.#retentionLease)
      return this.#retentionLease.done.then(() => this.#runSettleCheck());
    // Preserve synchronous wakeup timing; own the callback until any returned promise settles.
    this.#activeAdmissions++;
    try {
      this.#onChanged?.();
      return Promise.resolve(this.#onSettleCheck?.()).finally(async () => {
        this.#activeAdmissions--;
        if (!this.#activeAdmissions) await completeSettledRetentionOwner(this);
      });
    } catch (error) {
      this.#activeAdmissions--;
      throw error;
    }
  }

  /**
   * Releases engine resources — currently the pending settle-check timer.
   * Called on group teardown (destroy/unload) so no timer outlives the group.
   */
  dispose(): void {
    if (this.#settleTimer !== undefined) {
      this.#scheduler.clearTimer(this.#settleTimer);
      this.#settleTimer = undefined;
    }
  }

  /**
   * If pending proposals are exactly a set of `self_remove`s this client is
   * elected to commit (lowest eligible leaf, {@link decideAutoCommit}), builds
   * and stages a `self_remove`-only commit by reference. Returns the staged
   * commit for the caller to publish, or `undefined` when this client should
   * just observe.
   */
  async #maybeAutoCommitSelfRemoves(): Promise<
    AutoCommitIngestResult<TEnvelope> | undefined
  > {
    if (!mayPrepareLocalCommit(this.#lifecycle)) return undefined;
    // WR-06: send() refuses every intent for a group outside the current
    // profile, so an elected auto-commit would only throw.
    if (this.profileSupport.kind === "unsupported") return undefined;
    // WR-01: send() also throws DisbandingError while a disband request is
    // pending, and publishFailed() restores Stable while LEAVING the request
    // pending — so without this, any inbound self_remove arriving after a
    // failed disband publish throws out of the public ingest() generator.
    if (this.#disbandRequest?.status === "pending") return undefined;

    const state = this.#state;
    // WR-05/CR-02: a staged inadmissible proposal is pruned from every local
    // commit, so it must not turn an otherwise self_remove-only set into a
    // "mixed" one.
    const unapplied = Object.values(
      withoutInadmissibleStagedProposals(state, this.ciphersuite.id)
        .unappliedProposals,
    );
    if (unapplied.length === 0) return undefined;

    // createCommit bundles ALL unapplied proposals by reference, so only
    // auto-commit when every pending proposal is a self_remove — otherwise we
    // would fold foreign proposals into a commit that is no longer
    // self_remove-only. Mixed sets are left for an admin's explicit commit.
    if (!unapplied.every((p) => isSelfRemoveProposal(p.proposal)))
      return undefined;

    // WR-01: read ONLY the admin policy, exactly as the inbound admin gate
    // does (`#createAdminVerificationCallback`). `getMarmotGroupView` decodes
    // every cosmetic component inside one try and returns null if ANY of them
    // is malformed — which would compute `anyLeaverIsActiveAdmin` against an
    // EMPTY admin set, letting this client elect itself to commit an ADMIN's
    // self_remove. `member-departure.md` forbids that, and every peer's
    // inbound gate refuses it.
    let adminPubkeys: string[];
    try {
      adminPubkeys = getAdminPolicy(state.groupContext.extensions) ?? [];
    } catch {
      // A departure cannot be authorized without a readable admin policy.
      return undefined;
    }

    const leaverLeafIndices: number[] = [];
    let anyLeaverIsActiveAdmin = false;
    for (const p of unapplied) {
      if (p.senderLeafIndex === undefined) return undefined;
      leaverLeafIndices.push(Number(p.senderLeafIndex));
      try {
        const leaverPubkey = getCredentialPubkey(
          getCredentialFromLeafIndex(
            state.ratchetTree,
            p.senderLeafIndex as LeafIndex,
          ),
        );
        if (adminPubkeys.includes(leaverPubkey)) anyLeaverIsActiveAdmin = true;
      } catch {
        anyLeaverIsActiveAdmin = true; // fail-closed
      }
    }

    let ownPubkey: string;
    try {
      ownPubkey = getCredentialPubkey(
        getCredentialFromLeafIndex(
          state.ratchetTree,
          state.privatePath.leafIndex as LeafIndex,
        ),
      );
    } catch {
      return undefined;
    }

    const decision = decideAutoCommit({
      leaverLeafIndices,
      ownLeafIndex: Number(state.privatePath.leafIndex),
      memberLeafIndices: this.#occupiedLeafIndices(),
      anyLeaverIsActiveAdmin,
    });
    if (decision !== "commit") return undefined;

    // No extraProposals/refs: createCommit bundles the pending self_removes by
    // reference (required — an inline self_remove inherits the committer as
    // sender and is rejected). The send-path admin gate sees no extra proposals
    // and treats it as a self-update-only commit, which a non-admin may make.
    const result = await this.send({ kind: "commit", actorPubkey: ownPubkey });
    if (result.kind !== "groupEvolution") return undefined;

    this.#log()(
      "auto-committing %d self_remove proposal(s)",
      leaverLeafIndices.length,
    );
    return {
      kind: "autoCommit",
      envelope: result.envelope,
      pending: result.pending,
      actorPubkey: ownPubkey,
    };
  }

  /**
   * Public ClientState remains a trusted mutable object. Persistent direct
   * proposal edits are caught at checkpoints; direct nested edits restored
   * before both checkpoints are outside this mutation-history guarantee.
   * MDK makes creation structurally exclusive inside do_create_group
   * (refs/mdk/crates/cgka-engine/src/group_lifecycle.rs); our public async
   * foundingAdd seam needs explicit checks (protocol-core/joining.md and
   * protocol-core/publish-lifecycle.md).
   */
  #assertFoundingPreparation(
    parentState: ClientState,
    parentLifecycle: GroupLifecycleState,
    parentRevision: bigint,
  ): void {
    const occupiedLeaves = this.#occupiedLeafIndices(parentState);
    if (
      this.#mutationRevision !== parentRevision ||
      this.#state !== parentState ||
      this.#lifecycle !== parentLifecycle ||
      this.#lifecycle !== groupLifecycleStates.stable ||
      parentState.groupContext.epoch !== 0n ||
      occupiedLeaves.length !== 1 ||
      occupiedLeaves[0] !== Number(parentState.privatePath.leafIndex) ||
      Object.keys(parentState.unappliedProposals).length !== 0
    ) {
      throw new Error(
        "foundingAdd: state or lifecycle changed during preparation; retry from the current state",
      );
    }
  }

  /** Leaf indices of all occupied leaves in a ratchet tree. */
  #occupiedLeafIndices(state = this.#state): number[] {
    const out: number[] = [];
    const tree = state.ratchetTree;
    for (let nodeIndex = 0; nodeIndex < tree.length; nodeIndex++) {
      const node = tree[nodeIndex];
      if (node && node.nodeType === nodeTypes.leaf)
        out.push(Math.floor(nodeIndex / 2));
    }
    return out;
  }

  #setState(newState: ClientState): void {
    this.#assertMutationAllowed();
    const epochChanged =
      newState.groupContext.epoch !== this.#state.groupContext.epoch;
    this.#state = newState;
    this.#mutationRevision++;
    if (
      epochChanged &&
      this.#disbandRequest?.status === "pending" &&
      getGroupLifecycle(newState.groupContext.extensions) === "active"
    ) {
      this.#disbandRequest = {
        ...this.#disbandRequest,
        lastPreparedEpoch: null,
      };
      void this.#persistDisbandRequest();
    }
    this.#onStateChanged?.(newState);
  }

  async #hydrateDisbandState(): Promise<void> {
    if (!this.#storage) return;
    const loaded = await this.#storage.load();
    if (loaded.request)
      this.#disbandRequest = validateDisbandRequest(loaded.request);
    if (!loaded.convergence) return;
    const stored = validateDisbandConvergence(loaded.convergence);
    const monoNow = this.#now();
    const wallNow = this.#wallNow();
    for (const candidate of stored.candidates) {
      const parentState =
        (await this.#tree.stateAt(candidate.parentTag)) ??
        (bytesToHex(this.#state.confirmationTag) === candidate.parentTag
          ? this.#state
          : undefined);
      const resultingState =
        (await this.#tree.stateAt(candidate.childTag)) ??
        deserializeClientState(candidate.resultingState);
      const message =
        (await this.#tree.commitMessageOf(candidate.childTag)) ??
        decode(mlsMessageDecoder, candidate.commitMessage);
      if (!parentState || !resultingState || !message)
        throw new Error(
          "Persisted disband candidate is missing history material",
        );
      this.#disbandCandidates.set(candidate.commitDigest, {
        parentState,
        resultingState,
        message,
        evidence: {
          commitDigest: hexToBytes(candidate.commitDigest),
          actorPubkey: candidate.actorPubkey,
          sourceEpoch: candidate.sourceEpoch,
          parentTag: candidate.parentTag,
          terminalOutcome: "disbanded",
        },
      });
      if (!this.#tree.hasNode(candidate.childTag)) {
        if (!this.#tree.hasNode(candidate.parentTag))
          this.#tree.setRoot(parentState);
        this.#tree.recordCommit(candidate.parentTag, message, resultingState);
      }
    }
    this.#convergencePass = {
      generation: stored.generation,
      baseEpoch: stored.baseEpoch,
      openedAtMs: monoNow + (stored.openedAtWallMs - wallNow),
      deadlineMs: monoNow + Math.max(0, stored.deadlineWallMs - wallNow),
      lastRelevantInputMs: monoNow + (stored.lastRelevantInputWallMs - wallNow),
    };
    this.#nextPassGeneration = Math.max(
      this.#nextPassGeneration,
      stored.generation + 1,
    );
    this.#passOpenedWallMs = stored.openedAtWallMs;
    this.#lastConvergenceRelevantInputMs =
      this.#convergencePass.lastRelevantInputMs;
    this.#transitionLifecycle(
      groupLifecycleStates.recovering,
      "disband_candidate_restored",
    );
    this.#scheduleSettleCheck();
  }

  async #persistDisbandRequest(): Promise<void> {
    if (!this.#storage || !this.#disbandRequest) return;
    await this.#storage.saveRequest({ ...this.#disbandRequest });
  }

  async #failDisbandRequest(
    reason: "NoLongerMember" | "NoLongerAdmin",
  ): Promise<void> {
    if (!this.#disbandRequest) return;
    this.#disbandRequest = {
      status: "failed",
      reason,
      requestedAtMs: this.#disbandRequest.requestedAtMs,
      lastPreparedEpoch: null,
    };
    await this.#persistDisbandRequest();
  }

  #emitAudit(kind: AuditEventKind): void {
    this.#audit?.emit(kind, {
      groupRef: bytesToHex(this.#state.groupContext.groupId),
      context: {
        group: this.#auditGroupContext(),
      },
    });
  }

  #emitEngineContext(): void {
    this.#emitAudit({
      type: "engine_context",
      context: {
        ciphersuite: Number(this.#state.groupContext.cipherSuite),
        convergence_max_rewind_commits: finiteAuditNumber(
          this.#policy.maxRewindCommits,
        ),
      },
    });
  }

  #emitGroupContext(reason: string): void {
    this.#emitAudit({
      type: "group_context",
      reason,
      context: this.#auditGroupContext(),
    });
  }

  #auditGroupContext() {
    const groupData = getMarmotGroupView(this.#state);
    return {
      epoch: Number(this.#state.groupContext.epoch),
      member_count: this.#occupiedLeafIndices().length,
      admin_count: groupData?.adminPubkeys.length ?? 0,
      convergence_max_rewind_commits: finiteAuditNumber(
        this.#policy.maxRewindCommits,
      ),
    };
  }

  #transitionLifecycle(
    next: GroupLifecycleState,
    reason: string,
    pendingKind?: string,
  ): void {
    this.#assertMutationAllowed();
    const previous = this.#lifecycle;
    this.#lifecycle = transitionLifecycle(this.#lifecycle, next);
    this.#mutationRevision++;
    this.#onChanged?.();
    this.#emitAudit({
      type: "epoch_state_changed",
      previous_state: auditEpochStateName(previous),
      new_state: auditEpochStateName(this.#lifecycle),
      epoch: Number(this.#state.groupContext.epoch),
      reason,
      pending_kind: pendingKind,
    });
  }

  #emitIngestEntry(envelope: TEnvelope): void {
    const raw = JSON.stringify(envelope);
    this.#emitAudit({
      type: "ingest_entry",
      msg_id: this.peeler.idOf(envelope),
      envelope_kind: this.#artifactKind(envelope),
      transport_source: "nostr",
      transport: this.#transportEnvelope(envelope),
      payload_len: raw.length,
      payload_digest: digestString(raw),
    });
  }

  #emitIngestOutcome(result: DispositionedIngestResult<TEnvelope>): void {
    // A withdrawal has no triggering transport envelope to attribute an audit
    // msg_id to (D-11); audit wiring for `stateInvalidated` is deferred to the
    // seam-wiring plan that actually produces this variant.
    // Envelope-less state outcomes cannot be assigned a transport msg_id.
    // Audit emission remains deferred while the schema requires msg_id; do
    // not fabricate transport attribution for either result variant.
    if (!("envelope" in result)) return;
    const msgId = this.peeler.idOf(result.envelope);
    const outcome = auditIngestOutcome(result);
    if (outcome) {
      this.#emitAudit({
        type: "ingest_outcome",
        msg_id: msgId,
        outcome_kind: outcome.kind,
        stale_reason: outcome.staleReason,
        epoch: auditResultEpoch(result),
      });
    }
    if (result.kind === "invalidated") {
      this.#emitAudit({
        type: "message_state_changed",
        msg_id: msgId,
        artifact_kind: this.#artifactKind(result.envelope),
        new_state: "epoch_invalidated",
        epoch: result.epoch,
        reason: "convergence_rewind",
      });
    }
    if (result.kind === "rejected") {
      this.#emitAudit({
        type: "rejection",
        msg_id: msgId,
        reason: (result.reason ?? "admin-policy").replaceAll("-", "_"),
      });
    }
  }

  #transportEnvelope(envelope: TEnvelope): AuditTransportWireEnvelope {
    const candidate = envelope as {
      id?: string;
      kind?: number;
      pubkey?: string;
      tags?: string[][];
    };
    const groupTag = candidate.tags?.find((tag) => tag[0] === "h")?.[1];
    return {
      transport: "nostr",
      wire_id: candidate.id,
      wire_kind: candidate.kind?.toString(),
      wire_pubkey_hex: candidate.pubkey,
      transport_group_id: groupTag,
      nostr_event_id: candidate.id,
      nostr_kind: candidate.kind,
      nostr_pubkey_hex: candidate.pubkey,
    };
  }

  #artifactKind(
    envelope: TEnvelope,
    resultKind?: SendResult<TEnvelope>["kind"],
  ) {
    if (resultKind === "applicationMessage") return "application_message";
    if (resultKind === "groupEvolution" || resultKind === "selfUpdate")
      return "commit";
    if (resultKind === "proposal") return "proposal";
    const candidate = envelope as { kind?: number };
    return messageArtifactKindFromNostrKind(candidate.kind);
  }

  #log(): Debugger {
    const idStr = bytesToHex(this.#state.groupContext.groupId);
    return logger.extend(`group-engine:${idStr.slice(0, 8)}`);
  }

  /** The dependency surface the ingest pipeline drives. */
  #ingestContext(): IngestContext<TEnvelope> {
    return {
      ciphersuite: this.ciphersuite,
      peeler: this.peeler,
      retained: this.#retained,
      maxRewindCommits: this.#policy.maxRewindCommits,
      appPayloadPastEpochLimit: this.#policy.appPayloadPastEpochLimit,
      log: this.#log(),
      getState: () => this.#state,
      isDisbanded: () => this.#lifecycle === groupLifecycleStates.disbanded,
      setState: (state) => this.#setState(state),
      recordCommit: (parentState, message, newState) =>
        this.#recordCommitNode(parentState, message, newState),
      admitDisbandCandidate: (parentState, message, resultingState, evidence) =>
        this.#admitDisbandCandidate(
          parentState,
          message,
          resultingState,
          evidence,
        ),
      recordProposalStaged: (state) => this.#recordProposalStaged(state),
      createAdminCallback: (state) =>
        this.#createAdminVerificationCallback(state),
      resolveFork: (forkEpoch, pool, encrypted, witnessEnvelopes) =>
        this.#resolveFork(forkEpoch, pool, encrypted, witnessEnvelopes),
      recordDeliveredAppPayload: (
        epoch,
        stateTag,
        envelope,
        message,
        payload,
        expiration,
      ) => {
        this.#delivered.record({
          epoch,
          stateTag,
          envelope,
          message,
          payload,
          expiration,
          ...this.#deliveryAttribution(stateTag, envelope, payload),
        });
        const horizon = this.#ledgerHorizon();
        if (horizon !== undefined) this.#delivered.pruneBelow(horizon);
      },
      recordStateNotifications: (digest, epoch, notifications) => {
        this.#stateNotifications.record(digest, epoch, notifications);
        const horizon = this.#ledgerHorizon();
        if (horizon !== undefined) this.#stateNotifications.pruneBelow(horizon);
      },
      toUnrecoverable: () => this.#toUnrecoverable(),
      dedup: {
        classify: (message) => {
          const id = contentDedupId(message);
          if (this.#sentContentIds.has(id)) return "own-echo";
          if (this.#seenContentIds.has(id)) return "duplicate";
          return undefined;
        },
        remember: (message) => {
          this.#rememberSeen(message);
        },
      },
    };
  }

  /**
   * Drives the lifecycle to the terminal `Unrecoverable` state, routing through
   * `Recovering` when needed (the only legal predecessor per group-state.md).
   * Idempotent: a no-op once already `Unrecoverable`.
   */
  #toUnrecoverable(): void {
    if (this.#lifecycle === groupLifecycleStates.unrecoverable) return;
    if (this.#lifecycle === groupLifecycleStates.stable)
      this.#transitionLifecycle(
        groupLifecycleStates.recovering,
        "missing_retained_anchor",
      );
    if (
      canTransitionLifecycle(
        this.#lifecycle,
        groupLifecycleStates.unrecoverable,
      )
    )
      this.#transitionLifecycle(
        groupLifecycleStates.unrecoverable,
        "missing_retained_anchor",
      );
  }

  /** Opens or joins the one immutable pass for a validated linear disband edge. */
  #admitDisbandCandidate(
    parentState: ClientState,
    message: MlsMessage,
    resultingState: ClientState,
    evidence: DisbandCandidateEvidence,
  ): void {
    const key = bytesToHex(evidence.commitDigest);
    if (this.#disbandCandidates.has(key)) return;
    const currentEpoch = Number(this.#state.groupContext.epoch);
    if (
      evidence.sourceEpoch !== currentEpoch ||
      evidence.parentTag !== bytesToHex(this.#state.confirmationTag)
    )
      return;
    if (
      this.#convergencePass &&
      this.#convergencePass.baseEpoch !== evidence.sourceEpoch
    )
      return;

    this.#disbandCandidates.set(key, {
      parentState,
      message,
      resultingState,
      evidence,
    });
    try {
      const parentTag = bytesToHex(parentState.confirmationTag);
      if (!this.#tree.hasNode(parentTag)) this.#tree.setRoot(parentState);
      // MLS removal retains the parent's tag/epoch. Its terminal edge is
      // carried by authenticated candidate evidence, not a cyclic tree node.
      if (bytesToHex(resultingState.confirmationTag) !== parentTag)
        this.#tree.recordCommit(parentTag, message, resultingState);
    } catch (error) {
      this.#log()("terminal candidate tree retention failed: %o", error);
    }
    if (!this.#convergencePass) {
      this.#passOpenedWallMs = this.#wallNow();
      const pass = this.admitConvergencePass();
      this.#lastConvergenceRelevantInputMs = pass.lastRelevantInputMs;
    }
    if (this.#lifecycle === groupLifecycleStates.stable)
      this.#transitionLifecycle(
        groupLifecycleStates.recovering,
        "disband_candidate_admitted",
      );
    this.#scheduleSettleCheck();
  }

  /** Resolves admitted terminal edges with the unchanged canonical comparator. */
  async #settleDisbandCandidates(): Promise<void> {
    const candidates = [...this.#disbandCandidates.values()];
    if (candidates.length === 0) return;
    const forkEpoch = Math.min(
      ...candidates.map(({ evidence }) => evidence.sourceEpoch),
    );
    const terminalCandidates = new Map(
      candidates.map(({ evidence }) => [
        bytesToHex(evidence.commitDigest),
        evidence,
      ]),
    );
    const resolution = await this.#forkRecovery.resolveFork({
      forkEpoch,
      pool: candidates.map(({ message }) => message),
      currentState: this.#state,
      retained: this.#retained,
      adminCallbackFor: (parent) =>
        this.#createAdminVerificationCallback(parent),
      terminalCandidates,
      knownCandidates: new Map(
        candidates
          .filter(
            ({ resultingState }) =>
              resultingState.groupActiveState.kind !== "removedFromGroup",
          )
          .map(({ evidence, resultingState }) => [
            bytesToHex(evidence.commitDigest),
            { parentTag: evidence.parentTag, state: resultingState },
          ]),
      ),
    });
    this.#disbandCandidates.clear();
    if (resolution.outcome === "recovered") {
      this.#applyForkResolution(forkEpoch, resolution);
      return;
    }
    if (this.#lifecycle === groupLifecycleStates.recovering)
      this.#transitionLifecycle(groupLifecycleStates.stable, "active_selected");
    this.#scheduleRetainedContinuation();
  }

  /**
   * Resolves a fork via {@link ForkRecovery} and applies the rewind: on a
   * canonical-branch win, transitions through `Recovering`, adopts the winning
   * tip, records the replayed chain into retained history, and returns to
   * `Stable`. Lifecycle ownership stays here in the engine.
   */
  async #resolveFork(
    forkEpoch: number,
    pool: Parameters<ForkRecovery<TEnvelope>["resolveFork"]>[0]["pool"],
    encrypted: TEnvelope[],
    witnessEnvelopes: TEnvelope[],
  ): Promise<AppliedForkResolution<TEnvelope>> {
    const resolution = await this.#forkRecovery.resolveFork({
      forkEpoch,
      pool,
      encrypted,
      witnessEnvelopes: [...this.#delivered.envelopes(), ...witnessEnvelopes],
      currentState: this.state,
      retained: this.#retained,
      adminCallbackFor: (parent) =>
        this.#createAdminVerificationCallback(parent),
      terminalCandidates: new Map(
        [...this.#disbandCandidates.values()].map(({ evidence }) => [
          bytesToHex(evidence.commitDigest),
          evidence,
        ]),
      ),
    });

    // Retain every branch built while resolving — the winner and every loser —
    // so the full fork tree survives even when we do not change branches. Edges
    // are in DFS order (parents first); a dangling edge is skipped, not fatal.
    if (resolution.outcome !== "skip") {
      try {
        for (const edge of resolution.edges) this.#tree.recordEdge(edge);
      } catch (error) {
        this.#log()("history tree recordEdge failed: %o", error);
      }
    }

    if (resolution.outcome !== "recovered") {
      const decision =
        resolution.outcome === "superseded" ? resolution.decision : undefined;
      const winnerTip =
        resolution.outcome === "superseded" ? resolution.winnerTip : undefined;
      this.#emitAudit({
        type: "convergence_decision",
        current_tip_epoch: Number(this.state.groupContext.epoch),
        max_rewind_commits: finiteAuditNumber(this.#policy.maxRewindCommits),
        candidates: decision
          ? [
              {
                branch_id: decision.selectedBranchId,
                fork_epoch: forkEpoch,
                tip_epoch: Number(winnerTip!.groupContext.epoch),
              },
            ]
          : [],
        selected_branch_id: decision?.selectedBranchId,
        selected_fork_epoch: decision ? forkEpoch : undefined,
        selected_tip_epoch: winnerTip
          ? Number(winnerTip.groupContext.epoch)
          : undefined,
        selected_tip_digest: decision?.selectedTipDigest,
        selected_tip_committer: decision?.selectedTipCommitter,
        decisive_rule: decision?.decisiveRule,
        witness_quorum_met: decision?.score.witnessQuorumMet,
        app_witness_score: decision?.score.appWitnessScore,
        error_kinds:
          resolution.outcome === "skip" ? ["candidate_state_unavailable"] : [],
      });
      return { outcome: resolution.outcome, rejected: resolution.rejected };
    }

    return {
      ...this.#applyForkResolution(forkEpoch, resolution),
      rejected: resolution.rejected,
    };
  }

  /**
   * Adopts a recovered fork resolution — the shared rewind-apply path used by
   * both pool-replay recovery ({@link #resolveFork}) and tree-fed re-convergence
   * ({@link #reconvergeFromTree}). Computes the abandoned app payloads to retract
   * (M7), transitions `Recovering → setState(winner) → Stable`, records the
   * winner chain into retained history, prunes the ledger below the new anchor,
   * and resets the pool's tried-tag memo so a fork message previously held on the
   * losing branch can now be delivered on the canonical one.
   */
  #applyForkResolution(
    forkEpoch: number,
    resolution: Extract<ForkResolution, { outcome: "recovered" }>,
  ): AppliedForkResolution<TEnvelope> {
    // The canonical branch's state identities (root + every applied child +
    // the tip). Any app payload delivered above the fork epoch whose delivery
    // state is not on this chain decrypted only on the abandoned branch, so it
    // is retracted as `invalidated` (M7, convergence.md).
    const canonicalTags = new Set<string>();
    if (resolution.winnerChain.length > 0)
      canonicalTags.add(
        bytesToHex(resolution.winnerChain[0].parent.confirmationTag),
      );
    for (const link of resolution.winnerChain)
      canonicalTags.add(bytesToHex(link.child.confirmationTag));
    canonicalTags.add(bytesToHex(resolution.winnerTip.confirmationTag));
    const invalidated = this.#delivered.invalidatedByRewind(
      forkEpoch,
      canonicalTags,
    );

    // D-11: the canonical commit digests for THIS rewind — every digest on
    // the winning chain — so a notification recorded for a commit that is
    // NOT among them (i.e. superseded) gets withdrawn. Computed from
    // `resolution.winnerChain` link messages, the same bytes `commitDigest`
    // already hashes elsewhere in this file (`fork-recovery.ts`).
    const canonicalDigests = new Set<string>();
    for (const link of resolution.winnerChain)
      canonicalDigests.add(
        bytesToHex(commitDigest(encode(mlsMessageEncoder, link.message))),
      );
    const withdrawnNotifications = this.#stateNotifications.invalidatedByRewind(
      forkEpoch,
      canonicalDigests,
    );

    this.#emitAudit({
      type: "convergence_decision",
      current_tip_epoch: Number(this.state.groupContext.epoch),
      max_rewind_commits: finiteAuditNumber(this.#policy.maxRewindCommits),
      candidates: [
        {
          branch_id: bytesToHex(resolution.winnerTip.confirmationTag),
          fork_epoch: forkEpoch,
          tip_epoch: Number(resolution.winnerTip.groupContext.epoch),
        },
      ],
      selected_branch_id: bytesToHex(resolution.winnerTip.confirmationTag),
      selected_fork_epoch: forkEpoch,
      selected_tip_epoch: Number(resolution.winnerTip.groupContext.epoch),
      selected_tip_digest: resolution.decision?.selectedTipDigest,
      selected_tip_committer: resolution.decision?.selectedTipCommitter,
      decisive_rule: resolution.decision?.decisiveRule,
      witness_quorum_met: resolution.decision?.score.witnessQuorumMet,
      app_witness_score: resolution.decision?.score.appWitnessScore,
    });
    this.#transitionLifecycle(groupLifecycleStates.recovering, "fork_detected");
    if (resolution.selectedTerminal) {
      this.#selectedDisbandEvidence = resolution.selectedTerminal;
      this.#onSelectedDisband?.(
        resolution.selectedTerminal,
        resolution.winnerTip,
      );
    }
    this.#setState(resolution.winnerTip);
    for (const link of resolution.winnerChain) {
      this.#retained.record(
        link.parent,
        link.message,
        link.child,
        this.#pinnedEpochs(),
      );
    }
    this.#transitionLifecycle(
      resolution.selectedTerminal
        ? groupLifecycleStates.disbanded
        : groupLifecycleStates.stable,
      resolution.selectedTerminal ? "disband_selected" : "branch_applied",
    );
    if (resolution.selectedTerminal)
      this.#selectedDisbandEvidence = resolution.selectedTerminal;
    // The canonical path moved; let held fork messages re-decrypt on it.
    this.#pool.resetTried();

    // D-10/D-11: derive and ledger-record the notifications produced by EVERY
    // commit on the winning chain — so a *later* rewind that supersedes any of
    // them (e.g. a subsequent tree-fed switch, `#reconvergeFromTree`) can
    // withdraw exactly what this rewind emitted, closing the loop for commits
    // that land via a rewind rather than the direct in-order ingest branch
    // (`ingest.ts` records notifications there; this is the rewind-landed
    // counterpart).
    //
    // CR-07: a rewind that adopts an N-commit branch really does apply N
    // commits. Diffing only the tip link dropped every intermediate commit's
    // membership/component changes (a 3-commit branch that added Alice, then
    // removed Bob, then rotated a key reported only the rotation, with
    // `epochAdvanced` understating the jump) and — because
    // `invalidatedByRewind` can only withdraw what was `record()`ed — left
    // those notifications permanently non-withdrawable, breaking CONV-03's
    // stated invariant.
    //
    // Each link is diffed parent -> child (never parent -> winnerTip), so an
    // intermediate link reports its own transition rather than a collapsed one.
    // `undefined` only when the winner tip is the fork root itself (no chain
    // applied), mirroring `tipCommitMessage`.
    let chainNotifications: StateNotification[] | undefined;
    if (resolution.winnerChain.length > 0) {
      chainNotifications = [];
      for (const link of resolution.winnerChain) {
        const linkDigest = commitDigest(
          encode(mlsMessageEncoder, link.message),
        );
        const linkEpoch = Number(link.child.groupContext.epoch);
        // WR-14: `invalidatedByRewind` KEEPS entries whose digest is on the
        // winning chain, so a prefix link that was already applied and
        // ledger-recorded in-order (`ingest.ts`) is still recorded here. It
        // must not be reported to the caller a second time — the fork root can
        // sit below the divergence point, e.g. competing commits at epochs F
        // and F+1 give a winner chain of [F->c1 (already applied), F+1->peer].
        // `record` is idempotent, but the caller-facing `chainNotifications`
        // needs the same filter or the app sees a duplicate delivery for a
        // commit it already processed.
        const alreadyRecorded = this.#stateNotifications.has(
          linkDigest,
          linkEpoch,
        );
        // WR-15: this is the ONE derivation site that runs after state has
        // already advanced — `#setState(resolution.winnerTip)` above — so an
        // escaping throw would abandon the rewind mid-flight, before
        // `GroupSession.ingest` can persist it. Its sibling seams
        // (`fork-recovery.ts`, `#treeResolution`) all wrap their validators
        // for exactly this reason. `deriveStateNotifications` reaches
        // `getGroupMembers` → `getCredentialPubkey`, which throws for a leaf
        // whose identity is not a valid 32-byte hex key; that leaf is now
        // skipped at the source, but log-and-continue here keeps one bad link
        // from taking down the whole chain.
        let derived: StateNotification[];
        try {
          derived =
            resolution.selectedTerminal &&
            bytesToHex(linkDigest) ===
              bytesToHex(resolution.selectedTerminal.commitDigest)
              ? []
              : deriveStateNotifications({
                  parentState: link.parent,
                  resultingState: link.child,
                  commitDigest: linkDigest,
                });
        } catch (error) {
          this.#log()(
            "state notification derivation failed for link %s: %o",
            bytesToHex(link.child.confirmationTag),
            error,
          );
          derived = [];
        }
        this.#stateNotifications.record(linkDigest, linkEpoch, derived);
        if (!alreadyRecorded) chainNotifications.push(...derived);
      }
    }

    const horizon = this.#ledgerHorizon();
    if (horizon !== undefined) {
      this.#delivered.pruneBelow(horizon);
      this.#stateNotifications.pruneBelow(horizon);
    }

    return {
      outcome: "recovered",
      result: resolution.result,
      // D-10/D-12: the winning chain's own tip commit, so a caller attributing
      // a `selfRemoved` notification to a rewind-landed removal digests the
      // commit that actually produced it, not an arbitrary forkPool entry.
      tipCommitMessage: resolution.winnerChain.at(-1)?.message,
      notifications: chainNotifications,
      withdrawnNotifications,
      invalidated: invalidated.map(
        ({
          envelope,
          message,
          payload,
          expiration,
          stateTag,
          epoch,
          commitDigest,
          transportId,
          rumorId,
        }) => ({
          envelope,
          message,
          payload,
          expiration,
          tag: stateTag,
          epoch,
          commitDigest,
          transportId,
          rumorId,
        }),
      ),
      selectedTerminal: resolution.selectedTerminal,
    };
  }

  /**
   * Re-scores the persisted fork history against the current tip and switches to
   * the canonical branch when a competitor wins (`convergence.md`). Every
   * candidate is sourced from the history tree, so a fork known only on disk is
   * re-evaluated without the transport re-delivering it — the load-time and
   * post-sweep path for dynamic fork switching. A switch reuses
   * {@link #applyForkResolution}; only the resulting `invalidated` retractions are
   * yielded (a tree-fed switch has no triggering envelope, so it is never a
   * `processed` result — the now-canonical branch's app messages surface via a
   * follow-up sweep). No-op unless `Stable` and the tree holds a competing tip.
   */
  /** Replay exact-anchor retained descendants before granting membership recovery. */
  async recoverRemovedFromAnchor(
    attribution: RemovalAttribution,
    expectedTip?: string,
  ): Promise<RemovalRecovery | undefined> {
    const leaveAdmission = await this.#enterAdmission();
    try {
      if (!attribution) return undefined;
      const live = this.#state;
      if (
        live.groupActiveState.kind !== "removedFromGroup" ||
        bytesToHex(live.confirmationTag) !== attribution.parentTag ||
        Number(live.groupContext.epoch) !== attribution.parentEpoch ||
        bytesToHex(live.groupContext.groupId) !== attribution.groupId
      )
        return undefined;
      const selected = await this.#validateRemovalRecovery(
        attribution,
        expectedTip,
      );
      if (!selected) return undefined;
      // Retain the validated canonical path before observers see its new tip.
      // Each snapshot was captured before replay could consume its secrets.
      for (const link of selected.chain)
        this.#retained.record(
          link.parentState,
          link.message,
          link.resultingState,
          this.#pinnedEpochs(),
          link.ownCommitStamp,
        );
      this.state = selected.state;
      return selected.authority;
    } finally {
      leaveAdmission();
    }
  }

  /** Validate an already-saved active projection against durable selection authority. */
  async validateRemovalRecovery(
    attribution: RemovalAttribution,
    authority: RemovalRecovery,
    state: ClientState = this.#state,
  ): Promise<boolean> {
    const leaveAdmission = await this.#enterAdmission();
    try {
      if (!authority || !attribution) return false;
      if (
        authority.removalDigest !== attribution.removalDigest ||
        authority.parentTag !== attribution.parentTag
      )
        return false;
      const selected = await this.#validateRemovalRecovery(
        attribution,
        authority.selectedTip,
      );
      if (
        !selected ||
        state.groupActiveState.kind !== "active" ||
        bytesToHex(state.groupContext.groupId) !== attribution.groupId ||
        bytesToHex(state.confirmationTag) !== authority.selectedTip ||
        state.groupContext.epoch !== selected.state.groupContext.epoch
      )
        return false;
      try {
        return (
          Number(state.privatePath.leafIndex) === attribution.localLeaf &&
          getCredentialPubkey(
            getCredentialFromLeafIndex(
              state.ratchetTree,
              state.privatePath.leafIndex as LeafIndex,
            ),
          ) === attribution.localIdentity &&
          bytesToHex(state.groupContext.treeHash) ===
            bytesToHex(selected.state.groupContext.treeHash) &&
          bytesToHex(state.groupContext.confirmedTranscriptHash) ===
            bytesToHex(selected.state.groupContext.confirmedTranscriptHash) &&
          bytesToHex(serializeClientState(state)) ===
            bytesToHex(serializeClientState(selected.state))
        );
      } catch {
        return false;
      }
    } finally {
      leaveAdmission();
    }
  }

  async #validateRemovalRecovery(
    attribution: RemovalAttribution,
    expectedTip?: string,
  ): Promise<
    | {
        state: ClientState;
        authority: RemovalRecovery;
        chain: RetainedAppliedLink[];
      }
    | undefined
  > {
    if (
      !attribution ||
      ![1, 2].includes(attribution.version) ||
      (attribution.version === 2 &&
        (typeof attribution.removingCommitter !== "string" ||
          !/^([0-9a-f]{64})?$/.test(attribution.removingCommitter))) ||
      (attribution.removingPriority !== undefined &&
        attribution.removingPriority !== "privileged" &&
        attribution.removingPriority !== "ordinary") ||
      !/^[0-9a-f]{64}$/.test(attribution.removalDigest) ||
      !Number.isSafeInteger(attribution.parentEpoch) ||
      attribution.parentEpoch < 0 ||
      !Number.isSafeInteger(attribution.localLeaf) ||
      attribution.localLeaf < 0
    )
      return undefined;
    const parent = await this.#tree.stateAt(attribution.parentTag);
    if (
      !parent ||
      parent.groupActiveState.kind !== "active" ||
      bytesToHex(parent.groupContext.groupId) !== attribution.groupId ||
      bytesToHex(parent.confirmationTag) !== attribution.parentTag ||
      Number(parent.groupContext.epoch) !== attribution.parentEpoch ||
      Number(parent.privatePath.leafIndex) !== attribution.localLeaf
    )
      return undefined;
    try {
      if (
        getCredentialPubkey(
          getCredentialFromLeafIndex(
            parent.ratchetTree,
            parent.privatePath.leafIndex as LeafIndex,
          ),
        ) !== attribution.localIdentity
      )
        return undefined;
    } catch {
      return undefined;
    }
    const incumbent: BranchCandidate = {
      id: "removal-incumbent",
      forkEpoch: attribution.parentEpoch,
      tipEpoch: attribution.parentEpoch + 1,
      tipDigest: hexToBytes(attribution.removalDigest),
      // Legacy records have no authenticated sender: the empty normal input
      // conservatively outranks public-member identities at equal depth.
      tipCommitter: hexToBytes(
        attribution.version === 2 ? attribution.removingCommitter! : "",
      ),
      // Records written before the priority was kept rank the removal as
      // privileged, which likewise keeps it in place on a tie.
      tipPriority: attribution.removingPriority ?? "privileged",
      appWitnesses: [],
    };
    let candidates = await buildRemovalBranchSet(this.#tree, attribution);
    if (!candidates) return undefined;
    while (candidates.length) {
      const winner = selectCanonicalBranch(
        attribution.parentEpoch + 1,
        [...candidates, incumbent],
        this.#policy,
      );
      if (
        !winner ||
        winner === incumbent ||
        (expectedTip && winner.id !== expectedTip)
      )
        return undefined;
      const replay = await this.#treeResolution(
        attribution.parentTag,
        winner.id,
      );
      if (replay.kind === "deferred") return undefined;
      if (replay.kind === "invalid") {
        candidates = candidates.filter((c) => c.id !== winner.id);
        const prefix = replay.lastValidTag
          ? await this.#treePrefixCandidate(winner, replay.lastValidTag)
          : undefined;
        if (prefix && !candidates.some((c) => c.id === prefix.id)) {
          prefix.tipCommitter = await treeTipCommitter(this.#tree, prefix.id);
          if (!prefix.tipCommitter) return undefined;
          candidates.push(prefix);
        }
        continue;
      }
      // Replay consecutively from the exact active parent. Independent checks
      // against stored parents alone must not grant authority to altered snapshots.
      let state = deserializeClientState(serializeClientState(parent));
      const chain: RetainedAppliedLink[] = [];
      for (const link of replay.resolution.winnerChain) {
        if (
          link.message.wireformat !== wireformats.mls_private_message &&
          link.message.wireformat !== wireformats.mls_public_message
        )
          return undefined;
        const tag = bytesToHex(link.child.confirmationTag);
        const stamp = await this.#tree.ownCommitStampOf(tag);
        const parentState = deserializeClientState(serializeClientState(state));
        const next = await resolveCandidateParent({
          ciphersuite: this.ciphersuite,
          parent: state,
          message: link.message,
          callback: this.#createAdminVerificationCallback(state),
          known: stamp
            ? {
                parentTag: bytesToHex(link.parent.confirmationTag),
                state: link.child,
              }
            : undefined,
        });
        if (
          next.kind !== "resolved" ||
          bytesToHex(next.result.newState.confirmationTag) !== tag ||
          next.result.newState.groupContext.epoch !==
            state.groupContext.epoch + 1n ||
          bytesToHex(next.result.newState.groupContext.groupId) !==
            attribution.groupId
        )
          return undefined;
        state = next.result.newState;
        chain.push({
          parentState,
          message: link.message,
          resultingState: deserializeClientState(serializeClientState(state)),
          ownCommitStamp: stamp,
        });
      }
      if (
        state.groupActiveState.kind !== "active" ||
        bytesToHex(state.groupContext.groupId) !== attribution.groupId ||
        Number(state.privatePath.leafIndex) !== attribution.localLeaf
      )
        return undefined;
      try {
        if (
          getCredentialPubkey(
            getCredentialFromLeafIndex(
              state.ratchetTree,
              state.privatePath.leafIndex as LeafIndex,
            ),
          ) !== attribution.localIdentity
        )
          return undefined;
      } catch {
        return undefined;
      }
      return {
        state,
        chain,
        authority: {
          removalDigest: attribution.removalDigest,
          parentTag: attribution.parentTag,
          selectedTip: winner.id,
        },
      };
    }
    return undefined;
  }

  async *#reconvergeFromTree(
    witnessEnvelopes: TEnvelope[],
  ): AsyncGenerator<IngestResult<TEnvelope>> {
    if (this.#lifecycle !== groupLifecycleStates.stable) return;
    if (this.#tree.tips().length <= 1) return;

    const currentTipTag = bytesToHex(this.#state.confirmationTag);
    const set = buildTreeBranchSet(this.#tree, currentTipTag, this.#policy);
    if (!set) return;

    // Witnesses are best-effort: layered on when envelopes are resident (live),
    // absent on load where the structural keys (depth + lower tip digest) decide.
    const witnessesByTip =
      witnessEnvelopes.length > 0
        ? await this.#gatherTreeWitnesses(set, witnessEnvelopes)
        : undefined;
    // The tree's light index carries only epoch and digest. The tip ordering
    // metadata (`tip_priority`, `tip_committer`) ranks above the digest, so it
    // is read from the stored parent snapshot and commit before scoring;
    // without it this pass and pool replay order the same branches
    // differently and the tip flips between them.
    const candidates: BranchCandidate[] = await Promise.all(
      set.candidates.map(async (c) => ({
        ...c,
        ...(await this.#treeTipOrdering(c.id)),
        appWitnesses: witnessesByTip?.get(c.id) ?? c.appWitnesses,
      })),
    );

    // CR-01: select among ADOPTABLE branches only. A permanently invalid link
    // (an illegal edge persisted by an older build, say) is never adopted,
    // mirroring MDK, which drops a commit invalid against its candidate state
    // (`InvalidAgainstCandidateState`) before branches are scored.
    // WR-02: MDK drops only that COMMIT. Its candidate-path BFS completes a
    // path that cannot be extended, so the chain up to the last valid node
    // stays a scored candidate — as pool replay here (`ForkRecovery`) already
    // does. The candidate is therefore replaced by its legal prefix and
    // selection re-runs; it is excluded outright only when its first link is
    // invalid. A temporary refusal (`deferred`) still ends the pass: the top
    // branch may become adoptable later, and adopting a runner-up now would be
    // a switch spec-conformant peers do not make.
    let remaining = candidates;
    let selected:
      | {
          winner: BranchCandidate;
          resolution: Extract<ForkResolution, { outcome: "recovered" }>;
        }
      | undefined;
    // WR-03: every node on the current tip's own path. `buildTreeBranchSet`
    // picks `rootTag` as the SHALLOWEST fork point across all competing tips,
    // so with two or more competing tips the segment `rootTag → T` for a tip
    // `T` whose own LCA with the current tip is deeper passes through nodes
    // that are ALSO on the current tip's path. `#treeResolution` reports the
    // last valid node of a partly-illegal branch, which can be one of those
    // shared ancestors — and `winner.id === currentTipTag` below does not
    // catch it, because an ancestor is not the tip. Admitting it would rewind
    // canonical state BACKWARDS along our own path: a switch no peer makes.
    const onCurrentPath = new Set(this.#tree.path(currentTipTag) ?? []);
    while (selected === undefined) {
      const winner = selectCanonicalBranch(
        Number(this.#state.groupContext.epoch),
        remaining,
        this.#policy,
      );
      if (!winner || winner.id === currentTipTag) return;
      const outcome = await this.#treeResolution(set.rootTag, winner.id);
      if (outcome.kind === "deferred") return;
      if (outcome.kind === "resolved")
        selected = { winner, resolution: outcome.resolution };
      else {
        remaining = remaining.filter((c) => c.id !== winner.id);
        const prefix =
          outcome.lastValidTag === undefined ||
          onCurrentPath.has(outcome.lastValidTag)
            ? undefined
            : await this.#treePrefixCandidate(winner, outcome.lastValidTag);
        if (prefix && !remaining.some((c) => c.id === prefix.id))
          remaining = [...remaining, prefix];
      }
    }
    const { winner, resolution } = selected;

    const forkEpoch = this.#tree.epochOf(set.rootTag) ?? winner.forkEpoch;
    const applied = this.#applyForkResolution(forkEpoch, resolution);
    if (applied.outcome === "recovered") {
      // Tree-fed adoption has no transport envelope to carry notifications on.
      // Surface each commit's already-recorded notifications as its own named
      // result before any later withdrawal can retract the same identity.
      // WR-04: a tree-fed switch never has a triggering envelope, so these are
      // the only results it can carry the rewind's terminal facts on.
      const removedFromGroup =
        this.#state.groupActiveState.kind === "removedFromGroup";
      for (const group of groupWithdrawnNotificationsByCommit(
        applied.notifications ?? [],
      )) {
        yield {
          kind: "appliedNotifications",
          commitDigest: group.commitDigest,
          notifications: group.withdrawn,
          selectedTerminal: applied.selectedTerminal,
          removedFromGroup,
        };
      }
      // D-11: withdrawn state notifications are yielded BEFORE the
      // app-payload `invalidated` retractions below, matching the pool-replay
      // rewind site (`ingest.ts`) so the two retraction streams have a
      // deterministic relative order regardless of which rewind path fired.
      for (const group of groupWithdrawnNotificationsByCommit(
        applied.withdrawnNotifications,
      )) {
        yield {
          kind: "stateInvalidated",
          commitDigest: group.commitDigest,
          forkEpoch,
          withdrawn: group.withdrawn,
        };
      }
      for (const inv of applied.invalidated)
        yield {
          kind: "invalidated",
          envelope: inv.envelope,
          message: inv.message,
          payload: expirationIsDue(inv.expiration) ? undefined : inv.payload,
          expiration: inv.expiration,
          tag: inv.tag,
          epoch: inv.epoch,
          commitDigest: inv.commitDigest,
          transportId: inv.transportId,
          rumorId: inv.rumorId,
        };
    }
  }

  /**
   * Drives one tree-fed re-convergence pass to completion, switching to the
   * canonical branch if the persisted history now favors a competing fork. Public
   * entry for the load path (after the engine hydrates from the tree) and any
   * caller wanting an explicit re-evaluation. Witness-free — the structural keys
   * decide; witnesses refine on the next live ingest/sweep.
   *
   * Returns every result the pass produced, dispositioned and audited exactly
   * as {@link ingest} does, so a caller can route them through the identical
   * handler.
   *
   * CR-06: these results MUST reach the caller. `#reconvergeFromTree` is the
   * only site that can yield the `stateInvalidated` withdrawal proving a
   * rewind superseded the commit that removed us, and that withdrawal is what
   * clears the persisted removed-inactive marker (CONV-03, D-12). While this
   * method drained into `void _`, a client that was removed on a losing fork,
   * restarted, and re-converged onto a branch where it is still a member ended
   * up with canonical membership restored AND a stale marker still set —
   * silently suppressing the next genuine removal.
   */
  async reconvergeFromHistory(): Promise<
    DispositionedIngestResult<TEnvelope>[]
  > {
    const leaveAdmission = await this.#enterAdmission();
    try {
      const results: DispositionedIngestResult<TEnvelope>[] = [];
      for await (const result of this.#reconvergeFromTree([])) {
        const dispositioned = {
          ...result,
          disposition: ingestResultDisposition(result),
        };
        this.#emitIngestOutcome(dispositioned);
        results.push(dispositioned);
      }
      return results;
    } finally {
      leaveAdmission();
    }
  }

  /**
   * The authenticated ordering metadata of the commit that produced tree node
   * `tag`: the committer's account identity, resolved against the parent
   * snapshot's ratchet tree, and the commit's `tip_priority`, classified from
   * its inline proposals plus the parent's staged proposals it references.
   * Fields that cannot be derived are omitted rather than guessed; the stored
   * own-commit stamp supplies the priority when the references no longer
   * resolve.
   *
   * @see refs/marmot/protocol-core/convergence.md "Candidate branches"
   */
  async #treeTipOrdering(
    tag: string,
  ): Promise<Pick<BranchCandidate, "tipCommitter" | "tipPriority">> {
    const parentTag = this.#tree.parentOf(tag);
    if (parentTag === undefined) return {};
    const [parent, message] = await Promise.all([
      this.#tree.stateAt(parentTag),
      this.#tree.commitMessageOf(tag),
    ]);
    if (!parent || !message) return {};
    const framed = framedCommitProposalsWithSender(message, parent);
    const senderLeaf =
      framed?.senderLeafIndex ?? this.#tree.node(tag)?.edge?.senderLeafIndex;
    let tipCommitter: Uint8Array | undefined;
    if (senderLeaf !== undefined) {
      try {
        tipCommitter = hexToBytes(
          getCredentialPubkey(
            getCredentialFromLeafIndex(
              parent.ratchetTree,
              senderLeaf as LeafIndex,
            ),
          ),
        );
      } catch {
        tipCommitter = undefined;
      }
    }
    const tipPriority = framed
      ? commitOrderingPriority(framed.proposals)
      : (await this.#tree.ownCommitStampOf(tag))?.priority;
    return {
      ...(tipCommitter ? { tipCommitter } : {}),
      ...(tipPriority ? { tipPriority } : {}),
    };
  }

  /**
   * WR-02: `candidate` truncated to its legal prefix ending at node `tag`, with
   * the same scoring inputs `buildTreeBranchSet` derives for a tip (the node's
   * epoch and its own edge digest). Only witnesses that decrypt on the prefix
   * and remain eligible for its shorter tip are kept. `undefined` when the
   * tree lacks the node's epoch or edge.
   */
  async #treePrefixCandidate(
    candidate: BranchCandidate,
    tag: string,
  ): Promise<BranchCandidate | undefined> {
    const tipEpoch = this.#tree.epochOf(tag);
    const tipDigest = this.#tree.node(tag)?.edge?.commitDigest;
    if (tipEpoch === undefined || tipDigest === undefined) return undefined;
    return {
      id: tag,
      forkEpoch: candidate.forkEpoch,
      tipEpoch,
      tipDigest,
      ...(await this.#treeTipOrdering(tag)),
      appWitnesses: candidate.appWitnesses.filter(
        (witness) =>
          witness.epoch <= tipEpoch &&
          isWitnessEligible(
            witness,
            candidate.forkEpoch,
            tipEpoch,
            this.#policy,
          ),
      ),
    };
  }

  /**
   * Assembles a recovered {@link ForkResolution} for a tree-fed switch directly
   * from the persisted history tree — the path `rootTag → winnerTipTag`, with a
   * fresh {@link ClientState} snapshot fetched per chain endpoint (so no two links
   * alias an object) and the stored commit per edge. No `processMessage` replay
   * for chain ASSEMBLY: the tree already holds each branch state. It DOES replay
   * each link once, below, to re-derive the commit's own proposals and
   * re-validate commit legality before adoption (D-04/D-09) — a persisted tree
   * edge may have been written by a pre-upgrade build that never enforced
   * `validateCommitLegality`, so adopting it without re-checking would be
   * grandfathering a violation the send/inbound/replay seams would all now
   * refuse. Fails closed: any link that cannot be re-validated abandons the
   * whole switch, leaving the current tip in place.
   *
   * Returns `invalid` when a link is permanently unadoptable (illegal, fails
   * to authenticate against its stored parent, non-framed, or replays to a
   * different confirmation tag), with `lastValidTag` naming the node just
   * before that link when at least one earlier link was valid — the caller
   * replaces the candidate with that legal prefix (WR-02), or excludes it
   * when the first link is invalid, and re-selects (CR-01). Returns
   * `deferred` when the chain cannot be assessed
   * right now (a missing snapshot/commit, or a temporary refusal) — the
   * caller ends the pass without adopting anything.
   */
  async #treeResolution(
    rootTag: string,
    winnerTipTag: string,
  ): Promise<
    | {
        kind: "resolved";
        resolution: Extract<ForkResolution, { outcome: "recovered" }>;
      }
    | { kind: "invalid"; lastValidTag?: string }
    | { kind: "deferred" }
  > {
    const fullPath = this.#tree.path(winnerTipTag);
    if (!fullPath) return { kind: "deferred" };
    const rootIndex = fullPath.indexOf(rootTag);
    if (rootIndex < 0) return { kind: "deferred" };
    const segment = fullPath.slice(rootIndex);

    const winnerChain: ChainLink[] = [];
    for (let i = 1; i < segment.length; i++) {
      const parent = await this.#tree.stateAt(segment[i - 1]);
      const child = await this.#tree.stateAt(segment[i]);
      const message = await this.#tree.commitMessageOf(segment[i]);
      if (!parent || !child || !message) return { kind: "deferred" };
      winnerChain.push({ parent, message, child });
    }
    const winnerTip = await this.#tree.stateAt(winnerTipTag);
    if (!winnerTip) return { kind: "deferred" };

    // D-04/D-09: re-derive and re-validate every link's commit legality
    // before adopting this winner chain, so a persisted tree edge written by
    // a pre-upgrade build (before this gate existed) is never grandfathered
    // in. Fail closed on any link.
    for (const [index, link] of winnerChain.entries()) {
      const childTag = bytesToHex(link.child.confirmationTag);
      // WR-02: when this link is invalid, the chain's legal prefix ends at its
      // parent node — unless this is the first link, which leaves no prefix.
      const invalid = {
        kind: "invalid" as const,
        lastValidTag: index > 0 ? segment[index] : undefined,
      };
      // Commit messages are framed (private or public); anything else stored
      // against a chain link cannot be replayed — fail closed.
      if (
        link.message.wireformat !== wireformats.mls_private_message &&
        link.message.wireformat !== wireformats.mls_public_message
      ) {
        this.#log()(
          "tree-fed re-convergence: abandoning winner chain — link %s has a non-framed stored message",
          childTag,
        );
        return invalid;
      }
      const stamp = await this.#tree.ownCommitStampOf(childTag);
      const parentResolution = await resolveCandidateParent({
        ciphersuite: this.ciphersuite,
        parent: link.parent,
        message: link.message as MlsFramedMessage,
        callback: this.#createAdminVerificationCallback(link.parent),
        known: stamp
          ? {
              parentTag: bytesToHex(link.parent.confirmationTag),
              state: link.child,
            }
          : undefined,
      });
      if (parentResolution.kind !== "resolved") {
        // WR-01: a tree-fed refusal has no triggering envelope to yield a
        // `rejected` result on, so the structured verdict is logged here.
        const violation =
          parentResolution.kind === "rejected"
            ? parentResolution.violation
            : undefined;
        this.#log()(
          "tree-fed re-convergence: abandoning winner chain — link %s parent resolution:%s reason:%s proofReason:%s leafIndex:%s",
          childTag,
          parentResolution.kind,
          violation?.reason ?? "admin-policy",
          violation?.proofReason,
          violation?.leafIndex,
        );
        return parentResolution.kind === "deferred"
          ? { kind: "deferred" }
          : invalid;
      }
      const replayed = parentResolution.result;

      if (
        bytesToHex(replayed.newState.confirmationTag) !==
        bytesToHex(link.child.confirmationTag)
      ) {
        this.#log()(
          "tree-fed re-convergence: abandoning winner chain — link %s replayed to a different confirmationTag than the stored snapshot",
          childTag,
        );
        return invalid;
      }
    }

    return {
      kind: "resolved",
      resolution: {
        outcome: "recovered",
        winnerTip,
        winnerChain,
        edges: [],
        result: {
          kind: "newState",
          newState: winnerTip,
          actionTaken: "accept",
          consumed: [],
          aad: new Uint8Array(),
          senderLeafIndex: undefined,
        },
      },
    };
  }

  /**
   * Gathers app-payload witnesses for each tree candidate branch by re-decrypting
   * `witnessEnvelopes` against the states on the branch path above the shared fork
   * root, filtered to the convergence-eligible window (`convergence.md`). Keyed by
   * candidate tip tag.
   */
  async #gatherTreeWitnesses(
    set: TreeBranchSet,
    witnessEnvelopes: TEnvelope[],
  ): Promise<Map<string, AppWitness[]>> {
    const forkEpoch = this.#tree.epochOf(set.rootTag) ?? 0;
    const byTip = new Map<string, AppWitness[]>();
    for (const candidate of set.candidates) {
      const path = this.#tree.path(candidate.id);
      const rootIndex = path?.indexOf(set.rootTag) ?? -1;
      if (!path || rootIndex < 0) {
        byTip.set(candidate.id, []);
        continue;
      }
      const witnesses: AppWitness[] = [];
      // States strictly after the fork root — a witness must decrypt past it.
      for (const tag of path.slice(rootIndex + 1)) {
        const state = await this.#tree.stateAt(tag);
        if (!state) continue;
        for (const witness of await collectWitnessesAt({
          peeler: this.peeler,
          ciphersuite: this.ciphersuite,
          state,
          witnessEnvelopes,
          // CR-02: built from the node state itself, like every other seam.
          callback: this.#createAdminVerificationCallback(state),
        }))
          if (
            isWitnessEligible(
              witness,
              forkEpoch,
              candidate.tipEpoch,
              this.#policy,
            )
          )
            witnesses.push(witness);
      }
      byTip.set(candidate.id, witnesses);
    }
    return byTip;
  }

  /** The admin set of `state`, or `[]` when the admin policy does not decode. */
  #adminPubkeysOf(state: ClientState): string[] {
    try {
      return getAdminPolicy(state.groupContext.extensions) ?? [];
    } catch {
      return [];
    }
  }

  #createAdminVerificationCallback(
    state: ClientState = this.state,
  ): IncomingMessageCallback {
    const ciphersuiteId = this.ciphersuite.id;
    // CR-03: read ONLY the admin policy. `getMarmotGroupView` decodes every
    // cosmetic component (profile, routing, avatar, media, retention,
    // lifecycle) inside one `try` and returns null if any of them is
    // malformed; keying the admin gate off it let one undecodable optional
    // component switch admin-only-commit enforcement to accept-all for the
    // whole group. An absent policy is an empty admin set, never accept-all —
    // MDK `admins_of_group`.
    let adminPubkeys: string[] | undefined;
    try {
      adminPubkeys = getAdminPolicy(state.groupContext.extensions);
    } catch {
      // An undecodable admin policy cannot prove any committer is an admin, so
      // every commit is refused (fail closed; MDK's `admins_of_group` error
      // propagates the same way). Proposals still get pre-apply admission,
      // including the UPD-04/D-09 standalone Update gate -- otherwise a group
      // whose admin-policy bytes do not decode would admit an unvalidated
      // standalone Update, exactly the seam-asymmetry class this phase exists
      // to close (T-09-17).
      return (incoming) =>
        incoming.kind === "commit" ||
        validatePreApplyProposals([incoming.proposal], ciphersuiteId) ||
        findProposalSenderViolation(
          [incoming.proposal],
          state.ratchetTree,
          [],
          true,
        ) ||
        validateUpdateProposalAccountIdentityProofs(
          [incoming.proposal],
          state.ratchetTree,
          ciphersuiteId,
        ) ||
        validateGroupImageProposals({
          ratchetTree: state.ratchetTree,
          adminPubkeys: [],
          proposals: [incoming.proposal],
        }).kind !== "legal"
          ? "reject"
          : "accept";
    }

    return createAdminCommitPolicyCallback({
      ratchetTree: state.ratchetTree,
      adminPubkeys: adminPubkeys ?? [],
      ciphersuiteId,
      onUnverifiableCommit: "retry",
      // CR-01: removal legality is judged against this parent's required list.
      requiredIds: requiredComponentIdsOf(state),
    });
  }
}

/**
 * A `GroupContextExtensions` proposal that moves `app_data_dictionary` to the
 * end of the GroupContext extension list, for a commit that carries an
 * AppDataUpdate in a group whose dictionary is not already last. `undefined`
 * when no repair is needed or allowed.
 *
 * GroupContext extensions are an ordered list that feeds the key schedule.
 * ts-mls applies an AppDataUpdate by replacing the dictionary in place, while
 * OpenMLS (MDK) removes it and re-appends it (`Extensions::add_or_replace`).
 * Groups created before the dictionary was put last ([app_data_dictionary,
 * required_capabilities]) therefore compute a different GroupContext for every
 * AppDataUpdate commit on the two sides, and MDK rejects the commit with a
 * confirmation tag mismatch. Both libraries apply a GroupContextExtensions
 * proposal as a plain list replacement, and then update the dictionary at its
 * new (last) position, so one commit carrying the reordered list and the
 * AppDataUpdate is read identically by MDK, current marmot-ts and older
 * marmot-ts. Every later AppDataUpdate then needs no repair.
 *
 * Lifecycle (0x800c) enablement and disband commits are left alone: both MDK
 * and the spec allow no proposal besides their own updates in them. So is a
 * commit that references a standalone AppDataUpdate (see below).
 */
function dictionaryLastRepairFor(
  state: ClientState,
  committedProposals: readonly Proposal[],
  referencedProposals: readonly Proposal[],
): Proposal | undefined {
  // An AppDataUpdate must follow the GroupContextExtensions proposal in the
  // commit (draft-ietf-mls-extensions), and `createCommit` lists references
  // before inline proposals, so an inline repair cannot precede a referenced
  // AppDataUpdate.
  if (
    referencedProposals.some(
      (proposal) => proposal.proposalType === appDataUpdateProposalType,
    )
  )
    return undefined;
  let carriesAppDataUpdate = false;
  for (const proposal of committedProposals) {
    if (proposal.proposalType === defaultProposalTypes.group_context_extensions)
      return undefined;
    if (
      proposal.proposalType !== appDataUpdateProposalType ||
      !("appDataUpdate" in proposal)
    )
      continue;
    if (proposal.appDataUpdate.componentId === GROUP_LIFECYCLE_COMPONENT_ID)
      return undefined;
    carriesAppDataUpdate = true;
  }
  if (!carriesAppDataUpdate) return undefined;

  const extensions = state.groupContext.extensions;
  const dictionaryIndex = extensions.findIndex(
    (extension) => extension.extensionType === appDataDictionaryExtensionType,
  );
  if (dictionaryIndex === -1 || dictionaryIndex === extensions.length - 1)
    return undefined;
  return {
    proposalType: defaultProposalTypes.group_context_extensions,
    groupContextExtensions: {
      extensions: [
        ...extensions.filter((_, index) => index !== dictionaryIndex),
        extensions[dictionaryIndex]!,
      ],
    },
  };
}

/**
 * WR-05/CR-02: `state` with every staged proposal that would not pass
 * pre-apply admission removed from `unappliedProposals`, so `createCommit`
 * never bundles it by reference. Returns `state` itself when nothing is pruned.
 *
 * Covers an Add whose KeyPackage lacks a valid `0x8009` proof, an
 * `AppDataUpdate` whose payload does not decode (or that targets an id no
 * commit may write), and — WR-01 — an Update whose replacement leaf fails the
 * same account-identity gate the standalone Update-admission seam applies.
 * Such a proposal can only be staged by an older build or a rewind onto a
 * pre-upgrade snapshot; refusing the commit over it would block every local
 * commit — including `selfUpdate` and the `self_remove` auto-commit — for the
 * rest of the epoch, so it is dropped instead, mirroring MDK's discard of
 * invalid standalone proposals.
 *
 * Omitting Updates here was a live deadlock, not a cosmetic gap: Phase 9 made
 * a proof-invalid staged Update commit-blocking POST-apply in
 * {@link MarmotGroupEngine.#assertStagedCommitLegal}, while `createCommit`
 * went on bundling it by reference — so every `send({kind:"commit"})` and
 * `send({kind:"selfUpdate"})` threw `CommitLegalityError` for the rest of an
 * epoch that only a commit could end.
 *
 * Each staged proposal is validated ALONE and with no `requiredIds`, which is
 * exactly MDK's standalone-admission semantics. Batch-level verdicts (a
 * duplicate component id spanning two staged proposals, or a Remove of a
 * still-required component) are deliberately NOT evaluated here — pruning on
 * one would silently delete a proposal that is individually valid. Those are
 * caught by the batch check in {@link MarmotGroupEngine.#prepareOutboundCommitProposals}.
 */
function withoutInadmissibleStagedProposals(
  state: ClientState,
  ciphersuiteId: number,
): ClientState {
  const entries = Object.entries(state.unappliedProposals);
  if (entries.length === 0) return state;
  let adminPubkeys: string[] = [];
  try {
    adminPubkeys = getAdminPolicy(state.groupContext.extensions) ?? [];
  } catch {
    adminPubkeys = [];
  }
  const admissible = entries.filter(
    ([, staged]) =>
      !validatePreApplyProposals([staged], ciphersuiteId) &&
      !findProposalSenderViolation(
        [staged],
        state.ratchetTree,
        adminPubkeys,
        true,
      ) &&
      !validateUpdateProposalAccountIdentityProofs(
        [staged],
        state.ratchetTree,
        ciphersuiteId,
      ) &&
      // ts-mls refuses a Commit carrying a non-default proposal type
      // (`app_data_update`, `self_remove`) unless every continuing member
      // advertises it. Groups not created by marmot-ts need not require
      // `self_remove`, so one staged there would otherwise block every
      // local commit for the rest of the epoch.
      membersLackingProposalSupport(
        state.ratchetTree,
        staged.proposal,
        staged.senderLeafIndex,
      ).length === 0,
  );
  if (admissible.length === entries.length) return state;
  return { ...state, unappliedProposals: Object.fromEntries(admissible) };
}

function finiteAuditNumber(value: number): number {
  return Number.isFinite(value) ? value : Number.MAX_SAFE_INTEGER;
}

function auditSendIntentKind(intent: SendIntent): string {
  switch (intent.kind) {
    case "applicationMessage":
      return "app_message";
    case "proposal":
      return "proposal";
    case "commit":
      return "group_evolution";
    case "selfUpdate":
      return "self_update";
    case "foundingAdd":
      return "founding_add";
  }
}

function auditSendResultKind<TEnvelope>(result: SendResult<TEnvelope>): string {
  switch (result.kind) {
    case "applicationMessage":
      return "application_message";
    case "proposal":
      return "proposal";
    case "groupEvolution":
      return "group_evolution";
    case "selfUpdate":
      return "self_update";
    case "foundingGroupCreated":
      return "founding_group_created";
  }
}

function auditIngestOutcome<TEnvelope>(
  result: DispositionedIngestResult<TEnvelope>,
): { kind: string; staleReason?: string } | undefined {
  switch (result.disposition.kind) {
    case "accepted":
      return { kind: "processed" };
    case "deferred":
      return { kind: "buffered" };
    case "stale":
      return { kind: "stale", staleReason: auditStaleReason(result) };
    case "invalidated":
      return undefined;
  }
}

function auditStaleReason<TEnvelope>(
  result: DispositionedIngestResult<TEnvelope>,
): string | undefined {
  switch (result.kind) {
    case "skipped":
      return result.reason;
    case "unreadable":
      return result.decryptFailure ? "decrypt_failed" : "unreadable";
    case "rejected":
      return "rejected";
    case "removed":
      return "removed";
    case "processed":
    case "deferred":
    case "refused":
    case "invalidated":
    case "autoCommit":
    case "appliedNotifications":
    case "stateRevalidated":
    case "stateInvalidated":
      return undefined;
  }
}

function auditResultEpoch<TEnvelope>(
  result: DispositionedIngestResult<TEnvelope>,
): number | undefined {
  switch (result.kind) {
    case "invalidated":
      return result.epoch;
    case "stateInvalidated":
      return result.forkEpoch;
    case "appliedNotifications":
    case "stateRevalidated":
      return undefined;
    case "deferred":
    case "refused":
    case "processed":
    case "rejected":
    case "skipped":
    case "unreadable":
    case "autoCommit":
    case "removed":
      return undefined;
  }
}
