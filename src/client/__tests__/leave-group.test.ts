import { bytesToHex } from "@noble/hashes/utils.js";
import { PrivateKeyAccount } from "applesauce-accounts/accounts";
import { unlockGiftWrap } from "applesauce-common/helpers";
import type { NostrEvent } from "applesauce-core/helpers/event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MockNetwork } from "../../__tests__/helpers/mock-network.js";
import {
  ADDRESSABLE_KEY_PACKAGE_KIND,
  GROUP_EVENT_KIND,
} from "../../core/protocol.js";
import { MarmotClient } from "../marmot-client.js";
import { memoryDatabase } from "../../__tests__/helpers/database.js";

// ============================================================================
// Shared setup helpers
// ============================================================================

async function setupTwoMemberGroup(mockNetwork: MockNetwork) {
  const adminAccount = PrivateKeyAccount.generateNew();
  const memberAccount = PrivateKeyAccount.generateNew();
  const adminPubkey = await adminAccount.signer.getPublicKey();
  const memberPubkey = await memberAccount.signer.getPublicKey();

  const adminClient = new MarmotClient({
    database: memoryDatabase(),
    signer: adminAccount.signer,
    network: mockNetwork,
    clientId: "aa".repeat(32),
  });

  const memberClient = new MarmotClient({
    database: memoryDatabase(),
    signer: memberAccount.signer,
    network: mockNetwork,
    clientId: "bb".repeat(32),
  });

  // Member publishes a key package
  await memberClient.keyPackages.create({ relays: ["wss://mock-relay.test"] });

  // Admin creates the group
  const adminGroup = await adminClient.groups.create("Test Group", {
    adminPubkeys: [adminPubkey],
    relays: ["wss://mock-relay.test"],
  });

  // Admin fetches the member's key package and invites them
  const keyPackageEvents = await mockNetwork.request(
    ["wss://mock-relay.test"],
    { kinds: [ADDRESSABLE_KEY_PACKAGE_KIND], authors: [memberPubkey] },
  );
  await adminClient.groups.invite(adminGroup.id, keyPackageEvents[0]);

  // Member joins from the welcome
  const giftWraps = await mockNetwork.request(["wss://mock-inbox.test"], {
    kinds: [1059],
    "#p": [memberPubkey],
  });
  const welcomeRumor = await unlockGiftWrap(giftWraps[0], memberAccount.signer);
  const { group: memberGroup } = await memberClient.joinGroupFromWelcome({
    welcomeRumor,
  });

  return {
    adminClient,
    memberClient,
    adminGroup,
    memberGroup,
    adminPubkey,
    memberPubkey,
  };
}

// ============================================================================
// Tests
// ============================================================================

