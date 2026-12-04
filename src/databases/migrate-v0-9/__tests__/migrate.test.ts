import { readFileSync } from "node:fs";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { PrivateKeyAccount } from "applesauce-accounts/accounts";
import type { Rumor } from "applesauce-common/helpers/gift-wrap";
import type { NostrEvent } from "applesauce-core/helpers/event";
import { describe, expect, it } from "vitest";

import {
  createApplicationMessageIntent,
  createChatRumor,
} from "../../../client/group/application-message.js";
import type { MarmotGroup } from "../../../client/group/marmot-group.js";
import { MarmotClient } from "../../../client/marmot-client.js";
import type { MarmotDatabase } from "../../../client/storage/database/types.js";
import { getNostrGroupIdHex } from "../../../core/client-state.js";
import { GROUP_EVENT_KIND } from "../../../core/protocol.js";
import { memoryDatabase } from "../../../client/storage/database/memory.js";
import { MockNetwork } from "../../../__tests__/helpers/mock-network.js";
import { sqliteDatabase } from "../../sqlite/index.js";
import {
  legacyJsonReviver,
  legacyJsonStore,
  legacyKeyValueMessages,
  migrateV09Database,
  type LegacyKeyValueReader,
  type V09Stores,
} from "../index.js";
import { legacyRelayHash } from "../legacy.js";

const RELAY = "wss://mock-relay.test";

type Dump = Record<string, unknown>;
interface FixtureAccount {
  secretKey: string;
  clientId: string;
  stores: Record<
    | "groupState"
    | "keyPackages"
    | "invites"
    | "ingest"
    | "rewind"
    | "removed"
    | "messages",
    Dump
  >;
}
interface Fixture {
  groupId: string;
  accounts: { admin: FixtureAccount; member: FixtureAccount };
  events: NostrEvent[];
}

/** The fixture, revived the way the opentui SQLite store revived its rows. */
function loadFixture(): Fixture {
  return JSON.parse(
    readFileSync(
      new URL("./fixtures/v0.9-two-members.json", import.meta.url),
      "utf8",
    ),
    legacyJsonReviver,
  );
}

function reader<T>(dump: Dump): LegacyKeyValueReader<T> & { dump: Dump } {
  return {
    dump,
    getItem: async (key) => (dump[key] as T | undefined) ?? null,
    keys: async () => Object.keys(dump),
  };
}

function stores(account: FixtureAccount): V09Stores & {
  groupStateStore: ReturnType<typeof reader<Uint8Array>>;
  ingestStateStore: ReturnType<typeof reader<Uint8Array>>;
  rewindStore: ReturnType<typeof reader<Uint8Array>>;
} {
  const s = account.stores;
  return {
    groupStateStore: reader(s.groupState),
    keyPackageStore: reader(s.keyPackages),
    inviteStore: reader(s.invites),
    ingestStateStore: reader(s.ingest),
    rewindStore: reader(s.rewind),
    removedMarkerStore: reader(s.removed),
    messages: legacyKeyValueMessages(reader<Rumor>(s.messages)),
  };
}

function client(
  account: FixtureAccount,
  database: MarmotDatabase,
  network: MockNetwork,
) {
  const signer = PrivateKeyAccount.fromKey(hexToBytes(account.secretKey));
  return {
    signer: signer.signer,
    client: new MarmotClient({
      database,
      signer: signer.signer,
      network,
      clientId: account.clientId,
    }),
  };
}

async function send(group: MarmotGroup, pubkey: string, content: string) {
  const rumor = createChatRumor({ pubkey, content });
  await group.runtime.publishEffects(
    await group.session.send(createApplicationMessageIntent(rumor)),
  );
  return rumor;
}

async function ingest(group: MarmotGroup, network: MockNetwork) {
  const events = await network.request([RELAY], {
    kinds: [GROUP_EVENT_KIND],
    "#h": [getNostrGroupIdHex(group.state)],
  });
  const processed = [];
  for await (const result of group.ingest(events))
    if (result.kind === "processed") processed.push(result);
  return processed;
}

const timeline = async (group: MarmotGroup) =>
  (await group.store.getTimeline({ kinds: [9] })).map((r) => r.content).sort();

