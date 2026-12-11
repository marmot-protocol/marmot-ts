/**
 * Generates `src/databases/migrate-v0-9/__tests__/fixtures/v0.9-two-members.json`
 * from a real v0.9.0 client. It is not part of this repository's test suite:
 * it only runs inside a v0.9.0 checkout.
 *
 *   git archive v0.9.0 | tar -x -C /tmp/v09
 *   cp scripts/v0.9-fixture/generate.test.ts /tmp/v09/src/generate-fixture.test.ts
 *   (cd /tmp/v09 && pnpm install && FIXTURE_OUT=$PWD/../fixture.json \
 *     pnpm vitest run src/generate-fixture.test.ts)
 *
 * Two accounts share a group: the admin creates it and invites the member, the
 * member joins through its invite store, both send messages, and the admin
 * self-updates. Every v0.9 store is durable (`InMemoryKeyValueStore`) and dumped
 * with `Uint8Array` as `{ "__u8a__": base64 }` and `bigint` as
 * `{ "__bigint__": decimal }`, alongside the relay's events so a migrated
 * client can keep talking.
 */
import { writeFileSync } from "node:fs";
import { bytesToHex } from "@noble/hashes/utils.js";
import { PrivateKeyAccount } from "applesauce-accounts/accounts";
import type { Rumor } from "applesauce-common/helpers/gift-wrap";
import { expect, it } from "vitest";

import {
  createApplicationMessageIntent,
  createChatRumor,
} from "./client/group/application-message.js";
import type { MarmotGroup } from "./client/group/marmot-group.js";
import { MarmotClient } from "./client/marmot-client.js";
import type { SerializedClientState } from "./core/client-state.js";
import { getNostrGroupIdHex } from "./core/client-state.js";
import {
  ADDRESSABLE_KEY_PACKAGE_KIND,
  GROUP_EVENT_KIND,
} from "./core/protocol.js";
import type { StoredKeyPackage } from "./client/key-package-manager.js";
import type { StoredInviteEntry } from "./client/invite-manager.js";
import { MockNetwork } from "./__tests__/helpers/mock-network.js";
import {
  InMemoryKeyValueStore,
  makeKeyValueRumorHistoryFactory,
} from "./extra/index.js";

const RELAY = "wss://mock-relay.test";
const INBOX = "wss://mock-inbox.test";

class Prefixed<T> {
  constructor(
    readonly inner: InMemoryKeyValueStore<T>,
    readonly prefix: string,
  ) {}
  getItem = (key: string) => this.inner.getItem(this.prefix + key);
  setItem = (key: string, value: T) =>
    this.inner.setItem(this.prefix + key, value);
  removeItem = (key: string) => this.inner.removeItem(this.prefix + key);
  clear = async () => {
    for (const key of await this.keys()) await this.removeItem(key);
  };
  keys = async () =>
    (await this.inner.keys())
      .filter((key) => key.startsWith(this.prefix))
      .map((key) => key.slice(this.prefix.length));
}

function account(network: MockNetwork, clientId: string) {
  const signer = PrivateKeyAccount.generateNew();
  const stores = {
    groupState: new InMemoryKeyValueStore<SerializedClientState>(),
    keyPackages: new InMemoryKeyValueStore<StoredKeyPackage>(),
    invites: new InMemoryKeyValueStore<StoredInviteEntry>(),
    ingest: new InMemoryKeyValueStore<Uint8Array>(),
    rewind: new InMemoryKeyValueStore<Uint8Array>(),
    removed: new InMemoryKeyValueStore<boolean>(),
    messages: new InMemoryKeyValueStore<Rumor>(),
  };
  const client = new MarmotClient({
    signer: signer.signer,
    network,
    clientId,
    groupStateStore: stores.groupState,
    keyPackageStore: stores.keyPackages,
    inviteStore: stores.invites,
    ingestStateStore: stores.ingest,
    rewindStore: stores.rewind,
    removedMarkerStore: stores.removed,
    historyFactory: makeKeyValueRumorHistoryFactory(
      (groupId) => new Prefixed(stores.messages, `${bytesToHex(groupId)}:`),
    ),
  });
  return { signer, stores, client };
}

async function dump(store: InMemoryKeyValueStore<unknown>) {
  const out: Record<string, unknown> = {};
  for (const key of (await store.keys()).sort())
    out[key] = await store.getItem(key);
  return out;
}

