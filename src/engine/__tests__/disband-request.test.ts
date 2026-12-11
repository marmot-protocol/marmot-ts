import type { NostrEvent } from "applesauce-core/helpers/event";
import {
  getAppDataDictionary,
  makeAppDataDictionaryExtension,
  defaultCryptoProvider,
  getCiphersuiteImpl,
  type CiphersuiteImpl,
  type ClientState,
} from "ts-mls";
import { describe, expect, it } from "vitest";

import { testAccount } from "../../__tests__/helpers/test-accounts.js";
import { createCredential } from "../../core/credential.js";
import { createSimpleGroup } from "../../core/group.js";
import { encodeAdminPolicyV1 } from "../../core/components/admin-policy.js";
import { GROUP_ADMIN_POLICY_COMPONENT_ID } from "../../core/components/ids.js";
import {
  deserializeClientState,
  serializeClientState,
} from "../../core/client-state.js";
import { generateKeyPackage } from "../../core/key-package.js";
import { memoryGroupDatabase } from "../../__tests__/helpers/database.js";
import type { MarmotGroupDatabase } from "../../client/storage/database/types.js";
import { DisbandingError, MarmotGroupEngine } from "../group-engine.js";
import type { GroupPeeler } from "../types.js";

import {
  validateDisbandRequest,
  type DisbandRecordStore,
  type DisbandRequest,
} from "../disband-request.js";

/** The engine's disband records over a group database, as a session keeps them. */
function disbandStore(database: MarmotGroupDatabase): DisbandRecordStore {
  return {
    load: async () => {
      const record = await database.group();
      const candidates = await database.disbandCandidates.all();
      return {
        request: record.disbandRequest,
        convergence: record.disbandConvergence && {
          ...record.disbandConvergence,
          candidates,
        },
      };
    },
    saveRequest: (request) =>
      database.transaction((tx) =>
        tx.updateGroup({ disbandRequest: request && { ...request } }),
      ),
    saveConvergence: (convergence) =>
      database.transaction(async (tx) => {
        await tx.disbandCandidates.clear();
        if (!convergence) {
          await tx.updateGroup({ disbandConvergence: null });
          return;
        }
        const { candidates, ...pass } = convergence;
        await tx.updateGroup({ disbandConvergence: pass });
        for (const candidate of candidates)
          await tx.disbandCandidates.put({ ...candidate });
      }),
  };
}

