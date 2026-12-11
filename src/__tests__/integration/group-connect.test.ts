import {
  unlockGiftWrap,
  type Rumor,
} from "applesauce-common/helpers/gift-wrap";
import { PrivateKeyAccount } from "applesauce-accounts/accounts";
import { getEventHash } from "applesauce-core/helpers/event";
import { firstValueFrom } from "rxjs";
import {
  CiphersuiteImpl,
  defaultCryptoProvider,
  getCiphersuiteImpl,
  createCommit,
  createApplicationMessage,
  encode,
  mlsMessageEncoder,
  unsafeTestingAuthenticationService,
} from "ts-mls";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GroupsManager } from "../../client/groups-manager.js";
import { fakeVerifyEvent } from "../../client/verify.js";
import {
  getNostrGroupIdHex,
  serializeClientState,
  deserializeClientState,
} from "../../core/client-state.js";
import type { NostrEvent } from "applesauce-core/helpers";
import type { Observer } from "../../client/nostr-interface.js";
import type { DispositionedIngestResult } from "../../client/session/group-session.js";

import { createApplicationMessageIntent } from "../../client/group/application-message.js";
import { MarmotClient } from "../../client/marmot-client.js";
import { MarmotGroup } from "../../client/group/marmot-group.js";
import { deserializeApplicationData } from "../../core/group-message.js";
import {
  createGroupEvent,
  serializeApplicationRumor,
} from "../../core/group-message.js";
import { commitDigest } from "../../core/convergence.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { ADDRESSABLE_KEY_PACKAGE_KIND } from "../../core/protocol.js";
import { unixNow } from "../../utils/nostr.js";
import { MockNetwork } from "../helpers/mock-network.js";
import { memoryDatabase, openGroup } from "../helpers/database.js";
import type {
  DeliveryRow,
  MarmotDatabase,
  MarmotGroupDatabase,
} from "../../client/storage/database/types.js";

const RELAYS = ["wss://mock-relay.test"];

type MessageHooks = {
  put?: (rumorId: string, write: () => Promise<void>) => Promise<void>;
  delete?: (rumorId: string, write: () => Promise<void>) => Promise<void>;
};

