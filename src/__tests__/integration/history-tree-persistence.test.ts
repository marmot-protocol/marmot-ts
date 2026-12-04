import { bytesToHex } from "@noble/hashes/utils.js";
import {
  type ClientConfig,
  createCommit,
  encode,
  mlsMessageEncoder,
  defaultCryptoProvider,
  defaultKeyRetentionConfig,
  defaultProposalTypes,
  getCiphersuiteImpl,
  joinGroup,
  unsafeTestingAuthenticationService,
} from "ts-mls";
import { describe, expect, it } from "vitest";

import { MarmotGroup } from "../../client/group/marmot-group.js";
import { GroupRegistry } from "../../client/storage/group-registry.js";
import { GroupSession } from "../../client/session/group-session.js";
import type { NostrNetworkInterface } from "../../client/nostr-interface.js";
import {
  deserializeClientState,
  serializeClientState,
} from "../../core/client-state.js";
import { DEFAULT_CONVERGENCE_POLICY } from "../../core/convergence.js";
import { GroupHistoryTree } from "../../engine/history-tree.js";
import { createCredential } from "../../core/credential.js";
import { createGroupEvent } from "../../core/group-message.js";
import { createSimpleGroup } from "../../core/group.js";
import { generateKeyPackage } from "../../core/key-package.js";
import {
  memoryDatabase,
  memoryGroupDatabase,
  openGroup,
} from "../helpers/database.js";
import { groupTreeStore } from "../../client/storage/database/group-batch.js";
import type {
  MarmotDatabase,
  MarmotGroupDatabase,
} from "../../client/storage/database/types.js";
import { testAccount } from "../helpers/test-accounts.js";

const NETWORK: NostrNetworkInterface = {
  request: async () => {
    throw new Error("not used");
  },
  subscription: () => {
    throw new Error("not used");
  },
  publish: async () => {
    throw new Error("not used");
  },
  getUserInboxRelays: async () => {
    throw new Error("not used");
  },
};

const MEMBER_ACCOUNT = testAccount(11);
const MEMBER = MEMBER_ACCOUNT.pubkey;
const SIGNER = MEMBER_ACCOUNT.signer;

async function drain(gen: AsyncIterable<unknown>): Promise<void> {
  for await (const _ of gen) void _;
}

/** What one group transaction wrote. */
type TxRecord = {
  /** Group-record fields the transaction updated. */
  group: Set<string>;
  nodePuts: Set<string>;
  nodeDeletes: Set<string>;
  statePuts: Set<string>;
};

/**
 * The retention commit: it moves (or rewrites) the root together with the
 * retained snapshots and the deletion of pruned nodes, in one transaction.
 */
const isRetentionCommit = (record: TxRecord) =>
  record.group.has("historyRoot") && !record.group.has("state");

/**
 * Intercepts a group database's transactions. `inside` runs inside the
 * transaction after its writes (throwing rolls them back: "not forwarded");
 * `after` runs once it committed (throwing reports failure after the adapter
 * applied it: "forwarded"). Returns a restore function.
 */
function interceptTransactions(
  db: MarmotGroupDatabase,
  hooks: {
    inside?: (record: TxRecord) => Promise<void> | void;
    after?: (record: TxRecord) => Promise<void> | void;
  },
): () => void {
  const original = db.transaction;
  const transaction: MarmotGroupDatabase["transaction"] = original.bind(db);
  db.transaction = async (fn) => {
    const record: TxRecord = {
      group: new Set(),
      nodePuts: new Set(),
      nodeDeletes: new Set(),
      statePuts: new Set(),
    };
    const result = await transaction(async (tx) => {
      const value = await fn({
        ...tx,
        updateGroup: (update) => {
          for (const key of Object.keys(update)) record.group.add(key);
          return tx.updateGroup(update);
        },
        historyNodes: {
          ...tx.historyNodes,
          put: (row) => {
            record.nodePuts.add(row.tag);
            return tx.historyNodes.put(row);
          },
          delete: (tag) => {
            record.nodeDeletes.add(tag);
            return tx.historyNodes.delete(tag);
          },
        },
        historyStates: {
          ...tx.historyStates,
          put: (row) => {
            record.statePuts.add(row.tag);
            return tx.historyStates.put(row);
          },
        },
      });
      await hooks.inside?.(record);
      return value;
    });
    await hooks.after?.(record);
    return result;
  };
  return () => {
    db.transaction = original;
  };
}

