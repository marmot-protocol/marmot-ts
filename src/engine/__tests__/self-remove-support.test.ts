/**
 * Groups not created by marmot-ts (e.g. MDK) need not require `self_remove`
 * (0x000a), so a member's leaf may not advertise it. ts-mls 2.0.0 refuses a
 * Commit carrying a non-default proposal type that a continuing member does
 * not support, so a staged `self_remove` there must not block local commits,
 * and leaving must fail up front instead of proposing an uncommittable leave.
 */
import { hexToBytes } from "@noble/hashes/utils.js";
import {
  appDataDictionaryExtensionType,
  appDataUpdateProposalType,
  createCommit,
  createProposal,
  defaultCryptoProvider,
  defaultExtensionTypes,
  defaultProposalTypes,
  generateKeyPackageWithKey,
  getCiphersuiteImpl,
  joinGroup,
  processMessage,
  selfRemoveProposalType,
  unsafeTestingAuthenticationService,
} from "ts-mls";
import { describe, expect, it } from "vitest";

import { testPeeler } from "../../__tests__/helpers/engine-seam-fixtures.js";
import { testAccount } from "../../__tests__/helpers/test-accounts.js";
import { proposeLeaveGroup } from "../../client/group/proposals/leave-group.js";
import { membersLackingProposalSupport } from "../../core/capabilities.js";
import { produceAccountIdentityProof } from "../../core/components/account-identity-proof.js";
import {
  adminPolicyEntry,
  groupProfileEntry,
  makeLeafAppComponentsExtension,
  nostrRoutingEntry,
} from "../../core/components/dictionary.js";
import { createCredential } from "../../core/credential.js";
import { defaultCapabilities } from "../../core/default-capabilities.js";
import { createGroup } from "../../core/group.js";
import { generateKeyPackage } from "../../core/key-package.js";
import { createDefaultKeyPackageLifetime } from "../../utils/timestamp.js";
import { MarmotGroupEngine } from "../group-engine.js";

async function groupWithoutSelfRemoveSupport() {
  const impl = await getCiphersuiteImpl(
    "MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519",
    defaultCryptoProvider,
  );
  const ctx = {
    cipherSuite: impl,
    authService: unsafeTestingAuthenticationService,
  };
  const [admin, legacy, leaver] = [
    testAccount(6),
    testAccount(0),
    testAccount(9),
  ];

  const adminKp = await generateKeyPackage({
    credential: createCredential(admin.pubkey),
    signer: admin.signer,
    ciphersuiteImpl: impl,
  });
  const leaverKp = await generateKeyPackage({
    credential: createCredential(leaver.pubkey),
    signer: leaver.signer,
    ciphersuiteImpl: impl,
  });
  // A valid Marmot KeyPackage whose leaf does not advertise self_remove.
  const signatureKeyPair = await impl.signature.keygen();
  const proof = await produceAccountIdentityProof({
    signer: legacy.signer,
    accountIdentity: hexToBytes(legacy.pubkey),
    mlsSignatureKey: signatureKeyPair.publicKey,
    ciphersuite: impl.id,
    createdAt: Math.floor(Date.now() / 1000),
  });
  const capabilities = defaultCapabilities();
  const legacyKp = await generateKeyPackageWithKey({
    credential: createCredential(legacy.pubkey),
    capabilities: {
      ...capabilities,
      proposals: capabilities.proposals.filter(
        (type) => type !== selfRemoveProposalType,
      ),
    },
    lifetime: createDefaultKeyPackageLifetime(),
    signatureKeyPair,
    cipherSuite: impl,
    leafNodeExtensions: [makeLeafAppComponentsExtension(proof)],
  });

  // An MDK-style group that does not require self_remove.
  const { clientState: adminEpoch0 } = await createGroup({
    creatorKeyPackage: adminKp,
    components: [
      groupProfileEntry({ name: "MDK group", description: "" }),
      adminPolicyEntry([admin.pubkey]),
      nostrRoutingEntry({
        nostrGroupId: new Uint8Array(32).fill(7),
        relays: ["wss://relay.test"],
      }),
    ],
    extensions: [
      {
        extensionType: defaultExtensionTypes.required_capabilities,
        extensionData: {
          extensionTypes: [appDataDictionaryExtensionType],
          proposalTypes: [appDataUpdateProposalType],
          credentialTypes: [],
        },
      },
    ],
    ciphersuiteImpl: impl,
  });
  const add = await createCommit({
    context: ctx,
    state: adminEpoch0,
    wireAsPublicMessage: true,
    ratchetTreeExtension: true,
    extraProposals: [legacyKp, leaverKp].map((kp) => ({
      proposalType: defaultProposalTypes.add,
      add: { keyPackage: kp.publicPackage },
    })),
  });
  const leaverEpoch1 = await joinGroup({
    context: ctx,
    welcome: add.welcome!.welcome,
    keyPackage: leaverKp.publicPackage,
    privateKeys: leaverKp.privatePackage,
  });
  return { impl, ctx, admin, leaver, adminEpoch1: add.newState, leaverEpoch1 };
}

describe("self_remove in a group where a member does not support it", () => {
  it("refuses to propose a leave nobody could commit", async () => {
    const { impl, leaver, leaverEpoch1 } =
      await groupWithoutSelfRemoveSupport();
    expect(
      membersLackingProposalSupport(
        leaverEpoch1.ratchetTree,
        { proposalType: selfRemoveProposalType },
        Number(leaverEpoch1.privatePath.leafIndex),
      ),
    ).toEqual([1]);
    await expect(
      proposeLeaveGroup(leaver.pubkey)({
        state: leaverEpoch1,
        ciphersuite: impl,
        groupData: undefined as never,
      }),
    ).rejects.toThrow(/do not support it/);
  });

  it("keeps a staged self_remove from blocking local commits", async () => {
    const { impl, ctx, adminEpoch1, leaverEpoch1 } =
      await groupWithoutSelfRemoveSupport();
    // Another client sends the self_remove without marmot-ts's leave check.
    const { message } = await createProposal({
      context: ctx,
      state: leaverEpoch1,
      wireAsPublicMessage: true,
      proposal: { proposalType: selfRemoveProposalType },
    });
    const staged = await processMessage({
      context: ctx,
      state: adminEpoch1,
      message,
    });
    if (staged.kind !== "newState") throw new Error("expected newState");
    expect(Object.keys(staged.newState.unappliedProposals)).toHaveLength(1);

    const engine = new MarmotGroupEngine({
      state: staged.newState,
      ciphersuite: impl,
      peeler: testPeeler(impl),
    });
    const update = await engine.send({ kind: "selfUpdate" });
    if (!("pending" in update) || !update.pending)
      throw new Error("expected a pending selfUpdate");
    expect(update.pending.newState.groupContext.epoch).toBe(2n);
    // The leaver is still a member: the self_remove was left out.
    expect(
      update.pending.newState.ratchetTree[
        Number(leaverEpoch1.privatePath.leafIndex) * 2
      ],
    ).toBeDefined();
  });
});
