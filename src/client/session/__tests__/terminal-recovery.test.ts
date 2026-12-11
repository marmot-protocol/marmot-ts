import { defaultCryptoProvider, getCiphersuiteImpl } from "ts-mls";
import { describe, expect, it, vi } from "vitest";
import { createCredential } from "../../../core/credential.js";
import { createSimpleGroup } from "../../../core/group.js";
import { generateKeyPackage } from "../../../core/key-package.js";
import { testAccount } from "../../../__tests__/helpers/test-accounts.js";
import { MockNetwork } from "../../../__tests__/helpers/mock-network.js";
import { memoryDatabase } from "../../../__tests__/helpers/database.js";
import { groupTreeStore } from "../../storage/database/group-batch.js";
import { instrumentedDatabase, type WriteOp } from "./instrumented-database.js";
import { GroupRegistry } from "../../storage/group-registry.js";
import { GroupTerminalError, MarmotGroup } from "../../group/marmot-group.js";
import {
  ConvergenceEffectLedger,
  TerminalWrapperLedger,
} from "../../storage/wrapper-ledger.js";
import { GroupSession } from "../group-session.js";
import { GroupHistoryTree } from "../../../engine/history-tree.js";
import { getEventHash } from "applesauce-core/helpers/event";
import { serializeApplicationRumor } from "../../../core/group-message.js";
import { MarmotRumorStore } from "../../storage/rumor-store.js";

const ADMIN_PUBKEY = testAccount(6).pubkey;

async function fixture() {
  const account = testAccount(6);
  const ciphersuite = await getCiphersuiteImpl(
    "MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519",
    defaultCryptoProvider,
  );
  const kp = await generateKeyPackage({
    credential: createCredential(account.pubkey),
    ciphersuiteImpl: ciphersuite,
    signer: account.signer,
  });
  const { clientState } = await createSimpleGroup(
    kp,
    ciphersuite,
    "terminal recovery",
    { adminPubkeys: [account.pubkey], relays: ["wss://relay.test"] },
  );
  const database = memoryDatabase();
  const network = new MockNetwork(["wss://relay.test"]);
  const registryOptions = { database, network, signer: account.signer };
  const { database: groupDatabase } = await new GroupRegistry(
    registryOptions,
  ).prepare(clientState);
  // Every session and group in a test shares one observable group database.
  const store = instrumentedDatabase(groupDatabase);
  const options = {
    database: store.db,
    network,
    signer: account.signer,
    ciphersuite,
  };
  const group = new MarmotGroup(clientState, options);
  await group.save(true);
  const evidence = {
    actorPubkey: account.pubkey,
    commitDigest: new Uint8Array(32).fill(4),
    parentTag: "parent",
    sourceEpoch: 0,
    terminalOutcome: "disbanded" as const,
  };
  return { group, options, registryOptions, store, evidence };
}

describe("terminal persistence interruption", () => {
  // The tombstone and registry shell commit in one group-record update;
  // cleanup (dropping live state) is a separate, repeatable batch.
  for (const boundary of ["projection", "cleanup"] as const)
    for (const forwarding of ["before", "after"] as const)
      it(`fences live use and restores durable authority ${forwarding} ${boundary}`, async () => {
        const { group, options, registryOptions, store, evidence } =
          await fixture();
        let armed = true;
        const writes: string[] = [];
        const isBoundary = (op: WriteOp) =>
          boundary === "projection"
            ? op.key === "group:disbandTombstone"
            : op.type === "delete" && op.key === "group:state";
        const crashing = new MarmotGroup(group.state, options);
        store.onWrite((op) => {
          // The live fence precedes even the first adapter call.
          expect(crashing.status).toBe("disbanded");
          writes.push(op.key);
          if (armed && forwarding === "before" && isBoundary(op)) {
            armed = false;
            throw new Error("crash");
          }
        });
        store.onCommit((ops) => {
          if (armed && forwarding === "after" && ops.some(isBoundary)) {
            armed = false;
            throw new Error("crash");
          }
        });
        await expect(
          crashing.session.persistSelectedDisband(evidence),
        ).rejects.toThrow("crash");
        expect(crashing.status).toBe("disbanded");
        await expect(crashing.selfUpdate()).rejects.toBeInstanceOf(
          GroupTerminalError,
        );
        expect(writes[0]).toBe("group:disbandTombstone");
        store.onWrite(undefined);
        store.onCommit(undefined);
        crashing.dispose();
        group.dispose();
        const expected =
          boundary === "projection" && forwarding === "before"
            ? "active"
            : "disbanded";
        for (let restart = 0; restart < 2; restart++) {
          const registry = new GroupRegistry(registryOptions);
          const restored = await registry.get(group.id);
          expect(restored.status).toBe(expected);
          if (expected === "disbanded")
            await expect(restored.selfUpdate()).rejects.toBeInstanceOf(
              GroupTerminalError,
            );
          registry.untrack(group.id);
        }
      });
});

