import type { NostrEvent } from "applesauce-core/helpers/event";
import {
  appDataUpdateProposalType,
  type CiphersuiteImpl,
  type ClientState,
  createCommit,
  createProposal,
  defaultCryptoProvider,
  defaultCredentialTypes,
  defaultProposalTypes,
  getCiphersuiteImpl,
  joinGroup,
  nodeTypes,
  type MlsContext,
} from "ts-mls";
import { describe, expect, it } from "vitest";
import { bytesToHex } from "@noble/hashes/utils.js";

import { testAccount } from "../../__tests__/helpers/test-accounts.js";
import { encodeAdminPolicyV1 } from "../../core/components/admin-policy.js";
import { GROUP_ADMIN_POLICY_COMPONENT_ID } from "../../core/components/ids.js";
import { createCredential } from "../../core/credential.js";
import { createSimpleGroup } from "../../core/group.js";
import {
  createGroupEvent,
  decryptGroupMessages,
} from "../../core/group-message.js";
import { generateKeyPackage } from "../../core/key-package.js";
import { MarmotGroupEngine } from "../group-engine.js";
import type { GroupPeeler } from "../types.js";

function testPeeler(ciphersuite: CiphersuiteImpl): GroupPeeler<NostrEvent> {
  return {
    async peelGroupMessages(envelopes, state) {
      const { read, unreadable } = await decryptGroupMessages(
        envelopes,
        state,
        ciphersuite,
      );
      return {
        read: read.map(({ event, message }) => ({ envelope: event, message })),
        unreadable,
      };
    },
    wrapGroupMessage(message, state) {
      return createGroupEvent({ message, state, ciphersuite });
    },
    idOf(envelope) {
      return envelope.id;
    },
  };
}

async function memberGroup() {
  const adminAccount = testAccount(6);
  const memberAccount = testAccount(9);
  const siblingAccount = testAccount(1);
  const adminPubkey = adminAccount.pubkey;
  const memberPubkey = memberAccount.pubkey;
  const siblingPubkey = siblingAccount.pubkey;
  const impl = await getCiphersuiteImpl(
    "MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519",
    defaultCryptoProvider,
  );
  const context: MlsContext = {
    cipherSuite: impl,
    authService: {
      batchSize: 32,
      validateCredentialBatch: async () => ({ kind: "ok" }),
    },
  };
  const adminKp = await generateKeyPackage({
    credential: createCredential(adminPubkey),
    signer: adminAccount.signer,
    ciphersuiteImpl: impl,
  });
  const { clientState: epoch0 } = await createSimpleGroup(
    adminKp,
    impl,
    "Test Group",
    { adminPubkeys: [], relays: ["wss://relay.test"] },
  );
  const memberKp = await generateKeyPackage({
    credential: createCredential(memberPubkey),
    signer: memberAccount.signer,
    ciphersuiteImpl: impl,
  });
  const siblingKp = await generateKeyPackage({
    credential: createCredential(siblingPubkey),
    signer: siblingAccount.signer,
    ciphersuiteImpl: impl,
  });
  const add = await createCommit({
    context,
    state: epoch0,
    wireAsPublicMessage: false,
    extraProposals: [
      {
        proposalType: defaultProposalTypes.add,
        add: { keyPackage: memberKp.publicPackage },
      },
      {
        proposalType: defaultProposalTypes.add,
        add: { keyPackage: siblingKp.publicPackage },
      },
    ],
    ratchetTreeExtension: true,
  });
  const memberState = await joinGroup({
    context,
    welcome: add.welcome!.welcome!,
    keyPackage: memberKp.publicPackage,
    privateKeys: memberKp.privatePackage,
    ratchetTree: undefined,
  });
  return {
    adminPubkey,
    memberPubkey,
    siblingPubkey,
    impl,
    memberState,
    adminState: add.newState,
  };
}

/**
 * Stages an admin-only proposal on the member's engine the way it arrives in
 * practice: the admin sends it standalone and the member ingests it. A
 * non-admin can no longer send it itself (`ProposalAuthorizationError`).
 */
async function stageForeignProposal(
  engine: MarmotGroupEngine<NostrEvent>,
  adminPubkey: string,
  adminState: ClientState,
  impl: CiphersuiteImpl,
) {
  const { message } = await createProposal({
    context: {
      cipherSuite: impl,
      authService: {
        batchSize: 32,
        validateCredentialBatch: async () => ({ kind: "ok" }),
      },
    },
    state: adminState,
    wireAsPublicMessage: true,
    proposal: {
      proposalType: appDataUpdateProposalType,
      appDataUpdate: {
        componentId: GROUP_ADMIN_POLICY_COMPONENT_ID,
        operation: "update",
        update: encodeAdminPolicyV1([adminPubkey]),
      },
    },
  });
  const envelope = await testPeeler(impl).wrapGroupMessage(message, adminState);
  for await (const _ of engine.ingest([envelope])) void _;
  expect(Object.keys(engine.state.unappliedProposals)).toHaveLength(1);
}

describe("outbound commit authorization seams", () => {
  it.each(["commit", "selfUpdate"] as const)(
    "rejects a non-admin %s carrying an unauthorized by-reference proposal before staging",
    async (kind) => {
      const { adminPubkey, memberPubkey, impl, memberState, adminState } =
        await memberGroup();
      const engine = new MarmotGroupEngine({
        state: memberState,
        ciphersuite: impl,
        peeler: testPeeler(impl),
      });
      await stageForeignProposal(engine, adminPubkey, adminState, impl);

      const send =
        kind === "commit"
          ? engine.send({
              kind,
              // A caller-supplied admin identity cannot override the local leaf.
              actorPubkey: adminPubkey,
            })
          : engine.send({ kind });

      await expect(send).rejects.toThrow("Not a group admin");
      expect(engine.lifecycle).toBe("Stable");
      expect(Object.keys(engine.state.unappliedProposals)).toHaveLength(1);
      expect(memberPubkey).not.toBe(adminPubkey);
    },
  );

  it("allows a valid local self-update when an unrelated leaf credential is malformed", async () => {
    const { adminPubkey, impl, memberState } = await memberGroup();
    const localNodeIndex = Number(memberState.privatePath.leafIndex) * 2;
    const unrelatedLeaf = memberState.ratchetTree.find(
      (node, nodeIndex) =>
        node?.nodeType === nodeTypes.leaf &&
        nodeIndex !== localNodeIndex &&
        node.leaf.credential.credentialType === defaultCredentialTypes.basic &&
        "identity" in node.leaf.credential &&
        node.leaf.credential.identity.length === 32 &&
        bytesToHex(node.leaf.credential.identity) !== adminPubkey,
    );
    if (!unrelatedLeaf || unrelatedLeaf.nodeType !== nodeTypes.leaf)
      throw new Error("expected unrelated leaf");
    unrelatedLeaf.leaf.credential = {
      credentialType: defaultCredentialTypes.basic,
      identity: new Uint8Array(16),
    };

    const engine = new MarmotGroupEngine({
      state: memberState,
      ciphersuite: impl,
      peeler: testPeeler(impl),
    });

    const result = await engine.send({ kind: "selfUpdate" });
    expect(result.kind).toBe("selfUpdate");
    expect(engine.lifecycle).toBe("PendingPublish");
  });
});
