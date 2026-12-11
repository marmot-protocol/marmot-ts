import { PrivateKeyAccount } from "applesauce-accounts/accounts";
import { unlockGiftWrap } from "applesauce-common/helpers";
import { bytesToHex } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vitest";

import { memoryDatabase } from "../../../__tests__/helpers/database.js";
import { MockNetwork } from "../../../__tests__/helpers/mock-network.js";
import { GROUP_PROFILE_COMPONENT } from "../../../core/components/ids.js";
import { ADDRESSABLE_KEY_PACKAGE_KIND } from "../../../core/protocol.js";
import { MarmotClient } from "../../marmot-client.js";
import { Proposals } from "../index.js";

const RELAY = "wss://mock-relay.test";

/** Creates a group, then adds, self-updates, renames and removes a member. */
async function groupWithHistory() {
  const network = new MockNetwork();
  const adminAccount = PrivateKeyAccount.generateNew();
  const memberAccount = PrivateKeyAccount.generateNew();
  const admin = await adminAccount.signer.getPublicKey();
  const member = await memberAccount.signer.getPublicKey();
  const adminClient = new MarmotClient({
    database: memoryDatabase(),
    signer: adminAccount.signer,
    network,
    clientId: "aa".repeat(32),
  });
  const memberClient = new MarmotClient({
    database: memoryDatabase(),
    signer: memberAccount.signer,
    network,
    clientId: "bb".repeat(32),
  });
  await memberClient.keyPackages.create({ relays: [RELAY] });
  const group = await adminClient.groups.create("Test Group", {
    adminPubkeys: [admin],
    relays: [RELAY],
  });
  const [keyPackage] = await network.request([RELAY], {
    kinds: [ADDRESSABLE_KEY_PACKAGE_KIND],
    authors: [member],
  });
  await adminClient.groups.invite(group.id, keyPackage);
  await group.selfUpdate();
  await adminClient.groups.commit(group.id, {
    extraProposals: [Proposals.proposeUpdateMetadata({ name: "Renamed" })],
  });
  await adminClient.groups.commit(group.id, {
    extraProposals: [Proposals.proposeRemoveUser(member)],
  });
  return { group, admin, member };
}

describe("MarmotGroup.commitHistory()", () => {
  it("describes each canonical epoch's committer and changes", async () => {
    const { group, admin, member } = await groupWithHistory();
    const history = await group.commitHistory();

    expect(history.map((entry) => entry.epoch)).toEqual([0, 1, 2, 3, 4]);
    expect(history.map((entry) => entry.tag)).toEqual(
      group.forkTreeView().canonicalPath,
    );
    // The creation epoch has no commit behind it.
    expect(history[0]).toEqual({ epoch: 0, tag: history[0]!.tag });
    for (const entry of history.slice(1)) {
      expect(entry.committer).toBe(admin);
      expect(entry.commitDigest).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(history[1]!.changes).toEqual([
      { type: "memberAdded", pubkey: member },
    ]);
    expect(history[2]!.changes).toEqual([{ type: "keyUpdate", pubkey: admin }]);
    expect(history[3]!.changes).toEqual([
      {
        type: "componentChanged",
        componentId: 0x8001,
        component: GROUP_PROFILE_COMPONENT,
      },
    ]);
    expect(history[4]!.changes).toEqual([
      { type: "memberRemoved", pubkey: member },
    ]);
    expect(history.at(-1)!.tag).toBe(bytesToHex(group.state.confirmationTag));
  });

  it("reports what retention kept after older epochs are pruned", async () => {
    const { group, admin, member } = await groupWithHistory();
    const tree = group.forkTree;
    await tree.publishRetention(
      await tree.prepareRetention({
        canonicalTipTag: bytesToHex(group.state.confirmationTag),
        maxRewindCommits: 1,
        appPayloadPastEpochLimit: 0,
      }),
    );

    const history = await group.commitHistory();
    expect(history.map((entry) => entry.epoch)).toEqual([3, 4]);
    // The oldest retained epoch keeps its commit and committer, but the state
    // before it is gone, so its changes are unknown.
    expect(history[0]!.commitDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(history[0]!.committer).toBe(admin);
    expect(history[0]!.changes).toBeUndefined();
    expect(history[1]!.changes).toEqual([
      { type: "memberRemoved", pubkey: member },
    ]);
  });

  it("attributes a member's self-update and leave seen by another member", async () => {
    const network = new MockNetwork();
    const adminAccount = PrivateKeyAccount.generateNew();
    const memberAccount = PrivateKeyAccount.generateNew();
    const admin = await adminAccount.signer.getPublicKey();
    const member = await memberAccount.signer.getPublicKey();
    const adminClient = new MarmotClient({
      database: memoryDatabase(),
      signer: adminAccount.signer,
      network,
      clientId: "aa".repeat(32),
    });
    const memberClient = new MarmotClient({
      database: memoryDatabase(),
      signer: memberAccount.signer,
      network,
      clientId: "bb".repeat(32),
    });
    await memberClient.keyPackages.create({ relays: [RELAY] });
    const group = await adminClient.groups.create("Test Group", {
      adminPubkeys: [admin],
      relays: [RELAY],
    });
    const [keyPackage] = await network.request([RELAY], {
      kinds: [ADDRESSABLE_KEY_PACKAGE_KIND],
      authors: [member],
    });
    await adminClient.groups.invite(group.id, keyPackage);
    const [giftWrap] = await network.request(["wss://mock-inbox.test"], {
      kinds: [1059],
      "#p": [member],
    });
    const { group: memberGroup } = await memberClient.joinGroupFromWelcome({
      welcomeRumor: await unlockGiftWrap(giftWrap, memberAccount.signer),
    });

    // The member's history starts at the epoch it joined.
    expect(await memberGroup.commitHistory()).toEqual([
      { epoch: 1, tag: bytesToHex(memberGroup.state.confirmationTag) },
    ]);

    const ingestAll = async () => {
      const events = await network.request([RELAY], { kinds: [445] });
      for await (const _ of group.ingest(events)) void _;
    };
    await memberGroup.selfUpdate();
    await ingestAll();
    await memberClient.groups.leave(memberGroup.id);
    await ingestAll();
    // The admin auto-commits the member's SelfRemove.
    expect(group.state.groupContext.epoch).toBe(3n);

    const history = await group.commitHistory();
    expect(history.slice(2)).toMatchObject([
      {
        epoch: 2,
        committer: member,
        changes: [{ type: "keyUpdate", pubkey: member }],
      },
      {
        epoch: 3,
        committer: admin,
        changes: [{ type: "memberLeft", pubkey: member }],
      },
    ]);
  });
});