describe("terminal work ownership", () => {
  it("keeps delivered messages after terminal selection and writes no late send", async () => {
    const { group, options, evidence } = await fixture();
    const store = new MarmotRumorStore(options.database);
    const inserted = vi.fn();
    const removed = vi.fn();
    store.insert$.subscribe(inserted);
    store.remove$.subscribe(removed);
    const session = new GroupSession({
      state: group.state,
      ciphersuite: options.ciphersuite,
      database: options.database,
    });
    const rumor = {
      id: "",
      pubkey: evidence.actorPubkey,
      created_at: 1000,
      kind: 9,
      tags: [],
      content: "admitted plaintext",
    };
    rumor.id = getEventHash(rumor);
    await session.send({
      kind: "applicationMessage",
      payload: serializeApplicationRumor(rumor),
    });
    expect((await options.database.messages.get(rumor.id))?.id).toBe(rumor.id);
    const terminal = session.persistSelectedDisband(evidence);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    // Terminal selection fences synchronously, before its cleanup runs.
    expect(session.terminalTombstone).toBeDefined();
    const lateRumor = { ...rumor, content: "late plaintext" };
    lateRumor.id = getEventHash(lateRumor);
    const late = expect(
      session.send({
        kind: "applicationMessage",
        payload: serializeApplicationRumor(lateRumor),
      }),
    ).rejects.toThrow("Group disbanded");
    await terminal;
    await late;
    // Delivered history stays readable; the late send writes nothing.
    expect(
      (await options.database.messages.query({})).map((row) => row.id),
    ).toEqual([rumor.id]);
    expect(await options.database.deliveries.withEvidence()).toEqual([]);
    expect(inserted).toHaveBeenCalledOnce();
    expect(removed).not.toHaveBeenCalled();
    expect((await store.getEvent(rumor.id))?.id).toBe(rumor.id);
    store.dispose();
    session.dispose();
    group.dispose();
  });

  it.each(["before", "after"] as const)(
    "purges plaintext evidence and the tree, keeping messages, after a terminal cleanup crash %s forwarding",
    async (forwarding) => {
      const { group, options, store, evidence } = await fixture();
      const shared = options.database;
      const source = new GroupSession({
        state: group.state,
        ciphersuite: options.ciphersuite,
        database: shared,
      });
      const rumor = {
        id: "",
        pubkey: evidence.actorPubkey,
        created_at: 1000,
        kind: 9,
        tags: [],
        content: "terminal plaintext",
      };
      rumor.id = getEventHash(rumor);
      await source.send({
        kind: "applicationMessage",
        payload: serializeApplicationRumor(rumor),
      });
      await source.save(true);
      const tip = source.state;
      const [row] = await shared.deliveries.withEvidence();
      expect(row?.rumorId).toBe(rumor.id);
      expect((await shared.messages.get(rumor.id))?.id).toBe(rumor.id);
      source.dispose();
      async function restart() {
        const tree = await GroupHistoryTree.load(
          groupTreeStore(shared),
          group.idStr,
        );
        return new GroupSession({
          state: tip,
          ciphersuite: options.ciphersuite,
          database: shared,
          historyTree: tree,
        });
      }
      let armed = true;
      const hit = (op: WriteOp) =>
        op.type === "delete" && op.key === `delivery:${row!.id}`;
      store.onWrite((op) => {
        if (armed && forwarding === "before" && hit(op)) {
          armed = false;
          throw new Error("cleanup crash");
        }
      });
      store.onCommit((ops) => {
        if (armed && forwarding === "after" && ops.some(hit)) {
          armed = false;
          throw new Error("cleanup crash");
        }
      });
      const first = await restart();
      await expect(first.persistSelectedDisband(evidence)).rejects.toThrow(
        "cleanup crash",
      );
      expect(armed).toBe(false);
      store.onWrite(undefined);
      store.onCommit(undefined);
      expect(first.terminalTombstone).toBeDefined();
      // A crash before forwarding leaves the evidence for the next attempt.
      expect(await shared.deliveries.withEvidence()).toHaveLength(
        forwarding === "before" ? 1 : 0,
      );
      first.dispose();
      for (let i = 0; i < 2; i++) {
        const restored = await restart();
        await restored.hydrateLifecycleEvidence();
        expect(restored.terminalTombstone).toBeDefined();
        for await (const _ of restored.ingest([])) void _;
        restored.dispose();
      }
      expect(await shared.deliveries.withEvidence()).toEqual([]);
      expect(
        (await shared.messages.query({})).map((message) => message.id),
      ).toEqual([rumor.id]);
      expect((await shared.group()).historyRoot).toBeUndefined();
      expect(await shared.history.nodes()).toEqual([]);
      expect((await shared.group()).disbandTombstone).toBeDefined();
      group.dispose();
    },
  );

  it("keeps authority and unacknowledged effects across terminal ingest", async () => {
    const { group, options, registryOptions, store, evidence } =
      await fixture();
    const shared = options.database;
    const session = new GroupSession({
      state: group.state,
      ciphersuite: options.ciphersuite,
      database: shared,
    });
    await session.save(true);
    const ledger = new ConvergenceEffectLedger(shared);
    await ledger.prepareWithdrawal(evidence.commitDigest, 0, []);
    const wrappers = new TerminalWrapperLedger(shared);
    const completed = "cd".repeat(32);
    await wrappers.record(completed, "accepted", 0);
    await session.persistSelectedDisband(evidence);
    const record = await shared.group();
    expect(record.disbandTombstone).toBeDefined();
    expect(record.registryState).toBeDefined();
    expect(record.state).toBeUndefined();
    expect(await shared.wrappers.get(completed)).toBeUndefined();
    const results = [];
    for await (const result of session.ingest([])) results.push(result);
    expect(results).toMatchObject([{ kind: "stateInvalidated", forkEpoch: 0 }]);
    const effect = results[0];
    if (effect.kind !== "stateInvalidated")
      throw new Error("expected pending withdrawal");
    // Callback attempts/activation cannot consume an application's effect ack.
    for (let restart = 0; restart < 2; restart++) {
      const restored = new GroupSession({
        state: group.state,
        ciphersuite: options.ciphersuite,
        database: shared,
      });
      await restored.hydrateLifecycleEvidence();
      const pending = await restored.driveConvergence();
      expect(pending).toMatchObject([
        { kind: "stateInvalidated", forkEpoch: 0 },
      ]);
      restored.dispose();
    }
    let failAck = true;
    store.onWrite((op) => {
      if (failAck && op.key.startsWith("effect:")) {
        failAck = false;
        throw new Error("ack crash");
      }
    });
    const fault = { mockRestore: () => store.onWrite(undefined) };
    await expect(session.acknowledgeConvergenceEffect(effect)).rejects.toThrow(
      "ack crash",
    );
    fault.mockRestore();
    expect(await ledger.pending()).toHaveLength(1);
    await session.acknowledgeConvergenceEffect(effect);
    expect(await ledger.pending()).toEqual([]);
    for (let restart = 0; restart < 2; restart++) {
      const restored = new GroupSession({
        state: group.state,
        ciphersuite: options.ciphersuite,
        database: shared,
      });
      await restored.hydrateLifecycleEvidence();
      expect(await restored.driveConvergence()).toEqual([]);
      expect(await new ConvergenceEffectLedger(shared).pending()).toEqual([]);
      restored.dispose();
    }
    const registry = new GroupRegistry(registryOptions);
    expect((await registry.get(group.id)).status).toBe("disbanded");
    registry.untrack(group.id);
    session.dispose();
    group.dispose();
  });

  it("purges every history node and state but no other group records", async () => {
    const { group, store } = await fixture();
    const shared = store.db;
    const tree = group.session.historyTree;
    expect((await shared.group()).historyRoot).toBeDefined();
    expect(tree.tags().length).toBeGreaterThan(0);
    await shared.transaction(async (tx) => {
      await tx.updateGroup({
        disbandTombstone: {
          selectedEpoch: 1,
          commitDigest: "04".repeat(32),
          actorPubkey: ADMIN_PUBKEY,
          notificationState: "pending",
        },
      });
      await tx.effects.put({
        digest: "05".repeat(32),
        state: "pending",
        direction: "withdrawal",
        notifications: [],
      });
    });
    const treeStore = groupTreeStore(shared);
    await treeStore.commit(await GroupHistoryTree.stagePurge(treeStore));
    const record = await shared.group();
    expect(record.historyRoot).toBeUndefined();
    expect(await shared.history.nodes()).toEqual([]);
    for (const tag of tree.tags()) {
      expect(await shared.history.get(tag)).toBeUndefined();
    }
    expect(record.disbandTombstone).toBeDefined();
    expect(await shared.effects.get("05".repeat(32))).toBeDefined();
    expect(record.state).toBeDefined();
    group.dispose();
  });
});