describe("groups.leave() proposal + destroy semantics", () => {
  let mockNetwork: MockNetwork;

  beforeEach(() => {
    mockNetwork = new MockNetwork();
  });

  it("refuses an admin's leave before publishing or destroying anything", async () => {
    // An admin must leave the admin set first (member-departure.md); every
    // peer, MDK included, rejects an admin's SelfRemove. Publishing it and
    // then destroying local state left the admin in the group for everyone
    // else, with no way to retry.
    const { adminClient, adminGroup } = await setupTwoMemberGroup(mockNetwork);
    const before = (
      await mockNetwork.request(["wss://mock-relay.test"], {
        kinds: [GROUP_EVENT_KIND],
      })
    ).length;

    await expect(adminClient.groups.leave(adminGroup.id)).rejects.toThrow(
      "The last group admin cannot leave: promote another admin first, or disband the group",
    );

    const after = (
      await mockNetwork.request(["wss://mock-relay.test"], {
        kinds: [GROUP_EVENT_KIND],
      })
    ).length;
    expect(after).toBe(before);
    expect(await adminClient.groups.has(adminGroup.id)).toBe(true);
  });

  it("publishes a leave proposal event to group relays", async () => {
    const { memberClient, memberGroup } =
      await setupTwoMemberGroup(mockNetwork);

    const proposalCountBefore = mockNetwork.events.filter(
      (e) => e.kind === GROUP_EVENT_KIND,
    ).length;

    await memberClient.groups.leave(memberGroup.id);

    const proposalCountAfter = mockNetwork.events.filter(
      (e) => e.kind === GROUP_EVENT_KIND,
    ).length;

    // One new group event published for the leave proposal
    expect(proposalCountAfter).toBe(proposalCountBefore + 1);
  });

  it("destroys local group state (store is empty after leave)", async () => {
    const { memberClient, memberGroup } =
      await setupTwoMemberGroup(mockNetwork);

    // Group should be accessible before leaving
    const groupIdHex = bytesToHex(memberGroup.id);
    const groupsBefore = await memberClient.groups.listIds();
    expect(groupsBefore.some((id) => bytesToHex(id) === groupIdHex)).toBe(true);

    await memberClient.groups.leave(memberGroup.id);

    // Group data is removed after leaving; only a `left` row remains.
    const groupsAfter = await memberClient.groups.listIds();
    expect(groupsAfter.some((id) => bytesToHex(id) === groupIdHex)).toBe(false);
    expect(await memberClient.database.account.groups.get(groupIdHex)).toEqual({
      id: groupIdHex,
      status: "left",
    });
    const dropped = await memberClient.database.groups.open(groupIdHex);
    const record = await dropped.group();
    expect(record.state).toBeUndefined();
    expect(record.historyRoot).toBeUndefined();
    expect(await dropped.history.nodes()).toEqual([]);
  });

  it("emits the 'destroyed' event", async () => {
    const { memberClient, memberGroup } =
      await setupTwoMemberGroup(mockNetwork);

    const destroyedHandler = vi.fn();
    memberGroup.on("destroyed", destroyedHandler);

    await memberClient.groups.leave(memberGroup.id);

    expect(destroyedHandler).toHaveBeenCalledOnce();
  });

  it("returns the relay publish response", async () => {
    const { memberClient, memberGroup } =
      await setupTwoMemberGroup(mockNetwork);

    const response = await memberClient.groups.leave(memberGroup.id);

    expect(response).toBeDefined();
    // MockNetwork always acks with ok: true
    const values = Object.values(response);
    expect(values.length).toBeGreaterThan(0);
    expect(values.every((r) => r.ok)).toBe(true);
  });

  it("throws and preserves local state when no relay acks the proposals", async () => {
    const { memberClient, memberGroup } =
      await setupTwoMemberGroup(mockNetwork);

    // Swap in a network that always returns ok: false
    const failingNetwork = {
      ...mockNetwork,
      publish: async (_relays: string[], event: NostrEvent) => {
        mockNetwork.events.push(event); // still record the event
        return {
          "wss://mock-relay.test": { from: "wss://mock-relay.test", ok: false },
        };
      },
    };
    // @ts-expect-error — patching private field for test
    memberGroup["network"] = failingNetwork;

    const groupIdHex = bytesToHex(memberGroup.id);

    await expect(memberClient.groups.leave(memberGroup.id)).rejects.toThrow(
      "no relay acknowledged",
    );

    // Local state must still exist after the failed leave attempt
    const groupsAfter = await memberClient.groups.listIds();
    expect(groupsAfter.some((id) => bytesToHex(id) === groupIdHex)).toBe(true);
  });

  it("throws when relays are missing", async () => {
    const { memberClient, memberGroup } =
      await setupTwoMemberGroup(mockNetwork);

    // Publication reads the relay list from the session's group data, so
    // simulate missing relay config there.
    const session = memberGroup.session;
    const groupData = session.groupData!;
    vi.spyOn(session, "groupData", "get").mockReturnValue({
      ...groupData,
      relays: undefined as unknown as string[],
    });

    await expect(memberClient.groups.leave(memberGroup.id)).rejects.toThrow(
      /no relays/,
    );
  });
});

describe("MarmotClient.groups.leave()", () => {
  let mockNetwork: MockNetwork;

  beforeEach(() => {
    mockNetwork = new MockNetwork();
  });

  it("publishes leave proposal events and evicts the group from the client cache", async () => {
    const { memberClient, memberGroup } =
      await setupTwoMemberGroup(mockNetwork);

    const groupId = memberGroup.id;
    expect(
      memberClient.groups.loaded.some(
        (g) => bytesToHex(g.id) === bytesToHex(groupId),
      ),
    ).toBe(true);

    await memberClient.groups.leave(groupId);

    // Group should be evicted from in-memory cache
    expect(
      memberClient.groups.loaded.some(
        (g) => bytesToHex(g.id) === bytesToHex(groupId),
      ),
    ).toBe(false);
  });

  it("emits left with the group id", async () => {
    const { memberClient, memberGroup } =
      await setupTwoMemberGroup(mockNetwork);

    const leftHandler = vi.fn<(groupId: Uint8Array) => void>();
    memberClient.groups.on("left", leftHandler);

    await memberClient.groups.leave(memberGroup.id);

    expect(leftHandler).toHaveBeenCalledOnce();
    expect(bytesToHex(leftHandler.mock.calls[0][0])).toBe(
      bytesToHex(memberGroup.id),
    );
  });

  it("emits updated after leaving", async () => {
    const { memberClient, memberGroup } =
      await setupTwoMemberGroup(mockNetwork);

    const updatedHandler = vi.fn();
    memberClient.groups.on("updated", updatedHandler);

    await memberClient.groups.leave(memberGroup.id);

    expect(updatedHandler).toHaveBeenCalled();
  });

  it("accepts a hex string group id", async () => {
    const { memberClient, memberGroup } =
      await setupTwoMemberGroup(mockNetwork);

    const hexId = bytesToHex(memberGroup.id);
    await expect(memberClient.groups.leave(hexId)).resolves.toBeDefined();
  });

  it("publishes a proposal event to the group relays", async () => {
    const { memberClient, memberGroup } =
      await setupTwoMemberGroup(mockNetwork);

    const proposalsBefore = mockNetwork.events.filter(
      (e) => e.kind === GROUP_EVENT_KIND,
    ).length;

    await memberClient.groups.leave(memberGroup.id);

    const proposalsAfter = mockNetwork.events.filter(
      (e) => e.kind === GROUP_EVENT_KIND,
    ).length;

    expect(proposalsAfter).toBe(proposalsBefore + 1);
  });
});