async function send(group: MarmotGroup, pubkey: string, content: string) {
  const effects = await group.session.send(
    createApplicationMessageIntent(createChatRumor({ pubkey, content })),
  );
  await group.runtime.publishEffects(effects);
}

async function ingestAll(group: MarmotGroup, network: MockNetwork) {
  const events = await network.request([RELAY], {
    kinds: [GROUP_EVENT_KIND],
    "#h": [getNostrGroupIdHex(group.state)],
  });
  for await (const _ of group.ingest(events));
}

it("generates the v0.9 two-member fixture", async () => {
  const network = new MockNetwork([RELAY, INBOX]);
  const admin = account(network, "ab".repeat(32));
  const member = account(network, "cd".repeat(32));
  const adminPubkey = await admin.signer.signer.getPublicKey();
  const memberPubkey = await member.signer.signer.getPublicKey();

  await member.client.keyPackages.create({ relays: [RELAY] });
  const adminGroup = await admin.client.groups.create("Migration fixture", {
    adminPubkeys: [adminPubkey],
    relays: [RELAY],
  });
  const [keyPackage] = await network.request([RELAY], {
    kinds: [ADDRESSABLE_KEY_PACKAGE_KIND],
    authors: [memberPubkey],
  });
  await admin.client.groups.invite(adminGroup.id, keyPackage);

  // The member receives the invite through its invite store.
  const giftWraps = await network.request([INBOX], {
    kinds: [1059],
    "#p": [memberPubkey],
  });
  await member.client.invites.ingestEvents(giftWraps);
  const [welcome] = await member.client.invites.decryptGiftWraps();
  const { group: memberGroup } = await member.client.joinGroupFromWelcome({
    welcomeRumor: welcome,
  });
  await member.client.invites.markAsRead(welcome.id);

  await send(memberGroup, memberPubkey, "hello from the member");
  await ingestAll(adminGroup, network);
  await send(adminGroup, adminPubkey, "hello from the admin");
  await ingestAll(memberGroup, network);

  // An own commit leaves an OCST-stamped edge in the admin's fork history.
  await adminGroup.selfUpdate();
  await ingestAll(memberGroup, network);
  await send(memberGroup, memberPubkey, "after the self-update");
  await ingestAll(adminGroup, network);

  // A second invitation the member decrypts but does not accept stays unread.
  await member.client.keyPackages.create({ relays: [RELAY] });
  const second = await admin.client.groups.create("Unanswered", {
    adminPubkeys: [adminPubkey],
    relays: [RELAY],
  });
  const packages = await network.request([RELAY], {
    kinds: [ADDRESSABLE_KEY_PACKAGE_KIND],
    authors: [memberPubkey],
  });
  await admin.client.groups.invite(second.id, packages[packages.length - 1]);
  await member.client.invites.ingestEvents(
    await network.request([INBOX], { kinds: [1059], "#p": [memberPubkey] }),
  );
  await member.client.invites.decryptGiftWraps();

  expect(bytesToHex(adminGroup.state.confirmationTag)).toBe(
    bytesToHex(memberGroup.state.confirmationTag),
  );

  const accounts: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries({ admin, member })) {
    const stores: Record<string, unknown> = {};
    for (const [store, value] of Object.entries(entry.stores))
      stores[store] = await dump(value as InMemoryKeyValueStore<unknown>);
    accounts[name] = {
      secretKey: bytesToHex(
        (entry.signer.signer as unknown as { key: Uint8Array }).key,
      ),
      clientId: name === "admin" ? "ab".repeat(32) : "cd".repeat(32),
      stores,
    };
  }
  const fixture = {
    generatedBy: "scripts/v0.9-fixture/generate.test.ts at v0.9.0",
    groupId: bytesToHex(adminGroup.id),
    relay: RELAY,
    accounts,
    events: network.events,
  };
  writeFileSync(
    process.env.FIXTURE_OUT ?? "v0.9-two-members.json",
    JSON.stringify(
      fixture,
      (_key, value) =>
        value instanceof Uint8Array
          ? { __u8a__: Buffer.from(value).toString("base64") }
          : typeof value === "bigint"
            ? { __bigint__: value.toString() }
            : value,
      2,
    ) + "\n",
  );
});