describe("durable disband request records", () => {
  it("round-trips a pending request through the group record", async () => {
    const database = memoryGroupDatabase();
    const store = disbandStore(database);
    const request: DisbandRequest = {
      status: "pending",
      requestedAtMs: 42,
      lastPreparedEpoch: 7,
    };
    await store.saveRequest(request);
    expect((await database.group()).disbandRequest).toEqual(request);
    const loaded = (await store.load()).request;
    expect(loaded).toEqual(request);
    expect(validateDisbandRequest(loaded)).toEqual(request);
    await store.saveRequest(null);
    expect((await store.load()).request).toBeUndefined();
  });

  it("round-trips typed terminal authority failures", async () => {
    for (const reason of ["NoLongerMember", "NoLongerAdmin"] as const) {
      const store = disbandStore(memoryGroupDatabase());
      const request: DisbandRequest = {
        status: "failed",
        reason,
        requestedAtMs: 42,
        lastPreparedEpoch: null,
      };
      await store.saveRequest(request);
      const loaded = (await store.load()).request;
      expect(loaded).toEqual(request);
      expect(validateDisbandRequest(loaded)).toEqual(request);
    }
  });

  it("rejects malformed and invalid status records", () => {
    expect(() => validateDisbandRequest(undefined)).toThrow(
      "Invalid disband request record",
    );
    expect(() => validateDisbandRequest({})).toThrow(
      "Invalid disband request record",
    );
    expect(() =>
      validateDisbandRequest({
        status: "cancelled",
        requestedAtMs: 1,
        lastPreparedEpoch: null,
      }),
    ).toThrow("Invalid disband request record");
    expect(() =>
      validateDisbandRequest({
        status: "failed",
        reason: "Bored",
        requestedAtMs: 1,
        lastPreparedEpoch: null,
      }),
    ).toThrow("Invalid disband request record");
    expect(() =>
      validateDisbandRequest({
        status: "failed",
        reason: "NoLongerAdmin",
        requestedAtMs: 1,
        lastPreparedEpoch: 3,
      }),
    ).toThrow("Invalid disband request record");
    expect(() =>
      validateDisbandRequest({
        status: "pending",
        requestedAtMs: 1,
        lastPreparedEpoch: -1,
      }),
    ).toThrow("Invalid disband request record");
  });

  async function engineFixture(storage: DisbandRecordStore) {
    const impl = await getCiphersuiteImpl(
      "MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519",
      defaultCryptoProvider,
    );
    const admin = testAccount(6);
    const kp = await generateKeyPackage({
      credential: createCredential(admin.pubkey),
      signer: admin.signer,
      ciphersuiteImpl: impl,
    });
    const { clientState } = await createSimpleGroup(kp, impl, "Disband", {
      adminPubkeys: [admin.pubkey],
      relays: [],
    });
    const peeler: GroupPeeler<NostrEvent> = {
      async peelGroupMessages(envelopes, state) {
        void state;
        return { read: [], unreadable: envelopes };
      },
      wrapGroupMessage(message, state) {
        void message;
        void state;
        return Promise.resolve({
          id: "candidate",
          pubkey: admin.pubkey,
          created_at: 1,
          kind: 445,
          tags: [],
          content: "",
          sig: "0".repeat(128),
        });
      },
      idOf(envelope) {
        return envelope.id;
      },
    };
    return {
      state: clientState,
      makeEngine: (state = clientState) =>
        new MarmotGroupEngine({
          state,
          ciphersuite: impl as CiphersuiteImpl,
          peeler,
          storage,
        }),
    };
  }

  it("persists before preparation, survives publish failure, and hydrates its gate", async () => {
    const store = disbandStore(memoryGroupDatabase());
    const fixture = await engineFixture(store);
    const engine = fixture.makeEngine();
    const prepared = await engine.requestDisband();
    expect(prepared?.kind).toBe("groupEvolution");
    expect((await engine.disbandRequest())?.status).toBe("pending");
    if (prepared?.kind !== "groupEvolution") throw new Error("expected commit");
    engine.publishFailed(prepared.pending);
    const retried = await engine.requestDisband();
    expect(retried?.kind).toBe("groupEvolution");

    const restored = fixture.makeEngine();
    await expect(
      restored.send({ kind: "applicationMessage", payload: new Uint8Array() }),
    ).rejects.toBeInstanceOf(DisbandingError);
    await expect(restored.requestDisband()).resolves.toMatchObject({
      kind: "groupEvolution",
    });
  });

  it("regenerates at an active selected epoch and records typed authority loss", async () => {
    const store = disbandStore(memoryGroupDatabase());
    const fixture = await engineFixture(store);
    const branchBuilder = fixture.makeEngine(
      deserializeClientState(serializeClientState(fixture.state)),
    );
    const active = await branchBuilder.send({ kind: "selfUpdate" });
    if (active.kind !== "selfUpdate") throw new Error("expected self update");

    const engine = fixture.makeEngine(
      deserializeClientState(serializeClientState(fixture.state)),
    );
    const first = await engine.requestDisband();
    if (first?.kind !== "groupEvolution") throw new Error("expected disband");
    engine.publishFailed(first.pending);
    engine.state = active.pending.newState;
    await expect(engine.requestDisband()).resolves.toMatchObject({
      kind: "groupEvolution",
    });

    const memberStore = disbandStore(memoryGroupDatabase());
    const memberFixture = await engineFixture(memberStore);
    const removed = memberFixture.makeEngine();
    const pendingRemoval = await removed.requestDisband();
    if (pendingRemoval?.kind !== "groupEvolution")
      throw new Error("expected disband");
    removed.publishFailed(pendingRemoval.pending);
    removed.state = {
      ...removed.state,
      groupActiveState: { kind: "removedFromGroup" },
    };
    expect(await removed.requestDisband()).toBeUndefined();
    expect(await removed.disbandRequest()).toMatchObject({
      status: "failed",
      reason: "NoLongerMember",
    });

    const adminStore = disbandStore(memoryGroupDatabase());
    const adminFixture = await engineFixture(adminStore);
    const demoted = adminFixture.makeEngine();
    const pendingAdmin = await demoted.requestDisband();
    if (pendingAdmin?.kind !== "groupEvolution")
      throw new Error("expected disband");
    demoted.publishFailed(pendingAdmin.pending);
    demoted.state = withoutSelfAdmin(demoted.state);
    expect(await demoted.requestDisband()).toBeUndefined();
    expect(await demoted.disbandRequest()).toMatchObject({
      status: "failed",
      reason: "NoLongerAdmin",
    });
  });

  it("refuses a non-admin disband up front without recording any request", async () => {
    const store = disbandStore(memoryGroupDatabase());
    const fixture = await engineFixture(store);
    const member = fixture.makeEngine(withoutSelfAdmin(fixture.state));
    await expect(member.requestDisband()).rejects.toThrow(
      "Only an active group admin may disband the group",
    );
    expect(await member.disbandRequest()).toBeUndefined();
  });

  it("refuses a non-admin enabling disbanding even when it is already enabled", async () => {
    const store = disbandStore(memoryGroupDatabase());
    const fixture = await engineFixture(store);
    await expect(
      fixture.makeEngine().enableGroupDisbanding(),
    ).resolves.toBeUndefined();
    const member = fixture.makeEngine(withoutSelfAdmin(fixture.state));
    await expect(member.enableGroupDisbanding()).rejects.toThrow(
      "Only an active group admin may enable disbanding",
    );
  });
});

/** A copy of `source` whose admin policy names another account, not this member. */
function withoutSelfAdmin(source: ClientState): ClientState {
  const state = deserializeClientState(serializeClientState(source));
  const dictionary = getAppDataDictionary(state.groupContext.extensions)!;
  dictionary.find(
    (entry) => entry.componentId === GROUP_ADMIN_POLICY_COMPONENT_ID,
  )!.data = encodeAdminPolicyV1([testAccount(11).pubkey]);
  state.groupContext.extensions = state.groupContext.extensions.map(
    (extension) =>
      getAppDataDictionary([extension])
        ? makeAppDataDictionaryExtension(dictionary)
        : extension,
  );
  return state;
}
