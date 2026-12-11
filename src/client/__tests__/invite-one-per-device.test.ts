import { PrivateKeyAccount } from "applesauce-accounts/accounts";
import type { NostrEvent } from "applesauce-core/helpers/event";
import { describe, expect, it } from "vitest";
import type { CiphersuiteImpl } from "ts-mls";

import { memoryDatabase } from "../../__tests__/helpers/database.js";
import { MockNetwork } from "../../__tests__/helpers/mock-network.js";
import { getGroupMemberPubkeys } from "../../core/group-members.js";
import { selectCurrentKeyPackages } from "../../core/key-package-event.js";
import { ADDRESSABLE_KEY_PACKAGE_KIND } from "../../core/protocol.js";
import { Proposals } from "../group/index.js";
import { MarmotClient } from "../marmot-client.js";

const RELAY = "wss://mock-relay.test";

type SignatureKeyPair = Awaited<
  ReturnType<CiphersuiteImpl["signature"]["keygen"]>
>;

async function setup(options: { reuseSigningKey?: boolean } = {}) {
  const network = new MockNetwork();
  const admin = PrivateKeyAccount.generateNew();
  const member = PrivateKeyAccount.generateNew();
  const memberPubkey = await member.signer.getPublicKey();
  const adminClient = new MarmotClient({
    database: memoryDatabase(),
    signer: admin.signer,
    network,
    clientId: "aa".repeat(32),
  });
  let signingKey: SignatureKeyPair | undefined;
  const memberClient = new MarmotClient({
    database: memoryDatabase(),
    signer: member.signer,
    network,
    clientId: "bb".repeat(32),
    ...(options.reuseSigningKey
      ? {
          getSignatureKeyPair: async (cs: CiphersuiteImpl) =>
            (signingKey ??= await cs.signature.keygen()),
        }
      : {}),
  });
  const group = await adminClient.groups.create("Group", {
    adminPubkeys: [await admin.signer.getPublicKey()],
    relays: [RELAY],
  });
  const fetchKeyPackages = () =>
    network.request([RELAY], {
      kinds: [ADDRESSABLE_KEY_PACKAGE_KIND],
      authors: [memberPubkey],
    });
  const commit = (events: NostrEvent[]) =>
    adminClient.groups.commit(group.id, {
      extraProposals: events.map((event) => Proposals.proposeInviteUser(event)),
      welcomeRecipients: events.map((event) => ({
        pubkey: event.pubkey,
        keyPackageEventId: event.id,
        keyPackageEvent: event,
      })),
    });
  return {
    network,
    group,
    memberClient,
    memberPubkey,
    fetchKeyPackages,
    commit,
  };
}

describe("inviting one KeyPackage per device", () => {
  it("refuses a superseded KeyPackage next to its replacement in the same slot", async () => {
    const { group, memberClient, fetchKeyPackages, commit, memberPubkey } =
      await setup();
    const first = await memberClient.keyPackages.create({ relays: [RELAY] });
    const original = await fetchKeyPackages();
    await memberClient.keyPackages.rotate(first.keyPackageRef);
    const both = [...original, ...(await fetchKeyPackages())];
    expect(new Set(both.map((e) => e.id)).size).toBe(2);
    const epoch = group.state.groupContext.epoch;

    await expect(commit(both)).rejects.toThrow(/same device/);
    expect(group.state.groupContext.epoch).toBe(epoch);

    // The current publication of the slot adds the device once.
    const current = selectCurrentKeyPackages(both);
    expect(current).toHaveLength(1);
    await commit(current);
    expect(
      getGroupMemberPubkeys(group.state).filter((p) => p === memberPubkey),
    ).toHaveLength(1);
  });

  it("refuses two KeyPackages with the same leaf signing key with a clear error", async () => {
    const { memberClient, fetchKeyPackages, commit } = await setup({
      reuseSigningKey: true,
    });
    await memberClient.keyPackages.create({ relays: [RELAY] });
    await memberClient.keyPackages.create({
      relays: [RELAY],
      identifier: "cc".repeat(32),
    });
    const events = await fetchKeyPackages();
    expect(events).toHaveLength(2);

    await expect(commit(events)).rejects.toThrow(/same device/);
  });
});
