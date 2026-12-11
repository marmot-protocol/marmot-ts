import {
  appDataUpdateProposalType,
  defaultCryptoProvider,
  getCiphersuiteImpl,
  type MlsMessage,
  type Proposal,
} from "ts-mls";
import { describe, expect, it } from "vitest";

import { memoryTreeStore } from "../../__tests__/helpers/database.js";
import { testAccount } from "../../__tests__/helpers/test-accounts.js";
import { encodeAdminPolicyV1 } from "../../core/components/admin-policy.js";
import { GROUP_ADMIN_POLICY_COMPONENT_ID } from "../../core/components/ids.js";
import { DEFAULT_CONVERGENCE_POLICY } from "../../core/convergence.js";
import { createCredential } from "../../core/credential.js";
import { createSimpleGroup } from "../../core/group.js";
import { generateKeyPackage } from "../../core/key-package.js";
import { MarmotGroupEngine } from "../group-engine.js";
import type { PendingState } from "../types.js";

type Env = { id: string; message: MlsMessage; toJSON(): { id: string } };

async function soloEngine() {
  const account = testAccount(6);
  const impl = await getCiphersuiteImpl(
    "MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519",
    defaultCryptoProvider,
  );
  const keyPackage = await generateKeyPackage({
    credential: createCredential(account.pubkey),
    signer: account.signer,
    ciphersuiteImpl: impl,
  });
  const { clientState } = await createSimpleGroup(keyPackage, impl, "G", {
    adminPubkeys: [account.pubkey],
    relays: [],
  });
  const engine = new MarmotGroupEngine<Env>({
    state: clientState,
    ciphersuite: impl,
    convergencePolicy: DEFAULT_CONVERGENCE_POLICY,
    peeler: {
      async peelGroupMessages(envelopes) {
        return {
          read: envelopes.map((envelope) => ({
            envelope,
            message: envelope.message,
          })),
          unreadable: [],
        };
      },
      async wrapGroupMessage(message) {
        const id = crypto.randomUUID();
        return { id, message, toJSON: () => ({ id }) };
      },
      idOf: (envelope) => envelope.id,
    },
  });
  engine.history.bindStore(memoryTreeStore());
  const proposal = {
    proposalType: appDataUpdateProposalType,
    appDataUpdate: {
      componentId: GROUP_ADMIN_POLICY_COMPONENT_ID,
      operation: "update",
      update: encodeAdminPolicyV1([account.pubkey]),
    },
  } as unknown as Proposal;
  return { engine, proposal };
}

function ownApplicationGeneration(engine: MarmotGroupEngine<Env>) {
  const leaf = Number(engine.state.privatePath.leafIndex) * 2;
  return engine.state.secretTree.leafNodes[leaf]?.application.generation;
}

async function sendProposal(
  engine: MarmotGroupEngine<Env>,
  proposal: Proposal,
): Promise<PendingState> {
  const result = await engine.send({ kind: "proposal", proposal });
  if (!("pending" in result) || !result.pending)
    throw new Error("expected a pending proposal");
  return result.pending as PendingState;
}

describe("confirmPublished for a proposal", () => {
  it("keeps state changes made while the proposal was being published", async () => {
    const { engine, proposal } = await soloEngine();
    await engine.send({
      kind: "applicationMessage",
      payload: new Uint8Array([0]),
    });
    const pending = await sendProposal(engine, proposal);
    await engine.send({
      kind: "applicationMessage",
      payload: new Uint8Array([1]),
    });
    const generation = ownApplicationGeneration(engine);

    engine.confirmPublished(pending);

    expect(ownApplicationGeneration(engine)).toBe(generation);
    expect(Object.keys(engine.state.unappliedProposals)).toEqual(
      Object.keys(pending.newState.unappliedProposals),
    );
  });

  it("drops a proposal whose epoch ended before it was confirmed", async () => {
    const { engine, proposal } = await soloEngine();
    const pending = await sendProposal(engine, proposal);
    const commit = await engine.send({ kind: "selfUpdate" });
    if (!("pending" in commit) || !commit.pending)
      throw new Error("expected a pending commit");
    engine.confirmPublished(commit.pending as PendingState);
    const epoch = engine.state.groupContext.epoch;

    engine.confirmPublished(pending);

    expect(engine.state.groupContext.epoch).toBe(epoch);
    expect(engine.state.unappliedProposals).toEqual({});
  });
});