/** Intercepts writes to a group database's `messages` table; returns a restore function. */
function interceptMessages(
  db: MarmotGroupDatabase,
  hooks: MessageHooks,
): () => void {
  const original = db.transaction;
  const transaction: MarmotGroupDatabase["transaction"] = original.bind(db);
  db.transaction = (fn) =>
    transaction((tx) =>
      fn({
        ...tx,
        messages: {
          ...tx.messages,
          put: (row) =>
            hooks.put
              ? hooks.put(row.id, () => tx.messages.put(row))
              : tx.messages.put(row),
          delete: (id) =>
            hooks.delete
              ? hooks.delete(id, () => tx.messages.delete(id))
              : tx.messages.delete(id),
        },
      }),
    );
  return () => {
    db.transaction = original;
  };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("connection admission", () => {
  async function setup(withPeer = false) {
    const network = new MockNetwork(RELAYS);
    const observers: Partial<Observer<NostrEvent>>[] = [];
    const unsubscribes = vi.fn();
    vi.spyOn(network, "request").mockResolvedValue([]);
    const subscribed = deferred();
    vi.spyOn(network, "subscription").mockImplementation(() => ({
      subscribe(observer) {
        observers.push(observer);
        subscribed.resolve();
        return { unsubscribe: unsubscribes };
      },
    }));
    const manager = new GroupsManager({
      database: memoryDatabase(),
      signer: PrivateKeyAccount.generateNew().signer,
      network,
      verifyEvent: fakeVerifyEvent,
    });
    const group = await manager.create("queued", { relays: RELAYS });
    let peerGroup: MarmotGroup | undefined;
    if (withPeer) {
      const account = PrivateKeyAccount.generateNew();
      const peer = new MarmotClient({
        database: memoryDatabase(),
        signer: account.signer,
        network,
        clientId: "ab".repeat(32),
      });
      await peer.keyPackages.create({ relays: RELAYS });
      await manager.invite(
        group.id,
        network.events.find(
          (item) => item.kind === ADDRESSABLE_KEY_PACKAGE_KIND,
        )!,
      );
      const welcomeRumor = await unlockGiftWrap(
        network.events.find((item) => item.kind === 1059)!,
        account.signer,
      );
      peerGroup = (await peer.joinGroupFromWelcome({ welcomeRumor })).group;
    }
    const event = (id: string): NostrEvent => ({
      id,
      pubkey: "00".repeat(32),
      sig: "00".repeat(64),
      kind: 445,
      created_at: 1,
      content: "",
      tags: [["h", getNostrGroupIdHex(group.state)]],
    });
    return {
      manager,
      group,
      network,
      observers,
      unsubscribes,
      subscribed,
      event,
      peerGroup,
    };
  }

  it("fully drains admitted generators while other groups proceed", async () => {
    const { manager, group, observers, event } = await setup();
    const other = await manager.create("independent", { relays: RELAYS });
    await manager.connect(group.id);
    await manager.connect(group.id);
    await manager.connect(other.id);
    // Connecting a live group again opens no second subscription.
    expect(observers).toHaveLength(2);
    const yielded = deferred();
    const release = deferred();
    const finished = deferred();
    const independent = deferred();
    const starts: string[] = [];
    vi.spyOn(group, "ingest").mockImplementation(async function* (events) {
      starts.push(events[0]!.id);
      if (events[0]!.id === "first") {
        yield {
          kind: "unreadable",
          event: events[0],
          errors: [new Error("stale fixture wrapper")],
          disposition: { kind: "stale", category: "stale_epoch" },
        } satisfies DispositionedIngestResult;
        yielded.resolve();
        await release.promise;
        starts.push("first-drained");
      } else finished.resolve();
    });
    vi.spyOn(other, "ingest").mockImplementation(async function* () {
      independent.resolve();
    });
    observers[0]!.next!(event("first"));
    await yielded.promise;
    observers[0]!.next!(event("second"));
    observers[1]!.next!({
      ...event("other"),
      tags: [["h", getNostrGroupIdHex(other.state)]],
    });
    await independent.promise;
    expect(starts).toEqual(["first"]);
    manager.disconnect(group.id);
    observers[0]!.next!(event("late"));
    release.resolve();
    await finished.promise;
    expect(starts).toEqual(["first", "first-drained", "second"]);
    manager.disconnect(other.id);
  });

  it("cancels pending connectAll backfill before admission and subscription", async () => {
    const { manager, group, network, event } = await setup();
    const request = deferred<NostrEvent[]>();
    vi.spyOn(network, "request").mockReturnValue(request.promise);
    const ingest = vi.spyOn(group, "ingest");
    const listeners = group.listenerCount("disbanded");
    manager.connectAll();
    manager.disconnectAll();
    request.resolve([event("backfill")]);
    // Fence the backfill continuation without waiting on a timer.
    await request.promise;
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(ingest).not.toHaveBeenCalled();
    expect(network.subscription).not.toHaveBeenCalled();
    expect(group.listenerCount("disbanded")).toBe(listeners);
    expect(group.listenerCount("ingestResult")).toBe(0);
  });

  it("recovers a failed batch and deduplicates trusted ids", async () => {
    const { manager, group, observers, event } = await setup();
    await manager.connect(group.id);
    const failed = deferred();
    const finished = deferred();
    const starts: string[] = [];
    vi.spyOn(group, "ingest").mockImplementation(async function* (events) {
      starts.push(events[0]!.id);
      if (events[0]!.id === "failed") {
        failed.resolve();
        throw new Error("batch failure");
      }
      finished.resolve();
    });
    observers[0]!.next!(event("failed"));
    await failed.promise;
    observers[0]!.next!(event("same"));
    observers[0]!.next!(event("same"));
    await finished.promise;
    // A reconnect's backfill is an explicit fence behind both admitted callbacks.
    manager.disconnect(group.id);
    await manager.connect(group.id);
    expect(starts).toEqual(["failed", "same"]);
    manager.disconnect(group.id);
  });

  it("drains queued work after disconnect and rejects later callbacks", async () => {
    const { manager, group, observers, event } = await setup();
    await manager.connect(group.id);
    const entered = deferred();
    const release = deferred();
    const done = deferred();
    const starts: string[] = [];
    vi.spyOn(group, "ingest").mockImplementation(async function* (events) {
      starts.push(events[0]!.id);
      if (events[0]!.id === "one") {
        entered.resolve();
        await release.promise;
        starts.push("drained");
      } else done.resolve();
    });
    observers[0]!.next!(event("one"));
    await entered.promise;
    observers[0]!.next!(event("two"));
    manager.disconnect(group.id);
    observers[0]!.next!(event("three"));
    expect(group.listenerCount("ingestResult")).toBe(1);
    release.resolve();
    await done.promise;
    await manager.connect(group.id);
    manager.disconnect(group.id);
    expect(starts).toEqual(["one", "drained", "two"]);
    expect(group.listenerCount("ingestResult")).toBe(0);
  });

  it("cancels a connect's backfill when the group is disconnected", async () => {
    const { manager, group, network, event } = await setup();
    const requested = deferred();
    const request = deferred<NostrEvent[]>();
    vi.spyOn(network, "request").mockImplementation(() => {
      requested.resolve();
      return request.promise;
    });
    const ingest = vi.spyOn(group, "ingest");
    const connecting = manager.connect(group.id);
    await requested.promise;
    manager.disconnect(group.id);
    request.resolve([event("late")]);
    await connecting;
    expect(manager.isLive(group.id)).toBe(false);
    expect(ingest).not.toHaveBeenCalled();
    expect(network.subscription).not.toHaveBeenCalled();
    expect(group.listenerCount("ingestResult")).toBe(0);
  });

  it.each(["connect", "connectAll"] as const)(
    "%s forwards live and settle-timer invalidations exactly once",
    async (mode) => {
      const {
        manager,
        group,
        peerGroup,
        network,
        observers,
        subscribed,
        event,
      } = await setup(true);
      let fire!: () => void;
      // The settle timer re-arms when it fires before the engine clock reaches
      // the cutoff, so the test owns the clock and passes the window first.
      let clockMs = Date.now();
      const timedGroup = new MarmotGroup(
        deserializeClientState(serializeClientState(group.state)),
        {
          database: await openGroup(manager.database, group.id),
          signer: manager.signer,
          network,
          ciphersuite: group.ciphersuite,
          now: () => clockMs,
          scheduler: {
            setTimer: (_ms, callback) => {
              fire = callback;
              return {};
            },
            clearTimer: () => {},
          },
        },
      );
      // Use the real facade, with session results controlled independently of cryptography.
      const invalidation = {
        kind: "stateInvalidated",
        commitDigest: new Uint8Array(32),
        forkEpoch: 1,
        withdrawn: [],
        disposition: { kind: "invalidated" },
      } satisfies DispositionedIngestResult;
      const ingest = vi
        .spyOn(timedGroup.session, "ingest")
        .mockImplementation(async function* () {
          yield invalidation;
        });
      vi.spyOn(timedGroup.session, "driveConvergence").mockResolvedValue([
        invalidation,
      ]);
      vi.spyOn(manager, "get").mockResolvedValue(timedGroup);
      // Registry-backed connectAll receives the same replacement through its public loaded event.
      const results: DispositionedIngestResult[] = [];
      manager.on("ingestResult", (_id, result) => {
        if (result.kind === "stateInvalidated") results.push(result);
      });
      if (mode === "connect") await manager.connect(group.id);
      else manager.connectAll();
      if (mode === "connectAll") {
        manager.unload(group.id);
        manager.emit("loaded", timedGroup);
      }
      await subscribed.promise;
      const emitted = deferred();
      timedGroup.once("ingestResult", () => emitted.resolve());
      observers.at(-1)!.next!(event("live"));
      await emitted.promise;
      expect(results).toEqual([invalidation]);
      // A real inbound commit arms the settlement callback, then the controlled
      // session driver supplies the invalidation on that timer edge.
      ingest.mockRestore();
      await peerGroup!.selfUpdate();
      for await (const result of timedGroup.ingest([network.events.at(-1)!]))
        void result;
      expect(fire).toBeTypeOf("function");
      const timerResult = deferred();
      timedGroup.once("ingestResult", () => timerResult.resolve());
      clockMs += 60_000;
      fire();
      await timerResult.promise;
      expect(results).toEqual([invalidation, invalidation]);
      manager.disconnectAll();
      expect(timedGroup.listenerCount("ingestResult")).toBe(0);
    },
  );
});

/** Resolve on the group's next applicationMessage, decoded; rejects after `ms`. */
function nextMessage(group: MarmotGroup, ms = 2000): Promise<Rumor> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out")), ms);
    group.once("applicationMessage", (bytes: Uint8Array) => {
      clearTimeout(timer);
      resolve(deserializeApplicationData(bytes));
    });
  });
}