/** A fault that either rolls the write back or reports failure after it. */
function faultOnce(
  db: MarmotGroupDatabase,
  matches: (record: TxRecord) => boolean,
  forward: boolean,
  message: string,
): () => void {
  let armed = true;
  const hit = (record: TxRecord) => {
    if (armed && matches(record)) {
      armed = false;
      throw new Error(message);
    }
  };
  return interceptTransactions(db, forward ? { after: hit } : { inside: hit });
}

async function setState(db: MarmotGroupDatabase, bytes: Uint8Array) {
  await db.transaction((tx) => tx.updateGroup({ state: bytes }));
}

/** Persisted node tags, sorted. */
async function storedTags(db: MarmotGroupDatabase): Promise<string[]> {
  return (await db.historyNodes.all()).map((row) => row.tag).sort();
}

/** Registers a group row so the registry can load it from a client database. */
async function registerGroup(database: MarmotDatabase, gid: string) {
  await database.account.transaction((tx) =>
    tx.groups.put({ id: gid, status: "active" }),
  );
}

describe("history tree persistence across restart", () => {
  it.each([false, true])(
    "retries dirty snapshot and own-commit stamp after commit-byte failure forwarding=%s",
    async (forward) => {
      const f = await linearFixture();
      const context = {
        cipherSuite: f.impl,
        authService: unsafeTestingAuthenticationService,
      };
      const result = await createCommit({
        context,
        state: deserializeClientState(serializeClientState(f.state)),
        extraProposals: [],
        wireAsPublicMessage: true,
      });
      const stamp = {
        committer: f.account.pubkey,
        priority: "privileged" as const,
        consumedProposalRefs: [Uint8Array.of(9)],
      };
      const tip = f.tree.recordCommit(
        f.tags.at(-1)!,
        result.commit,
        result.newState,
        undefined,
        stamp,
      );
      // The flush commits as one atomic transaction; fail the one carrying the
      // tip's node record (optionally after the adapter applied it).
      const restore = faultOnce(
        f.db,
        (record) => record.nodePuts.has(tip),
        forward,
        "commit interrupted",
      );
      await expect(f.tree.flush()).rejects.toThrow("commit interrupted");
      expect(f.tree.isDirty).toBe(true);
      restore();
      await f.tree.flush();
      expect(f.tree.isDirty).toBe(false);
      for (let restart = 0; restart < 2; restart++) {
        const loaded = (await GroupHistoryTree.load(f.store, f.gid))!;
        expect(await loaded.ownCommitStampOf(tip)).toEqual(stamp);
        expect(await loaded.snapshotOf(tip)).toEqual(
          serializeClientState(result.newState),
        );
        expect(await loaded.commitBytesOf(tip)).toEqual(
          encode(mlsMessageEncoder, result.commit),
        );
      }
    },
  );

  // Retention rewrites retained snapshots, deletes pruned nodes and moves the
  // root in one commit; pause that commit.
  it("fences ingest, send, confirmation and settlement while the retention commit is paused", async () => {
    const f = await linearFixture();
    const options = {
      ciphersuite: f.impl,
      database: f.db,
      convergencePolicy: {
        ...DEFAULT_CONVERGENCE_POLICY,
        maxRewindCommits: 2,
        appPayloadPastEpochLimit: 0,
      },
    };
    const session = new GroupSession({
      ...options,
      state: f.state,
      historyTree: f.tree,
    });
    const producer = new GroupSession({
      ...options,
      database: memoryGroupDatabase(),
      state: deserializeClientState(serializeClientState(f.state)),
    });
    const staged = (await producer.send({ kind: "selfUpdate" })).publish[0];
    if (staged.kind !== "selfUpdate")
      throw new Error("expected genuine staged commit");
    const stale = await createGroupEvent({
      message: (await f.tree.commitMessageOf(f.tags[1]))!,
      state: (await f.tree.stateAt(f.tags[0]))!,
      ciphersuite: f.impl,
    });
    let entered!: () => void, release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let armed = true;
    const restore = interceptTransactions(f.db, {
      inside: async (record) => {
        if (armed && isRetentionCommit(record) && record.nodeDeletes.size) {
          armed = false;
          entered();
          await blocked;
        }
      },
    });
    const saving = session.save(true);
    try {
      await waiting;
      expect(() => session.confirmPublished(staged.pending)).toThrow(
        "retention",
      );
      let sent = false,
        ingested = false,
        settled = false;
      const sending = session
        .send({ kind: "applicationMessage", payload: Uint8Array.of(1) })
        .then((result) => {
          sent = true;
          return result;
        });
      const ingesting = drain(session.ingest([stale])).then(() => {
        ingested = true;
      });
      const settling = session.driveConvergence().then(() => {
        settled = true;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect([sent, ingested, settled]).toEqual([false, false, false]);
      release();
      await saving;
      await Promise.all([sending, ingesting, settling]);
      expect([sent, ingested, settled]).toEqual([true, true, true]);
      const winner = bytesToHex(session.state.confirmationTag);
      await session.save(true);
      for (let restart = 0; restart < 2; restart++) {
        const loaded = (await GroupHistoryTree.load(f.store, f.gid))!;
        expect(loaded.hasNode(winner)).toBe(true);
        expect(
          bytesToHex((await loaded.stateAt(winner))!.confirmationTag),
        ).toBe(winner);
        expect(loaded.hasNode(f.tags[0])).toBe(false);
        expect(await loaded.commitMessageOf(f.tags.at(-1)!)).toBeDefined();
      }
    } finally {
      release();
      restore();
      session.dispose();
      producer.dispose();
    }
  });

  async function linearFixture() {
    const impl = await getCiphersuiteImpl(
      "MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519",
      defaultCryptoProvider,
    );
    const account = testAccount(6);
    const kp = await generateKeyPackage({
      credential: createCredential(account.pubkey),
      signer: account.signer,
      ciphersuiteImpl: impl,
    });
    const { clientState: initial } = await createSimpleGroup(
      kp,
      impl,
      "Retention",
      { adminPubkeys: [account.pubkey], relays: ["wss://mock.test"] },
    );
    const context = {
      cipherSuite: impl,
      authService: unsafeTestingAuthenticationService,
      clientConfig: {
        keyRetentionConfig: {
          ...defaultKeyRetentionConfig,
          retainKeysForEpochs: 32,
        },
      } as ClientConfig,
    };
    const tree = new GroupHistoryTree(initial, { snapshotCacheSize: 1 });
    const tags = [tree.rootTag!];
    let state = initial;
    for (let i = 0; i < 8; i++) {
      const committed = await createCommit({
        context,
        state: deserializeClientState(serializeClientState(state)),
        extraProposals: [],
        wireAsPublicMessage: true,
      });
      state = committed.newState;
      tags.push(tree.recordCommit(tags.at(-1)!, committed.commit, state));
    }
    const gid = bytesToHex(initial.groupContext.groupId);
    const database = memoryDatabase();
    await registerGroup(database, gid);
    const db = await openGroup(database, gid);
    const store = groupTreeStore(db);
    tree.bindStore(store);
    await tree.flush();
    return { tree, tags, store, db, database, state, impl, account, gid };
  }

  it("publishes the inclusive default boundary and copied receiver projection in one retention commit", async () => {
    const { tree, tags, store, db, state, gid } = await linearFixture();
    const live = serializeClientState(state);
    const plan = await tree.prepareRetention({
      canonicalTipTag: tags.at(-1)!,
      ...DEFAULT_CONVERGENCE_POLICY,
    });
    expect(plan.retainedTags).toEqual(tags.slice(3));
    expect(plan.excludedTags).toEqual(tags.slice(0, 3));
    await tree.publishRetention(plan);
    // One commit moved the root, deleted every excluded node and state row,
    // and rewrote the retained snapshots.
    expect(await store.root()).toBe(tags[3]);
    expect(await storedTags(db)).toEqual(tags.slice(3).sort());
    for (const tag of tags.slice(0, 3))
      expect(await store.state(tag)).toBeUndefined();
    // The retained root keeps its pruned parent's tag.
    expect((await db.historyNodes.get(tags[3]))!.parentTag).toBe(tags[2]);
    expect(serializeClientState(state)).toEqual(live);
    const loaded = (await GroupHistoryTree.load(store, gid, {
      snapshotCacheSize: 1,
    }))!;
    expect(loaded.tags()).toEqual(tags.slice(3));
    expect(loaded.path(tags.at(-1)!)).toEqual(tags.slice(3));
    expect(await loaded.commitMessageOf(tags[3])).toBeDefined();
    const tip = (await loaded.stateAt(tags.at(-1)!))!;
    expect([...tip.historicalReceiverData.keys()]).toEqual([
      3n,
      4n,
      5n,
      6n,
      7n,
    ]);
    expect((await loaded.stateAt(tags[3]))!.historicalReceiverData.size).toBe(
      0,
    );
    const materialized = (await GroupHistoryTree.load(store, gid, {
      snapshotCacheSize: 0,
    }))!;
    expect([
      ...(await materialized.stateAt(
        tags.at(-1)!,
      ))!.historicalReceiverData.keys(),
    ]).toEqual([3n, 4n, 5n, 6n, 7n]);
  });

  it.each([false, true])(
    "reloads recoverable authority when the retention commit rejects after forwarding=%s",
    async (forward) => {
      const { tree, tags, store, db, gid } = await linearFixture();
      const plan = await tree.prepareRetention({
        canonicalTipTag: tags.at(-1)!,
        ...DEFAULT_CONVERGENCE_POLICY,
      });
      const restore = faultOnce(
        db,
        isRetentionCommit,
        forward,
        "retention fault",
      );
      await expect(tree.publishRetention(plan)).rejects.toThrow(
        "retention fault",
      );
      restore();
      // The commit is atomic: either the whole previous tree or the whole
      // retained tree is stored, never a partial deletion.
      expect(await store.root()).toBe(forward ? tags[3] : tags[0]);
      expect(await storedTags(db)).toEqual(
        (forward ? tags.slice(3) : tags).slice().sort(),
      );
      for (const tag of tags.slice(0, 3))
        expect(await store.state(tag)).toEqual(
          forward ? undefined : expect.anything(),
        );
      // A forwarded commit is adopted in memory, so the live tree agrees.
      expect(tree.tags()).toEqual(forward ? tags.slice(3) : tags);
      const loaded = (await GroupHistoryTree.load(store, gid))!;
      expect(loaded.tags()).toEqual(forward ? tags.slice(3) : tags);
      for (const tag of loaded.tags())
        expect(await loaded.stateAt(tag)).toBeDefined();
      if (!forward)
        await loaded.publishRetention(
          await loaded.prepareRetention({
            canonicalTipTag: tags.at(-1)!,
            ...DEFAULT_CONVERGENCE_POLICY,
          }),
        );
      expect((await GroupHistoryTree.load(store, gid))!.tags()).toEqual(
        tags.slice(3),
      );
    },
  );

  it.each([false, true])(
    "keeps previous projected authority recoverable on a repeated retention commit forwarding=%s",
    async (forward) => {
      const { tree, tags, store, db, gid } = await linearFixture();
      const canonicalTipTag = tags.at(-1)!;
      await tree.publishRetention(
        await tree.prepareRetention({
          canonicalTipTag,
          maxRewindCommits: 5,
          appPayloadPastEpochLimit: 2,
        }),
      );
      const next = await tree.prepareRetention({
        canonicalTipTag,
        maxRewindCommits: 5,
        appPayloadPastEpochLimit: 0,
      });
      const restore = faultOnce(
        db,
        (record) => isRetentionCommit(record) && record.statePuts.size > 0,
        forward,
        "repeat checkpoint fault",
      );
      await expect(tree.publishRetention(next)).rejects.toThrow(
        "repeat checkpoint fault",
      );
      restore();
      const loaded = (await GroupHistoryTree.load(store, gid))!;
      expect([
        ...(await loaded.stateAt(
          canonicalTipTag,
        ))!.historicalReceiverData.keys(),
      ]).toEqual(forward ? [] : [6n, 7n]);
    },
  );

  it("fails closed on missing required root and interior node rows", async () => {
    const { tree, tags, store, db, gid } = await linearFixture();
    await tree.publishRetention(
      await tree.prepareRetention({
        canonicalTipTag: tags.at(-1)!,
        ...DEFAULT_CONVERGENCE_POLICY,
      }),
    );
    // The stored root names a node row that is missing.
    const root = (await db.historyNodes.get(tags[3]))!;
    await db.transaction((tx) => tx.historyNodes.delete(tags[3]));
    await expect(GroupHistoryTree.load(store, gid)).rejects.toThrow(
      "logical root absent",
    );
    await db.transaction((tx) => tx.historyNodes.put(root));
    // A retained interior node is missing, breaking its child's closure.
    const interior = (await db.historyNodes.get(tags[5]))!;
    await db.transaction((tx) => tx.historyNodes.delete(tags[5]));
    await expect(GroupHistoryTree.load(store, gid)).rejects.toThrow(
      "retained parent closure broken",
    );
    await db.transaction((tx) => tx.historyNodes.put(interior));
    expect((await GroupHistoryTree.load(store, gid))!.tags()).toEqual(
      tags.slice(3),
    );
  });

  it("registry rejects damaged committed history without reseeding the durable winner", async () => {
    const { tree, tags, db, database, state, gid } = await linearFixture();
    await tree.publishRetention(
      await tree.prepareRetention({
        canonicalTipTag: tags.at(-1)!,
        ...DEFAULT_CONVERGENCE_POLICY,
      }),
    );
    const canonical = serializeClientState(state);
    await setState(db, canonical);
    await db.transaction((tx) => tx.historyNodes.delete(tags[3]));
    const registry = new GroupRegistry({
      database,
      signer: SIGNER,
      network: NETWORK,
    });
    let rejected = false;
    try {
      const loaded = await registry.load(gid);
      loaded.dispose();
    } catch (error) {
      rejected = String(error).includes("logical root absent");
    }
    expect(rejected).toBe(true);
    expect((await db.group()).state).toEqual(canonical);
    expect(registry.loaded).toHaveLength(0);
  });

  // Each save commits tree nodes, delivered evidence and canonical state in
  // one atomic transaction ("save"); retention then rewrites retained
  // snapshots, deletes pruned nodes and moves the root in one transaction
  // ("retention").
  for (const boundary of ["save", "retention"])
    for (const forward of [false, true])
      it(`registry loads a consistent tree through two restarts after an interruption at ${boundary} forwarding=${forward}`, async () => {
        const { tree, tags, db, database, state, gid, impl, account } =
          await linearFixture();
        const canonical = serializeClientState(state);
        await setState(db, canonical);
        tree.updateSnapshot(tags.at(-1)!, state);
        const session = new GroupSession({
          state,
          historyTree: tree,
          database: db,
          ciphersuite: impl,
        });
        const kindOf = (record: TxRecord) =>
          record.group.has("state")
            ? "save"
            : isRetentionCommit(record) && record.nodeDeletes.size
              ? "retention"
              : "other";
        let armed = true;
        const restore = faultOnce(
          db,
          (record) => {
            const hit = armed && kindOf(record) === boundary;
            if (hit) armed = false;
            return hit;
          },
          forward,
          "interruption",
        );
        await expect(session.save(true)).rejects.toThrow("interruption");
        expect(armed).toBe(false);
        session.dispose();
        restore();
        for (let restart = 0; restart < 2; restart++) {
          const registry = new GroupRegistry({
            database,
            signer: account.signer,
            network: NETWORK,
          });
          const group = await registry.get(gid);
          expect(bytesToHex(group.state.confirmationTag)).toBe(tags.at(-1));
          expect(group.session.historyTree.hasNode(tags.at(-1)!)).toBe(true);
          for (const tag of group.session.historyTree.tags())
            expect(await group.session.historyTree.stateAt(tag)).toBeDefined();
          // Retention commits atomically: whether it landed decides
          // membership, and the stored rows match the loaded tree exactly.
          const pruned = !group.session.historyTree.hasNode(tags[0]);
          expect(pruned).toBe(boundary === "retention" && forward);
          expect(group.session.historyTree.tags()).toEqual(
            pruned ? tags.slice(3) : tags,
          );
          expect(await storedTags(db)).toEqual(
            group.session.historyTree.tags().slice().sort(),
          );
          expect((await db.group()).historyRoot).toBe(
            group.session.historyTree.rootTag,
          );
          registry.untrack(gid);
        }
      });

  it.each([
    "root",
    "node",
    "corrupt node",
    "boundary",
    "snapshot",
    "canonical tip",
  ])(
    "registry fails closed on required %s corruption across two restarts",
    async (kind) => {
      const { tree, tags, db, database, state } = await linearFixture();
      const gid = bytesToHex(state.groupContext.groupId);
      const excludedCanonical = serializeClientState(
        (await tree.stateAt(tags[0]))!,
      );
      await tree.publishRetention(
        await tree.prepareRetention({
          canonicalTipTag: tags.at(-1)!,
          ...DEFAULT_CONVERGENCE_POLICY,
        }),
      );
      let canonical = serializeClientState(state);
      if (kind === "canonical tip") canonical = excludedCanonical;
      await setState(db, canonical);
      const row = (await db.historyNodes.get(tags[4]))!;
      if (kind === "root")
        // The root names a node that is not stored.
        await db.transaction((tx) =>
          tx.updateGroup({ historyRoot: "ab".repeat(32) }),
        );
      else if (kind === "node")
        await db.transaction((tx) => tx.historyNodes.delete(tags[3]));
      else if (kind === "corrupt node")
        await db.transaction((tx) =>
          tx.historyNodes.put({ ...row, epoch: -1 }),
        );
      else if (kind === "boundary")
        // The pruned root's parent reappears as a retained node.
        await db.transaction((tx) =>
          tx.historyNodes.put({ ...row, tag: tags[2] }),
        );
      else if (kind === "snapshot") {
        // A retained state row holds another node's snapshot.
        const other = (await db.historyStates.get(tags[5]))!;
        const target = (await db.historyStates.get(tags[4]))!;
        await db.transaction((tx) =>
          tx.historyStates.put({ ...target, snapshot: other.snapshot }),
        );
      }
      for (let restart = 0; restart < 2; restart++) {
        const registry = new GroupRegistry({
          database,
          signer: SIGNER,
          network: NETWORK,
        });
        await expect(registry.get(gid)).rejects.toThrow("GroupHistoryTree:");
        expect(registry.loaded).toHaveLength(0);
        expect((await db.group()).state).toEqual(canonical);
      }
    },
  );

  it("loads genuinely absent and pre-retention history, and treats below-anchor absence as stale", async () => {
    const { tree, tags, db, database, state, gid } = await linearFixture();
    await setState(db, serializeClientState(state));
    const options = {
      database,
      signer: SIGNER,
      network: NETWORK,
    };
    const legacy = await new GroupRegistry(options).load(gid);
    expect(legacy.session.historyTree.tags()).toEqual(tags);
    legacy.dispose();
    await tree.publishRetention(
      await tree.prepareRetention({
        canonicalTipTag: tags.at(-1)!,
        ...DEFAULT_CONVERGENCE_POLICY,
      }),
    );
    const bounded = await new GroupRegistry(options).load(gid);
    expect(await bounded.session.historyTree.stateAt(tags[0])).toBeUndefined();
    expect(bounded.session.historyTree.path(tags[0])).toBeUndefined();
    expect(bounded.session.historyTree.tags()).toEqual(tags.slice(3));
    bounded.dispose();
    const empty = memoryDatabase();
    await registerGroup(empty, gid);
    await setState(await openGroup(empty, gid), serializeClientState(state));
    const fresh = await new GroupRegistry({
      ...options,
      database: empty,
    }).load(gid);
    expect(fresh.session.historyTree.tags()).toEqual([tags.at(-1)]);
    fresh.dispose();
  });

  it("keeps a retained competing branch usable after retention and two restarts", async () => {
    const { tree, tags, db, database, state, gid, impl } =
      await linearFixture();
    const parent = (await tree.stateAt(tags[7]))!;
    const sibling = await createCommit({
      context: {
        cipherSuite: impl,
        authService: unsafeTestingAuthenticationService,
      },
      state: parent,
      extraProposals: [],
      wireAsPublicMessage: true,
    });
    const siblingTag = tree.recordCommit(
      tags[7],
      sibling.commit,
      sibling.newState,
    );
    await tree.publishRetention(
      await tree.prepareRetention({
        canonicalTipTag: tags.at(-1)!,
        ...DEFAULT_CONVERGENCE_POLICY,
      }),
    );
    await setState(db, serializeClientState(state));
    for (let restart = 0; restart < 2; restart++) {
      const registry = new GroupRegistry({
        database,
        signer: SIGNER,
        network: NETWORK,
      });
      const loaded = await registry.load(gid);
      expect(loaded.session.historyTree.childrenOf(tags[7])).toContain(
        siblingTag,
      );
      expect(
        await loaded.session.historyTree.commitMessageOf(siblingTag),
      ).toBeDefined();
      const retained = (await loaded.session.historyTree.stateAt(siblingTag))!;
      expect(
        (
          await createCommit({
            context: {
              cipherSuite: impl,
              authService: unsafeTestingAuthenticationService,
            },
            state: retained,
            extraProposals: [],
            wireAsPublicMessage: true,
          })
        ).newState.groupContext.epoch,
      ).toBe(9n);
      expect(loaded.session.historyTree.hasNode(tags[0])).toBe(false);
      loaded.dispose();
    }
  });
  it("retains both fork branches in the tree and reloads them after a restart", async () => {
    const impl = await getCiphersuiteImpl(
      "MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519",
      defaultCryptoProvider,
    );
    const ctx = {
      cipherSuite: impl,
      authService: unsafeTestingAuthenticationService,
    };

    const adminAccount = testAccount(6);
    const adminKp = await generateKeyPackage({
      credential: createCredential(adminAccount.pubkey),
      signer: adminAccount.signer,
      ciphersuiteImpl: impl,
    });
    const { clientState: created } = await createSimpleGroup(
      adminKp,
      impl,
      "Test Group",
      {
        adminPubkeys: [adminAccount.pubkey],
        relays: ["wss://mock-relay.test"],
      },
    );
    const memberKp = await generateKeyPackage({
      credential: createCredential(MEMBER),
      signer: MEMBER_ACCOUNT.signer,
      ciphersuiteImpl: impl,
    });
    const { newState: adminE1, welcome } = await createCommit({
      context: ctx,
      state: created,
      wireAsPublicMessage: false,
      extraProposals: [
        {
          proposalType: defaultProposalTypes.add,
          add: { keyPackage: memberKp.publicPackage },
        },
      ],
      ratchetTreeExtension: true,
    });
    if (!welcome) throw new Error("expected the Add commit Welcome");
    const memberE1 = await joinGroup({
      context: ctx,
      welcome: welcome.welcome,
      keyPackage: memberKp.publicPackage,
      privateKeys: memberKp.privatePackage,
      ratchetTree: undefined,
    });
    const groupId = bytesToHex(memberE1.groupContext.groupId);

    const commitA = await createCommit({
      context: ctx,
      state: adminE1,
      extraProposals: [],
    });
    const commitB = await createCommit({
      context: ctx,
      state: adminE1,
      extraProposals: [],
    });
    const eventA = await createGroupEvent({
      message: commitA.commit,
      state: adminE1,
      ciphersuite: impl,
    });
    const eventB = await createGroupEvent({
      message: commitB.commit,
      state: adminE1,
      ciphersuite: impl,
    });

    const storage = memoryDatabase();
    await registerGroup(storage, groupId);
    const database = await openGroup(storage, groupId);
    const rootTag = bytesToHex(memberE1.confirmationTag);

    // Session 1: ingest both competing commits → the tree retains the fork.
    const first = new MarmotGroup(memberE1, {
      database,
      signer: SIGNER,
      ciphersuite: impl,
      network: NETWORK,
    });
    await drain(first.ingest([eventA]));
    await drain(first.ingest([eventB]));
    expect(first.session.historyTree.childrenOf(rootTag)).toHaveLength(2);
    await first.session.save();
    first.dispose();

    // The tree's node records were written to the group database.
    expect(await database.historyNodes.get(rootTag)).toBeDefined();

    // Restart through the real load path.
    const registry = new GroupRegistry({
      database: storage,
      signer: SIGNER,
      network: NETWORK,
    });
    const reloaded = await registry.load(groupId);

    const tree = reloaded.session.historyTree;
    expect(tree.rootTag).toBe(rootTag);
    expect(tree.size).toBe(3);
    expect(tree.childrenOf(rootTag)).toHaveLength(2);

    // Heavy snapshots lazily reload from the store for both retained branches.
    for (const child of tree.childrenOf(rootTag)) {
      const state = await tree.stateAt(child);
      expect(state).toBeDefined();
      expect(bytesToHex(state!.confirmationTag)).toBe(child);
    }
  });
});
