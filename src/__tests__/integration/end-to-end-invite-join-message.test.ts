import { PrivateKeyAccount } from "applesauce-accounts/accounts";
import { Rumor, unlockGiftWrap } from "applesauce-common/helpers/gift-wrap";
import { getEventHash } from "applesauce-core/helpers/event";
import { beforeEach, describe, expect, it } from "vitest";
import { createApplicationMessageIntent } from "../../client/group/application-message.js";
import { MarmotClient } from "../../client/marmot-client.js";
import { getNostrGroupIdHex } from "../../core/client-state.js";
import { deserializeApplicationData } from "../../core/group-message.js";
import {
  ADDRESSABLE_KEY_PACKAGE_KIND,
  GROUP_EVENT_KIND,
  WELCOME_EVENT_KIND,
} from "../../core/protocol.js";
import { unixNow } from "../../utils/nostr.js";
import { MockNetwork } from "../helpers/mock-network.js";
import { memoryDatabase } from "../helpers/database.js";

// NOTE: we use the shared test helper MockNetwork, not an inline version.

// ============================================================================
// Test Setup
// ============================================================================

describe("End-to-end: invite, join, first message", () => {
  let adminAccount: PrivateKeyAccount<any>;
  let inviteeAccount: PrivateKeyAccount<any>;
  let mockNetwork: MockNetwork;
  let adminClient: MarmotClient;
  let inviteeClient: MarmotClient;

  beforeEach(async () => {
    // Create real accounts
    adminAccount = PrivateKeyAccount.generateNew();
    inviteeAccount = PrivateKeyAccount.generateNew();

    // Create mock network
    mockNetwork = new MockNetwork();

    adminClient = new MarmotClient({
      database: memoryDatabase(),
      signer: adminAccount.signer,
      network: mockNetwork,
    });

    inviteeClient = new MarmotClient({
      database: memoryDatabase(),
      signer: inviteeAccount.signer,
      network: mockNetwork,
      clientId: "cd".repeat(32),
    });
  });

  it("admin invites invitee, invitee joins and sends first message", async () => {
    const adminPubkey = await adminAccount.signer.getPublicKey();
    const inviteePubkey = await inviteeAccount.signer.getPublicKey();

    // Step 1: Invitee creates and publishes a KeyPackage via the manager
    const inviteePkg = await inviteeClient.keyPackages.create({
      relays: ["wss://mock-relay.test"],
    });

    // Retrieve the published event so we can verify the event ID later
    const signedKeyPackageEvent = mockNetwork.events.find(
      (e) => e.kind === ADDRESSABLE_KEY_PACKAGE_KIND,
    );
    expect(signedKeyPackageEvent).toBeDefined();
    if (!signedKeyPackageEvent)
      throw new Error("expected published KeyPackage");

    // Step 2: Admin creates group
    const adminGroup = await adminClient.groups.create("Test Group", {
      adminPubkeys: [adminPubkey],
      relays: ["wss://mock-relay.test"],
    });

    // Step 3: Admin invites invitee
    // First, fetch the invitee's KeyPackage event
    const keyPackageEvents = await mockNetwork.request(
      ["wss://mock-relay.test"],
      {
        kinds: [ADDRESSABLE_KEY_PACKAGE_KIND],
        authors: [inviteePubkey],
      },
    );
    expect(keyPackageEvents.length).toBe(1);

    // Invite using the KeyPackage event
    await adminClient.groups.invite(adminGroup.id, keyPackageEvents[0]);

    // Verify invite produced BOTH:
    // - group commit event (kind 445) published to group relays
    // - welcome giftwrap (kind 1059) published to invitee inbox relays
    // And that they were published in the required order (commit before welcome).
    const commitIndex = mockNetwork.events.findIndex(
      (e) => e.kind === GROUP_EVENT_KIND,
    );
    const giftwrapIndex = mockNetwork.events.findIndex((e) => e.kind === 1059);
    expect(commitIndex).toBeGreaterThanOrEqual(0);
    expect(giftwrapIndex).toBeGreaterThanOrEqual(0);
    expect(commitIndex).toBeLessThan(giftwrapIndex);

    // Step 4: Invitee receives Welcome and joins
    // Fetch gift wraps for invitee (filter by recipient pubkey in p tag, not author)
    const giftWraps = await mockNetwork.request(["wss://mock-inbox.test"], {
      kinds: [1059],
      "#p": [inviteePubkey],
    });
    expect(giftWraps.length).toBe(1);

    // Unwrap the gift wrap
    const welcomeRumor = await unlockGiftWrap(
      giftWraps[0],
      inviteeAccount.signer,
    );
    expect(welcomeRumor.kind).toBe(WELCOME_EVENT_KIND);

    // Get the keyPackageEventId from the rumor tags — should match what was published
    const keyPackageEventId = welcomeRumor.tags.find((t) => t[0] === "e")?.[1];
    expect(keyPackageEventId).toBe(signedKeyPackageEvent.id);

    // Join the group
    const {
      group: inviteeGroup,
      consumedKeyPackageRef,
      replacementKeyPackage,
    } = await inviteeClient.joinGroupFromWelcome({ welcomeRumor });

    // Invitee joins at the same epoch as admin (no automatic self-update).
    // The post-join self-update (`protocol-core/joining.md`) is the caller's responsibility.
    expect(inviteeGroup.state.groupContext.epoch).toBe(
      adminGroup.state.groupContext.epoch,
    );

    // The consumed key package is marked as used; private material is retained.
    expect(consumedKeyPackageRef).toEqual(inviteePkg.keyPackageRef);
    expect(
      (await inviteeClient.keyPackages.get(inviteePkg.keyPackageRef))?.used,
    ).toBe(true);

    // Joining published a fresh package into the same slot, replacing the
    // consumed kind-30443 event on its relays.
    expect(replacementKeyPackage).toBeDefined();
    expect(replacementKeyPackage!.used).toBeUndefined();
    expect(replacementKeyPackage!.identifier).toBe(inviteePkg.identifier);
    expect(replacementKeyPackage!.keyPackageRef).not.toEqual(
      inviteePkg.keyPackageRef,
    );
    const slotEvents = mockNetwork.events.filter(
      (e) =>
        e.kind === ADDRESSABLE_KEY_PACKAGE_KIND && e.pubkey === inviteePubkey,
    );
    expect(slotEvents).toHaveLength(2);
    expect(slotEvents[1]!.tags).toContainEqual(["d", inviteePkg.identifier]);
    expect(await inviteeClient.keyPackages.count()).toBe(2);

    // Step 5: Invitee ingests group events to catch up
    // Extract nostr group ID from extensions
    const nostrGroupIdHex = getNostrGroupIdHex(adminGroup.state);
    const groupEvents = await mockNetwork.request(["wss://mock-relay.test"], {
      kinds: [GROUP_EVENT_KIND],
      "#h": [nostrGroupIdHex],
    });

    // Invitee ingests the group backlog (the invite commit). This should be a
    // no-op since joining from Welcome already incorporates that commit.
    const inviteeEpochBeforeCatchup = inviteeGroup.state.groupContext.epoch;
    for await (const _ of inviteeGroup.ingest(groupEvents)) {
      // Drain iterator
    }
    expect(inviteeGroup.state.groupContext.epoch).toBe(
      inviteeEpochBeforeCatchup,
    );

    // Both clients are already at the same epoch — no self-update was sent.
    expect(inviteeGroup.state.groupContext.epoch).toBe(
      adminGroup.state.groupContext.epoch,
    );

    // Step 6: Invitee sends first message
    const messageContent = "Hello from invitee!";
    const messageRumor: Rumor = {
      id: "",
      kind: 9,
      pubkey: inviteePubkey,
      created_at: unixNow(),
      content: messageContent,
      tags: [],
    };
    messageRumor.id = getEventHash(messageRumor);

    await inviteeClient.groups.send(
      inviteeGroup.id,
      createApplicationMessageIntent(messageRumor),
    );

    // Step 7: Admin receives and decrypts the message
    // Fetch new group events (the application message)
    const newGroupEvents = await mockNetwork.request(
      ["wss://mock-relay.test"],
      { kinds: [GROUP_EVENT_KIND], "#h": [nostrGroupIdHex] },
    );

    // Process the new events
    const receivedMessages: Rumor[] = [];
    for await (const result of adminGroup.ingest(newGroupEvents)) {
      if (
        result.kind === "processed" &&
        result.result.kind === "applicationMessage"
      ) {
        const rumor = deserializeApplicationData(result.result.message);
        receivedMessages.push(rumor);
      }
    }

    // Verify the message was received and decrypted correctly
    expect(receivedMessages.length).toBe(1);
    expect(receivedMessages[0].content).toBe(messageContent);
    expect(receivedMessages[0].pubkey).toBe(inviteePubkey);
  });
});