describe("migrateV09Database", () => {
  it("migrates a real v0.9 two-member group that keeps working", async () => {
    const fixture = loadFixture();
    const gid = fixture.groupId;
    const adminDb = memoryDatabase();
    const memberDb = memoryDatabase();

    const adminReport = await migrateV09Database(
      stores(fixture.accounts.admin),
      adminDb,
    );
    const memberReport = await migrateV09Database(
      stores(fixture.accounts.member),
      memberDb,
    );
    for (const report of [adminReport, memberReport]) {
      expect(report.warnings).toEqual([]);
      for (const group of report.groups) {
        expect(group.warnings).toEqual([]);
        expect(group.status).toBe("migrated");
      }
    }
    expect(adminReport.groups).toHaveLength(2);
    const adminMain = adminReport.groups.find((g) => g.groupId === gid)!;
    expect(adminMain.counts).toMatchObject({
      historyNodes: 3,
      messages: 3,
      wrappers: 5,
    });
    expect(adminMain.counts.deliveries).toBeGreaterThan(0);
    expect(memberReport.keyPackages).toEqual({ migrated: 2, skipped: 0 });
    expect(memberReport.invites.migrated).toBeGreaterThan(1);

    const network = new MockNetwork([RELAY, "wss://mock-inbox.test"]);
    network.events.push(...fixture.events);
    const admin = client(fixture.accounts.admin, adminDb, network);
    const member = client(fixture.accounts.member, memberDb, network);
    const adminPubkey = await admin.signer.getPublicKey();
    const memberPubkey = await member.signer.getPublicKey();

    expect(
      (await admin.client.groups.listIds()).map((id) => bytesToHex(id)).sort(),
    ).toEqual(adminReport.groups.map((g) => g.groupId).sort());
    const adminGroup = await admin.client.groups.get(gid);
    const memberGroup = await member.client.groups.get(gid);
    expect(bytesToHex(adminGroup.state.confirmationTag)).toBe(
      bytesToHex(memberGroup.state.confirmationTag),
    );
    expect(adminGroup.forkTree.size).toBe(3);
    const history = [
      "after the self-update",
      "hello from the admin",
      "hello from the member",
    ];
    expect(await timeline(adminGroup)).toEqual(history);
    expect(await timeline(memberGroup)).toEqual(history);

    // The replay ledger survived: old events are not processed again.
    expect(await ingest(memberGroup, network)).toEqual([]);
    expect(await ingest(adminGroup, network)).toEqual([]);

    // Both members can still talk and commit.
    await send(adminGroup, adminPubkey, "after the migration");
    await ingest(memberGroup, network);
    await send(memberGroup, memberPubkey, "reply after the migration");
    await ingest(adminGroup, network);
    await adminGroup.selfUpdate();
    await ingest(memberGroup, network);
    await send(memberGroup, memberPubkey, "after a migrated commit");
    await ingest(adminGroup, network);
    expect(bytesToHex(adminGroup.state.confirmationTag)).toBe(
      bytesToHex(memberGroup.state.confirmationTag),
    );
    const now = [
      ...history,
      "after a migrated commit",
      "after the migration",
      "reply after the migration",
    ].sort();
    expect(await timeline(adminGroup)).toEqual(now);
    expect(await timeline(memberGroup)).toEqual(now);

    // Account records.
    expect(await member.client.invites.getUnread()).toHaveLength(1);
    expect(await member.client.keyPackages.list()).toHaveLength(2);

    // Re-running skips everything already migrated.
    const again = await migrateV09Database(
      stores(fixture.accounts.member),
      memberDb,
    );
    expect(again.groups.map((g) => g.status)).toEqual(["skipped"]);
    expect(again.keyPackages).toEqual({ migrated: 0, skipped: 2 });
  });

  it("writes nothing on a dry run", async () => {
    const fixture = loadFixture();
    const target = memoryDatabase();
    const report = await migrateV09Database(
      stores(fixture.accounts.admin),
      target,
      { dryRun: true },
    );
    expect(report.dryRun).toBe(true);
    expect(report.groups.every((g) => g.status === "migrated")).toBe(true);
    expect(await target.account.groups.all()).toEqual([]);
    expect(await target.account.intents.all()).toEqual([]);
    const db = await target.groups.open(fixture.groupId);
    expect(await db.group()).toEqual({});
  });

  it("replaces an existing group with overwrite", async () => {
    const fixture = loadFixture();
    const target = memoryDatabase();
    const source = stores(fixture.accounts.admin);
    await migrateV09Database(source, target);
    const db = await target.groups.open(fixture.groupId);
    await db.transaction((tx) =>
      tx.messages.put({
        id: "ff".repeat(32),
        kind: 9,
        pubkey: "aa".repeat(32),
        createdAt: 1,
        content: "stale",
        tags: [],
      }),
    );
    const report = await migrateV09Database(source, target, {
      overwrite: true,
    });
    expect(report.groups.map((g) => g.status)).toEqual([
      "migrated",
      "migrated",
    ]);
    const reopened = await target.groups.open(fixture.groupId);
    expect(await reopened.messages.get("ff".repeat(32))).toBeUndefined();
    expect(await reopened.messages.query({})).toHaveLength(3);
    expect(await target.account.intents.all()).toEqual([]);
  });

  it("falls back to the current state when the fork history is incomplete", async () => {
    const fixture = loadFixture();
    const source = stores(fixture.accounts.admin);
    const gid = fixture.groupId;
    const stateKey = Object.keys(source.rewindStore.dump).find((key) =>
      key.startsWith(`${gid}/state/`),
    )!;
    delete source.rewindStore.dump[stateKey];
    const target = memoryDatabase();
    const report = await migrateV09Database(source, target);
    const group = report.groups.find((g) => g.groupId === gid)!;
    expect(group.status).toBe("stateOnly");
    expect(group.warnings.join()).toMatch(/history tree/);
    expect(group.counts.historyNodes).toBe(0);

    const network = new MockNetwork();
    network.events.push(...fixture.events);
    const admin = client(fixture.accounts.admin, target, network);
    const loaded = await admin.client.groups.get(gid);
    expect(await timeline(loaded)).toHaveLength(3);
  });

  it("converts every ledger and lifecycle record version", async () => {
    const fixture = loadFixture();
    const source = stores(fixture.accounts.admin);
    const gid = fixture.groupId;
    const json = (value: unknown) =>
      new TextEncoder().encode(JSON.stringify(value));
    const ingest = source.ingestStateStore.dump;
    const id = (n: number) => n.toString(16).padStart(64, "0");
    ingest[`${gid}/ingest/wrapper/v1/${id(1)}`] = json({
      version: 1,
      outcome: "stale",
    });
    ingest[`${gid}/ingest/wrapper/v1/${id(2)}`] = json({
      version: 3,
      state: "prepared",
      priorStateHash: "00",
    });
    ingest[`${gid}/ingest/wrapper/v1/${id(3)}`] = json({
      version: 4,
      state: "terminal",
      outcome: "invalidated",
      completedAtEpoch: 1,
    });
    ingest[`${gid}/ingest/wrapper/v1/${id(4)}`] = json({ version: 9 });
    ingest[`${gid}/ingest/effect/v1/${id(5)}`] = json({
      version: 1,
      state: "withdrawn",
    });
    ingest[`${gid}/ingest/effect/v1/${id(6)}`] = json({
      version: 1,
      state: "active",
    });
    ingest[`${gid}/ingest/effect/v1/${id(7)}`] = json({
      version: 3,
      producingDigest: id(7),
      producingEpoch: 2,
      state: "pending",
      direction: "withdrawal",
      forkEpoch: 1,
      notifications: [
        { kind: "epochAdvanced", commitDigest: id(7), from: 1, to: 2 },
      ],
    });
    const cursor = (value: number) => {
      const bytes = new Uint8Array(5);
      bytes[0] = 1;
      new DataView(bytes.buffer).setUint32(1, value);
      return bytes;
    };
    const progress = new Uint8Array(9);
    progress[0] = 1;
    new DataView(progress.buffer).setUint32(1, 10);
    new DataView(progress.buffer).setUint32(5, 20);
    ingest[`${gid}/ingest/backfill-cursor/v1/${legacyRelayHash(RELAY)}`] =
      cursor(1234);
    ingest[`${gid}/ingest/backfill-progress/v1/${legacyRelayHash(RELAY)}`] =
      progress;
    ingest[
      `${gid}/ingest/backfill-cursor/v1/${legacyRelayHash("wss://old.example")}`
    ] = cursor(99);
    ingest[
      `${gid}/ingest/backfill-cursor/v1/${legacyRelayHash("wss://gone.example")}`
    ] = cursor(98);

    // Lifecycle records default to the group state store, as in v0.9.
    const removal = {
      version: 2,
      removingCommitter: "ab".repeat(32),
      removingPriority: "privileged",
      removalDigest: "cd".repeat(32),
      parentTag: "ef",
      parentEpoch: 3,
      groupId: gid,
      localIdentity: "12".repeat(32),
      localLeaf: 1,
      notificationState: "delivered",
    };
    source.groupStateStore.dump[`${gid}/removal-attribution/v1`] =
      json(removal);
    source.groupStateStore.dump[`${gid}/disband/request`] = json({
      version: 1,
      status: "pending",
      requestedAtMs: 5,
      lastPreparedEpoch: null,
    });
    (source.removedMarkerStore as ReturnType<typeof reader>).dump[
      `${gid}/removed`
    ] = true;

    const target = memoryDatabase();
    const report = await migrateV09Database(source, target, {
      knownRelays: ["wss://old.example/"],
    });
    const entry = report.groups.find((g) => g.groupId === gid)!;
    expect(entry.status).toBe("migrated");
    expect(entry.warnings).toEqual([
      expect.stringMatching(/^wrapper /),
      expect.stringMatching(/backfill: 1 relay cursor/),
    ]);

    const db = await target.groups.open(gid);
    expect(await db.wrappers.get(id(1))).toMatchObject({
      outcome: "stale",
      epoch: expect.any(Number),
    });
    expect(await db.wrappers.get(id(2))).toBeUndefined();
    expect(await db.wrappers.get(id(3))).toEqual({
      id: id(3),
      epoch: 1,
      outcome: "invalidated",
    });
    expect(await db.effects.get(id(5))).toMatchObject({
      state: "observed",
      direction: "withdrawal",
    });
    expect(await db.effects.get(id(6))).toBeUndefined();
    expect(await db.effects.get(id(7))).toMatchObject({
      state: "pending",
      forkEpoch: 1,
      producingEpoch: 2,
    });
    expect(await db.backfill.get(`${RELAY}/`)).toEqual({
      relay: `${RELAY}/`,
      cursor: 1234,
      progress: { from: 10, to: 20 },
    });
    expect(await db.backfill.get("wss://old.example/")).toEqual({
      relay: "wss://old.example/",
      cursor: 99,
    });
    const record = await db.group();
    const { version: _version, ...request } = {
      version: 1,
      status: "pending",
      requestedAtMs: 5,
      lastPreparedEpoch: null,
    };
    expect(record.disbandRequest).toEqual(request);
    expect(record.removal).toEqual(removal);
    expect(record.removed).toBe(true);
  });

  it("reads tagged JSON stores", async () => {
    const text: Record<string, string> = {
      a: JSON.stringify({
        bytes: { __u8a__: "AQID" },
        big: { __bigint__: "12345678901234567890" },
      }),
    };
    const store = legacyJsonStore<{ bytes: Uint8Array; big: bigint }>({
      getItem: async (key) => text[key] ?? null,
      keys: async () => Object.keys(text),
    });
    expect(await store.getItem("a")).toEqual({
      bytes: Uint8Array.of(1, 2, 3),
      big: 12345678901234567890n,
    });
    expect(await store.getItem("missing")).toBeNull();
  });
});

let sqlite: typeof import("node:sqlite") | undefined;
try {
  sqlite = await import("node:sqlite");
} catch {
  // No node:sqlite in this runtime.
}

describe.skipIf(!sqlite)("migrateV09Database into SQLite", () => {
  it("writes rows the SQLite adapter accepts", async () => {
    const fixture = loadFixture();
    const connection = new sqlite!.DatabaseSync(":memory:");
    const open = () =>
      sqliteDatabase({
        execute(sql, params = []) {
          const statement = connection.prepare(sql);
          const args = params as (string | number | null | Uint8Array)[];
          if (/^\s*(SELECT|WITH)/i.test(sql))
            return statement.all(...args) as Record<string, unknown>[];
          statement.run(...args);
          return [];
        },
      });
    const report = await migrateV09Database(
      stores(fixture.accounts.member),
      open(),
    );
    expect(report.groups.map((g) => g.status)).toEqual(["migrated"]);
    const network = new MockNetwork();
    network.events.push(...fixture.events);
    const member = client(fixture.accounts.member, open(), network);
    const group = await member.client.groups.get(fixture.groupId);
    expect(await timeline(group)).toHaveLength(3);
    expect(await ingest(group, network)).toEqual([]);
  });
});