function chatRumor(pubkey: string, content: string): Rumor {
  const rumor: Rumor = {
    id: "",
    kind: 9,
    pubkey,
    created_at: unixNow(),
    content,
    tags: [],
  };
  rumor.id = getEventHash(rumor);
  return rumor;
}

describe("GroupsManager.connect / connectAll (inbound transport)", () => {
  let adminAccount: PrivateKeyAccount<any>;
  let inviteeAccount: PrivateKeyAccount<any>;
  let ciphersuite: CiphersuiteImpl;
  let mockNetwork: MockNetwork;
  let adminClient: MarmotClient;
  let inviteeClient: MarmotClient;
  /** The invitee's databases, shared across restarts. */
  let memberStorage: MarmotDatabase;
  /** Reads a group's persisted delivery rows: evidence rows and support counts. */
  const deliveredEvidence = async (groupId: Uint8Array) => {
    const db = await openGroup(memberStorage, groupId);
    return {
      evidence: await db.deliveries.withEvidence(),
      support: (rumorId: string) => db.deliveries.countByRumor(rumorId),
      messages: (await db.messages.query({})).map((row) => row.id),
    };
  };
  /** Whether a group left nothing behind: no account row and an empty database. */
  /** `rowStatus` is the status of the account row a group leaves behind. */
  const groupIsGone = async (groupId: Uint8Array, rowStatus?: string) => {
    const id = bytesToHex(groupId);
    const db = await openGroup(memberStorage, id);
    const record = await db.group();
    return (
      (await memberStorage.account.groups.get(id))?.status === rowStatus &&
      record.state === undefined &&
      (await db.deliveries.withEvidence()).length === 0 &&
      record.historyRoot === undefined &&
      (await db.history.nodes()).length === 0 &&
      (await db.messages.query({})).length === 0
    );
  };

  beforeEach(async () => {
    adminAccount = PrivateKeyAccount.generateNew();
    inviteeAccount = PrivateKeyAccount.generateNew();
    ciphersuite = await getCiphersuiteImpl(
      "MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519",
      defaultCryptoProvider,
    );
    void ciphersuite;
    mockNetwork = new MockNetwork();

    adminClient = new MarmotClient({
      database: memoryDatabase(),
      signer: adminAccount.signer,
      network: mockNetwork,
    });

    memberStorage = memoryDatabase();
    inviteeClient = new MarmotClient({
      database: memberStorage,
      signer: inviteeAccount.signer,
      network: mockNetwork,
      clientId: "cd".repeat(32),
    });
  });

  it.each(
    (["connect", "connectAll"] as const).flatMap((mode) =>
      (["restart", "live", "timer", "reconverge", "failure"] as const).map(
        (path) => [mode, path] as const,
      ),
    ),
  )(
    "%s retracts a real losing rumor via %s with its producing digest",
    async (mode, path) => {
      const { adminGroup, inviteeGroup } = await adminAndInvitee();
      let now = 0;
      let fire!: () => void;
      const receiver =
        path === "timer"
          ? new MarmotGroup(
              deserializeClientState(serializeClientState(inviteeGroup.state)),
              {
                database: await openGroup(memberStorage, inviteeGroup.id),
                signer: inviteeAccount.signer,
                network: mockNetwork,
                ciphersuite: inviteeGroup.ciphersuite,
                now: () => now,
                scheduler: {
                  setTimer: (_ms, callback) => {
                    fire = callback;
                    return {};
                  },
                  clearTimer: () => {},
                },
              },
            )
          : inviteeGroup;
      const context = {
        cipherSuite: adminGroup.ciphersuite,
        authService: unsafeTestingAuthenticationService,
      };
      const make = () =>
        createCommit({
          context,
          state: adminGroup.state,
          wireAsPublicMessage: true,
          ratchetTreeExtension: true,
          extraProposals: [],
        });
      const forks = await Promise.all([make(), make()]);
      forks.sort((a, b) =>
        bytesToHex(
          commitDigest(encode(mlsMessageEncoder, a.commit)),
        ).localeCompare(
          bytesToHex(commitDigest(encode(mlsMessageEncoder, b.commit))),
        ),
      );
      const [winning, losing] = forks;
      const losingEvent = await createGroupEvent({
        message: losing.commit,
        state: adminGroup.state,
        ciphersuite: adminGroup.ciphersuite,
      });
      const winningEvent = await createGroupEvent({
        message: winning.commit,
        state: adminGroup.state,
        ciphersuite: adminGroup.ciphersuite,
      });
      for await (const r of receiver.ingest([losingEvent])) void r;
      const rumor = chatRumor(
        await adminAccount.signer.getPublicKey(),
        "losing before restart",
      );
      const payload = serializeApplicationRumor(rumor);
      const app = await createApplicationMessage({
        context,
        state: losing.newState,
        message: payload,
      });
      const event = await createGroupEvent({
        message: app.message,
        state: losing.newState,
        ciphersuite: adminGroup.ciphersuite,
      });
      const accepted = [];
      for await (const r of receiver.ingest([event])) accepted.push(r);
      expect(
        accepted.some(
          (r) =>
            r.kind === "processed" && r.result.kind === "applicationMessage",
        ),
      ).toBe(true);
      expect(await receiver.store.getTimeline({})).toEqual([rumor]);
      expect(
        await firstValueFrom(receiver.store.timeline({ limit: 1 })),
      ).toEqual([rumor]);
      const restart = path === "restart" || path === "failure";
      if (restart) inviteeClient.groups.unload(inviteeGroup.id);
      const restarted = restart
        ? new MarmotClient({
            database: memberStorage,
            signer: inviteeAccount.signer,
            network: mockNetwork,
          })
        : inviteeClient;
      const restored = restart
        ? await restarted.groups.get(inviteeGroup.id)
        : receiver;
      if (path === "timer") {
        vi.spyOn(restarted.groups, "get").mockResolvedValue(restored);
        restarted.groups.unload(inviteeGroup.id);
      }
      const snapshots: Rumor[][] = [];
      const subscribedTimeline = restored.store
        .timeline({ limit: 1 }, { batchWindow: false })
        .subscribe((rumors) => snapshots.push(rumors));
      expect(
        await firstValueFrom(restored.store.timeline({ limit: 1 })),
      ).toEqual([rumor]);
      const errors: Error[] = [];
      restored.on("historyError", (error) => errors.push(error));
      const failure = new Error("removal offline");
      const restoreRemoval =
        path === "failure"
          ? interceptMessages(restored.database, {
              delete: () => Promise.reject(failure),
            })
          : undefined;
      // The retraction commits with the branch switch, so a failed removal
      // fails (and rolls back) the whole save.
      const saveFailed = deferred<unknown>();
      if (path === "failure") {
        const save = restored.session.save.bind(restored.session);
        vi.spyOn(restored.session, "save").mockImplementation(async (force) => {
          try {
            return await save(force);
          } catch (error) {
            saveFailed.resolve(error);
            throw error;
          }
        });
      }
      const results: DispositionedIngestResult[] = [];
      const invalidated = deferred();
      restarted.groups.on("ingestResult", (_id, r) => {
        if (r.kind === "invalidated") {
          results.push(r);
          invalidated.resolve();
        }
      });
      const subscribed = deferred();
      const original = mockNetwork.subscription.bind(mockNetwork);
      vi.spyOn(mockNetwork, "subscription").mockImplementation((...args) => {
        const stream = original(...args);
        return {
          subscribe(observer) {
            const handle = stream.subscribe(observer);
            subscribed.resolve();
            return handle;
          },
        };
      });
      if (mode === "connect") await restarted.groups.connect(restored.id);
      else restarted.groups.connectAll();
      if (path === "timer" && mode === "connectAll")
        restarted.groups.emit("loaded", restored);
      await subscribed.promise;
      if (path === "reconverge") {
        restored.forkTree.recordCommit(
          bytesToHex(adminGroup.state.confirmationTag),
          winning.commit,
          winning.newState,
        );
        await restored.reconverge();
      } else {
        if (path === "timer") now = 1_000_000;
        await mockNetwork.publish(RELAYS, winningEvent);
        if (path === "timer") {
          // Fence connection admission before firing the retained-input continuation.
          restarted.groups.disconnect(restored.id);
          await restarted.groups.connect(restored.id);
          expect(results).toEqual([]);
          expect(fire).toBeTypeOf("function");
          fire();
        }
      }
      if (path === "failure") {
        expect(await saveFailed.promise).toBe(failure);
        // Whatever was announced live, the failed switch left no durable trace.
        expect(results.length).toBeLessThanOrEqual(1);
      } else {
        await invalidated.promise;
        expect(results).toHaveLength(1);
      }
      if (results.length)
        expect(results[0]).toMatchObject({
          kind: "invalidated",
          event,
          transportId: event.id,
          rumorId: rumor.id,
          payload,
          tag: bytesToHex(losing.newState.confirmationTag),
          epoch: Number(losing.newState.groupContext.epoch),
          commitDigest: commitDigest(encode(mlsMessageEncoder, losing.commit)),
        });
      restarted.groups.disconnectAll();
      let current = restored;
      if (path === "failure") {
        // The retraction shares the save transaction: its failure rolls the
        // whole switch back, so the durable history still shows the rumor
        // with its losing delivery evidence intact.
        void errors;
        const saved = await deliveredEvidence(restored.id);
        expect(saved.messages).toEqual([rumor.id]);
        expect(await saved.support(rumor.id)).toBe(1);
        expect(saved.evidence).toEqual([
          expect.objectContaining({
            id: `${bytesToHex(losing.newState.confirmationTag)}:${event.id}`,
            rumorId: rumor.id,
          }),
        ]);
        restoreRemoval!();
        restarted.groups.unload(restored.id);
        const retried = new MarmotClient({
          database: memberStorage,
          signer: inviteeAccount.signer,
          network: mockNetwork,
        });
        const retryGroup = await retried.groups.get(restored.id);
        current = retryGroup;
        await expect(restored.reconverge()).rejects.toThrow("Group unloaded");
        // Whichever save last committed, branch and history agree: the losing
        // branch still shows the rumor, the winning branch never does.
        const onWinning =
          bytesToHex(retryGroup.state.confirmationTag) ===
          bytesToHex(winning.newState.confirmationTag);
        const durable = await deliveredEvidence(restored.id);
        expect(durable.messages).toEqual(onWinning ? [] : [rumor.id]);
        expect(await durable.support(rumor.id)).toBe(onWinning ? 0 : 1);
        // Re-delivering the winning commit after restart completes the switch
        // exactly once.
        const retriedResults: DispositionedIngestResult[] = [];
        for await (const r of retryGroup.ingest([winningEvent]))
          if (r.kind === "invalidated") retriedResults.push(r);
        expect(retriedResults).toHaveLength(onWinning ? 0 : 1);
        await retryGroup.reconverge();
        expect(await retryGroup.store.getTimeline({})).toEqual([]);
        const retriedRows = await deliveredEvidence(restored.id);
        expect(retriedRows.messages).toEqual([]);
        expect(await retriedRows.support(rumor.id)).toBe(0);
      } else {
        await vi.waitFor(() => expect(snapshots.at(-1)).toEqual([]));
        expect(
          await (
            await openGroup(memberStorage, restored.id)
          ).messages.query({}),
        ).toEqual([]);
      }
      subscribedTimeline.unsubscribe();
      await current.reconverge();
      if (path !== "failure") expect(results).toHaveLength(1);
    },
  );

  /** Real sibling commits and distinct sender ratchets, retaining stores for restart. */
  async function losingDeliveries(contents: string[], shared = false) {
    const { adminGroup, inviteeGroup: receiver } = await adminAndInvitee();
    const context = {
      cipherSuite: adminGroup.ciphersuite,
      authService: unsafeTestingAuthenticationService,
    };
    const sharedRumor = shared
      ? chatRumor(await adminAccount.signer.getPublicKey(), contents[0])
      : undefined;
    if (sharedRumor) {
      const app = await createApplicationMessage({
        context,
        state: adminGroup.state,
        message: serializeApplicationRumor(sharedRumor),
      });
      const event = await createGroupEvent({
        message: app.message,
        state: adminGroup.state,
        ciphersuite: adminGroup.ciphersuite,
      });
      adminGroup.state = app.newState;
      for await (const result of receiver.ingest([event])) void result;
    }
    const make = () =>
      createCommit({
        context,
        state: adminGroup.state,
        wireAsPublicMessage: true,
        ratchetTreeExtension: true,
        extraProposals: [],
      });
    const forks = await Promise.all([make(), make()]);
    forks.sort((a, b) =>
      bytesToHex(
        commitDigest(encode(mlsMessageEncoder, a.commit)),
      ).localeCompare(
        bytesToHex(commitDigest(encode(mlsMessageEncoder, b.commit))),
      ),
    );
    const [winning, losing] = forks;
    const wrap = (
      message: Parameters<typeof createGroupEvent>[0]["message"],
      state: typeof adminGroup.state,
    ) =>
      createGroupEvent({ message, state, ciphersuite: adminGroup.ciphersuite });
    const winningEvent = await wrap(winning.commit, adminGroup.state);
    for await (const result of receiver.ingest([
      await wrap(losing.commit, adminGroup.state),
    ]))
      void result;
    let sender = losing.newState;
    const rumors: Rumor[] = [];
    for (const content of contents) {
      const rumor =
        sharedRumor ??
        chatRumor(await adminAccount.signer.getPublicKey(), content);
      rumors.push(rumor);
      const app = await createApplicationMessage({
        context,
        state: sender,
        message: serializeApplicationRumor(rumor),
      });
      const event = await wrap(app.message, sender);
      sender = app.newState;
      const accepted: DispositionedIngestResult[] = [];
      for await (const result of receiver.ingest([event]))
        accepted.push(result);
      expect(
        accepted.some(
          (result) =>
            result.kind === "processed" &&
            result.result.kind === "applicationMessage",
        ),
      ).toBe(true);
    }
    const snapshot = () => deliveredEvidence(receiver.id);
    const restart = async () => {
      inviteeClient.groups.unload(receiver.id);
      const client = new MarmotClient({
        database: memberStorage,
        signer: inviteeAccount.signer,
        network: mockNetwork,
      });
      return client.groups.get(receiver.id);
    };
    const winningDelivery = async (rumor: Rumor) => {
      const app = await createApplicationMessage({
        context,
        state: winning.newState,
        message: serializeApplicationRumor(rumor),
      });
      for await (const result of receiver.ingest([
        await wrap(app.message, winning.newState),
      ]))
        void result;
    };
    return {
      receiver,
      winningEvent,
      winningDelivery,
      rumors,
      snapshot,
      restart,
    };
  }

  it.each(["first invalidation", "before last removal"])(
    "recovers the entire losing delivery batch after interruption at %s",
    async (boundary) => {
      const { receiver, winningEvent, rumors, snapshot, restart } =
        await losingDeliveries(["one", "two", "three"]);
      expect((await snapshot()).evidence).toHaveLength(3);
      let calls = 0;
      const restoreRemoval = interceptMessages(receiver.database, {
        delete: async (_id, remove) => {
          calls++;
          if (calls >= (boundary === "first invalidation" ? 1 : 3))
            throw new Error("interrupted cleanup");
          return remove();
        },
      });
      // Every retraction shares the branch switch's transaction, so an
      // interruption at any removal rolls the whole batch back.
      await expect(
        (async () => {
          for await (const result of receiver.ingest([winningEvent]))
            void result;
        })(),
      ).rejects.toThrow("interrupted cleanup");
      const saved = await snapshot();
      expect(saved.evidence).toHaveLength(3);
      expect([...saved.messages].sort()).toEqual(
        rumors.map((rumor) => rumor.id).sort(),
      );
      for (const rumor of rumors) expect(await saved.support(rumor.id)).toBe(1);
      restoreRemoval();
      const restored = await restart();
      for await (const result of restored.ingest([winningEvent])) void result;
      await restored.reconverge();
      expect(await restored.store.getTimeline({})).toEqual([]);
      const cleaned = await snapshot();
      expect(cleaned.evidence).toEqual([]);
      expect(cleaned.messages).toEqual([]);
    },
  );

  it.each(["shared", "restored shared", "restored winning"])(
    "preserves canonical rumor visibility while retracting a duplicate transport (%s)",
    async (path) => {
      const {
        receiver,
        winningEvent,
        winningDelivery,
        rumors,
        snapshot,
        restart,
      } = await losingDeliveries(
        ["same inner rumor"],
        path !== "restored winning",
      );
      const removed = vi.fn();
      const subscription = receiver.store.remove$.subscribe(removed);
      const invalidated: DispositionedIngestResult[] = [];
      for await (const result of receiver.ingest([winningEvent]))
        if (result.kind === "invalidated") invalidated.push(result);
      expect(invalidated).toHaveLength(1);
      expect(invalidated[0]).toMatchObject({
        rumorId: rumors[0].id,
        transportId: expect.any(String),
      });
      if (path === "restored winning") await winningDelivery(rumors[0]);
      // Canonical support keeps the rumor's row across restart.
      expect(await (await snapshot()).support(rumors[0].id)).toBeGreaterThan(0);
      expect((await snapshot()).messages).toEqual([rumors[0].id]);
      const restored = await restart();
      await restored.reconverge();
      expect(await restored.store.getTimeline({})).toEqual([rumors[0]]);
      expect((await snapshot()).messages).toEqual([rumors[0].id]);
      expect(await receiver.store.getTimeline({})).toEqual([rumors[0]]);
      expect(removed).toHaveBeenCalledTimes(
        path === "restored winning" ? 1 : 0,
      );
      subscription.unsubscribe();
    },
  );

  it.each(["destroy", "manager destroy", "leave"])(
    "%s purges plaintext delivery evidence and messages without touching another group",
    async (path) => {
      const { receiver, snapshot } = await losingDeliveries([
        "private ledger content",
      ]);
      expect((await snapshot()).evidence).toHaveLength(1);
      expect((await snapshot()).messages).toHaveLength(1);
      const unrelated = await openGroup(memberStorage, "ff".repeat(32));
      const foreign: DeliveryRow = {
        id: "foreign",
        rumorId: "r",
        stateTag: "aa".repeat(32),
        epoch: 0,
        transportId: "bb".repeat(32),
        createdAt: 0,
        evidence: {
          envelope: {
            id: "bb".repeat(32),
            pubkey: "cc".repeat(32),
            created_at: 0,
            kind: 445,
            tags: [],
            content: "",
            sig: "dd".repeat(64),
          },
          message: Uint8Array.of(42),
          payload: Uint8Array.of(42),
        },
      };
      await unrelated.transaction((tx) => tx.deliveries.put(foreign));
      if (path === "leave") await inviteeClient.groups.leave(receiver.id);
      else if (path === "manager destroy")
        await inviteeClient.groups.destroy(receiver.id);
      else await receiver.destroy();
      await receiver.destroy(); // Repeat cleanup is safe.
      await receiver.save(true); // Stale references must not recreate the group.
      // Leaving keeps only the account row, so the departure stays visible.
      const left = path === "leave";
      expect(await groupIsGone(receiver.id, left ? "left" : undefined)).toBe(
        true,
      );
      expect(await unrelated.deliveries.withEvidence()).toEqual([foreign]);
      expect(await receiver.store.getTimeline({})).toEqual([]);
      const restarted = new MarmotClient({
        database: memberStorage,
        signer: inviteeAccount.signer,
        network: mockNetwork,
      });
      await expect(restarted.groups.get(receiver.id)).rejects.toThrow(
        left ? /was left/ : /not found/,
      );
      expect(await restarted.groups.listIds()).not.toContainEqual(receiver.id);
      if (left) {
        await restarted.groups.destroy(receiver.id);
        expect(await groupIsGone(receiver.id)).toBe(true);
      }
    },
  );

  it.each(["history", "delivery snapshot"])(
    "destroy fences an admitted ingest paused in a %s write",
    async (boundary) => {
      const { receiver, winningEvent, winningDelivery, rumors } =
        await losingDeliveries(["delayed private content"]);
      for await (const result of receiver.ingest([winningEvent])) void result;
      const entered = deferred();
      const release = deferred();
      const gate = async () => {
        entered.resolve();
        await release.promise;
      };
      if (boundary === "history") {
        interceptMessages(receiver.database, {
          put: async (_id, write) => {
            await gate();
            return write();
          },
        });
      } else {
        const transaction: MarmotGroupDatabase["transaction"] =
          receiver.database.transaction.bind(receiver.database);
        receiver.database.transaction = (fn) =>
          transaction((tx) =>
            fn({
              ...tx,
              deliveries: {
                ...tx.deliveries,
                put: async (row) => {
                  await gate();
                  return tx.deliveries.put(row);
                },
              },
            }),
          );
      }
      const work = winningDelivery(rumors[0]);
      await entered.promise;
      const destruction = receiver.destroy();
      release.resolve();
      await work;
      await destruction;
      expect(await groupIsGone(receiver.id)).toBe(true);
      expect(await receiver.store.getTimeline({})).toEqual([]);
      for await (const result of receiver.ingest([])) void result;
      await receiver.reconverge();
      expect(await groupIsGone(receiver.id)).toBe(true);
    },
  );

  /** Admin creates a group and the invitee joins it. */
  async function adminAndInvitee(): Promise<{
    adminGroup: MarmotGroup;
    inviteeGroup: MarmotGroup;
  }> {
    const adminPubkey = await adminAccount.signer.getPublicKey();
    const inviteePubkey = await inviteeAccount.signer.getPublicKey();

    await inviteeClient.keyPackages.create({ relays: RELAYS });
    const keyPackageEvent = mockNetwork.events.find(
      (e) => e.kind === ADDRESSABLE_KEY_PACKAGE_KIND,
    )!;

    const adminGroup = await adminClient.groups.create("Connect Group", {
      adminPubkeys: [adminPubkey],
      relays: RELAYS,
    });
    await adminClient.groups.invite(adminGroup.id, keyPackageEvent);

    const giftWraps = await mockNetwork.request(["wss://mock-inbox.test"], {
      kinds: [1059],
      "#p": [inviteePubkey],
    });
    const welcomeRumor = await unlockGiftWrap(
      giftWraps[0],
      inviteeAccount.signer,
    );
    const { group: inviteeGroup } = await inviteeClient.joinGroupFromWelcome({
      welcomeRumor,
    });
    return { adminGroup, inviteeGroup };
  }

  it("delivers live messages to a connected group", async () => {
    const { adminGroup, inviteeGroup } = await adminAndInvitee();
    const inviteePubkey = await inviteeAccount.signer.getPublicKey();

    // Awaiting connect() guarantees the live subscription is installed.
    await adminClient.groups.connect(adminGroup.id);
    const received = nextMessage(adminGroup);

    await inviteeClient.groups.send(
      inviteeGroup.id,
      createApplicationMessageIntent(chatRumor(inviteePubkey, "live!")),
    );

    expect((await received).content).toBe("live!");
    adminClient.groups.disconnect(adminGroup.id);
  });

  it("backfills already-published messages on connect", async () => {
    const { adminGroup, inviteeGroup } = await adminAndInvitee();
    const inviteePubkey = await inviteeAccount.signer.getPublicKey();

    // Publish BEFORE the admin connects — must be picked up by the backfill.
    await inviteeClient.groups.send(
      inviteeGroup.id,
      createApplicationMessageIntent(chatRumor(inviteePubkey, "backfilled")),
    );

    const received = nextMessage(adminGroup);
    await adminClient.groups.connect(adminGroup.id);

    expect((await received).content).toBe("backfilled");
    adminClient.groups.disconnect(adminGroup.id);
  });

  it("stops delivering after the connection is torn down", async () => {
    const { adminGroup, inviteeGroup } = await adminAndInvitee();
    const inviteePubkey = await inviteeAccount.signer.getPublicKey();

    await adminClient.groups.connect(adminGroup.id);
    adminClient.groups.disconnect(adminGroup.id);

    let delivered = false;
    adminGroup.once("applicationMessage", () => {
      delivered = true;
    });

    await inviteeClient.groups.send(
      inviteeGroup.id,
      createApplicationMessageIntent(
        chatRumor(inviteePubkey, "after-teardown"),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(delivered).toBe(false);
  });

  it("connectAll delivers to already-loaded groups and disconnectAll stops it", async () => {
    const { adminGroup, inviteeGroup } = await adminAndInvitee();
    const inviteePubkey = await inviteeAccount.signer.getPublicKey();

    adminClient.groups.connectAll();
    // connect() on a live group resolves once its subscription is open.
    await adminClient.groups.connect(adminGroup.id);

    const received = nextMessage(adminGroup);
    await inviteeClient.groups.send(
      inviteeGroup.id,
      createApplicationMessageIntent(
        chatRumor(inviteePubkey, "via-connectAll"),
      ),
    );
    expect((await received).content).toBe("via-connectAll");

    adminClient.groups.disconnectAll();
    expect(adminClient.groups.live).toEqual([]);
  });
});
