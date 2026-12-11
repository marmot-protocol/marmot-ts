import { PrivateKeyAccount } from "applesauce-accounts/accounts";
import { Rumor, unlockGiftWrap } from "applesauce-common/helpers/gift-wrap";
import { getEventHash } from "applesauce-core/helpers/event";
import { ciphersuites, type CiphersuiteName } from "ts-mls";
import { describe, expect, it } from "vitest";
import { createApplicationMessageIntent } from "../../client/group/application-message.js";
import { MarmotClient } from "../../client/marmot-client.js";
import { getNostrGroupIdHex } from "../../core/client-state.js";
import { getKeyPackage } from "../../core/key-package-event.js";
import { isGreaseValue } from "../../core/grease.js";
import { deserializeApplicationData } from "../../core/group-message.js";
import {
  ADDRESSABLE_KEY_PACKAGE_KIND,
  GROUP_EVENT_KIND,
} from "../../core/protocol.js";
import { unixNow } from "../../utils/nostr.js";
import { memoryDatabase } from "../helpers/database.js";
import { MockNetwork } from "../helpers/mock-network.js";

const RELAY = "wss://mock-relay.test";

// Every ciphersuite a default client advertises must really work, so each
// non-default one runs the full invite, join and message flow.
const SUITES = (Object.keys(ciphersuites) as CiphersuiteName[]).filter(
  (name) => name !== "MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519",
);

describe("groups in non-default ciphersuites", () => {
  it("a default client advertises exactly the ciphersuites it can run", async () => {
    const account = PrivateKeyAccount.generateNew();
    const network = new MockNetwork();
    const client = new MarmotClient({
      database: memoryDatabase(),
      signer: account.signer,
      network,
      clientId: "ab".repeat(32),
    });
    await client.keyPackages.create({ relays: [RELAY] });
    const [event] = network.events.filter(
      (e) => e.kind === ADDRESSABLE_KEY_PACKAGE_KIND,
    );
    const advertised = getKeyPackage(event!)
      .leafNode.capabilities.ciphersuites.filter((id) => !isGreaseValue(id))
      .sort((a, b) => a - b);
    expect(advertised).toEqual(
      [
        ciphersuites.MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519,
        ...SUITES.map((name) => ciphersuites[name]),
      ].sort((a, b) => a - b),
    );
  });

  it.each(SUITES)(
    "invite, join and message in %s",
    async (suite) => {
      const admin = PrivateKeyAccount.generateNew();
      const invitee = PrivateKeyAccount.generateNew();
      const network = new MockNetwork();
      const adminClient = new MarmotClient({
        database: memoryDatabase(),
        signer: admin.signer,
        network,
      });
      const inviteeClient = new MarmotClient({
        database: memoryDatabase(),
        signer: invitee.signer,
        network,
        clientId: "cd".repeat(32),
      });
      const inviteePubkey = await invitee.signer.getPublicKey();

      await inviteeClient.keyPackages.create({
        relays: [RELAY],
        ciphersuite: suite,
      });
      const [keyPackageEvent] = await network.request([RELAY], {
        kinds: [ADDRESSABLE_KEY_PACKAGE_KIND],
        authors: [inviteePubkey],
      });
      expect(getKeyPackage(keyPackageEvent!).cipherSuite).toBe(
        ciphersuites[suite],
      );

      const adminGroup = await adminClient.groups.create("Suite group", {
        relays: [RELAY],
        ciphersuite: suite,
      });
      expect(adminGroup.state.groupContext.cipherSuite).toBe(
        ciphersuites[suite],
      );
      await adminClient.groups.invite(adminGroup.id, keyPackageEvent!);

      const [giftWrap] = await network.request(["wss://mock-inbox.test"], {
        kinds: [1059],
        "#p": [inviteePubkey],
      });
      const welcomeRumor = await unlockGiftWrap(giftWrap!, invitee.signer);
      const { group: inviteeGroup } = await inviteeClient.joinGroupFromWelcome({
        welcomeRumor,
      });
      expect(inviteeGroup.state.groupContext.cipherSuite).toBe(
        ciphersuites[suite],
      );

      const rumor: Rumor = {
        id: "",
        kind: 9,
        pubkey: inviteePubkey,
        created_at: unixNow(),
        content: `hello in ${suite}`,
        tags: [],
      };
      rumor.id = getEventHash(rumor);
      await inviteeClient.groups.send(
        inviteeGroup.id,
        createApplicationMessageIntent(rumor),
      );

      const events = await network.request([RELAY], {
        kinds: [GROUP_EVENT_KIND],
        "#h": [getNostrGroupIdHex(adminGroup.state)],
      });
      const received: string[] = [];
      for await (const result of adminGroup.ingest(events))
        if (
          result.kind === "processed" &&
          result.result.kind === "applicationMessage"
        )
          received.push(
            deserializeApplicationData(result.result.message).content,
          );
      expect(received).toEqual([`hello in ${suite}`]);
    },
    60_000,
  );
});
