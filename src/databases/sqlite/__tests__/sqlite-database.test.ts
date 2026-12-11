import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { runDatabaseConformance } from "../../../client/storage/database/__tests__/conformance.js";
import { sqliteDatabase, type SQLiteConnection } from "../index.js";

type NodeSqlite = typeof import("node:sqlite");

let sqlite: NodeSqlite | undefined;
try {
  sqlite = await import("node:sqlite");
} catch {
  // Runtime without node:sqlite: the adapter is exercised elsewhere.
}

const dir = mkdtempSync(join(tmpdir(), "marmot-sqlite-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A {@link SQLiteConnection} over a `node:sqlite` database file. */
function connect(file: string): SQLiteConnection {
  const db = new sqlite!.DatabaseSync(file);
  return {
    execute(sql, params = []) {
      const statement = db.prepare(sql);
      const args = params as (string | number | null | Uint8Array)[];
      if (/^\s*(SELECT|WITH|PRAGMA)/i.test(sql))
        return statement.all(...args) as Record<string, unknown>[];
      statement.run(...args);
      return [];
    },
  };
}

let counter = 0;

async function removeMediaSecretTables(connection: SQLiteConnection) {
  await connection.execute("DROP TABLE marmot_media_secrets");
  await connection.execute("DROP TABLE marmot_media_secret_refs");
  for (const column of [
    "media_secrets_retired_through_epoch",
    "media_secrets_backfilled",
  ])
    await connection.execute(
      `ALTER TABLE marmot_group_records DROP COLUMN ${column}`,
    );
}

async function removeExpiryColumns(connection: SQLiteConnection) {
  await removeMediaSecretTables(connection);
  await connection.execute("DROP INDEX marmot_deliveries_witness");
  await connection.execute("ALTER TABLE marmot_deliveries DROP COLUMN witness");
  await connection.execute("DROP TABLE marmot_message_retention");
  for (const table of ["messages", "deliveries"]) {
    await connection.execute(`DROP INDEX marmot_${table}_expiry`);
    await connection.execute(
      `ALTER TABLE marmot_${table} DROP COLUMN expires_at`,
    );
  }
}
if (sqlite)
  runDatabaseConformance(
    "sqlite",
    async () => sqliteDatabase(connect(join(dir, `db${counter++}.sqlite`))),
    async () => sqliteDatabase(connect(join(dir, `db${counter - 1}.sqlite`))),
    { requireInspection: true },
  );

it.skipIf(!sqlite)(
  "preserves the Welcome adoption marker across state updates and reopen",
  async () => {
    const file = join(dir, `adoption${counter++}.sqlite`);
    const database = sqliteDatabase(connect(file));
    const group = await database.groups.open("group");
    await group.transaction((tx) =>
      tx.updateGroup({
        state: new Uint8Array([1]),
        adoptionIds: ["ab".repeat(32)],
      }),
    );
    await group.transaction((tx) =>
      tx.updateGroup({ state: new Uint8Array([2]) }),
    );
    const reopened = await sqliteDatabase(connect(file)).groups.open("group");
    expect(await reopened.group()).toEqual({
      state: new Uint8Array([2]),
      adoptionIds: ["ab".repeat(32)],
    });
  },
);

it.skipIf(!sqlite)(
  "resets a pre-release schema instead of migrating it",
  async () => {
    const file = join(dir, `reset${counter++}.sqlite`);
    const connection = connect(file);
    await connection.execute(
      "CREATE TABLE marmot_schema (version INTEGER NOT NULL)",
    );
    await connection.execute("INSERT INTO marmot_schema VALUES (2)");
    await connection.execute(`CREATE TABLE marmot_group_records (
    gid TEXT PRIMARY KEY, state BLOB, registry_state BLOB, removed INTEGER,
    removal TEXT, disband_request TEXT, disband_convergence TEXT,
    disband_tombstone TEXT, publication TEXT, checkpoint TEXT
  ) WITHOUT ROWID`);
    await connection.execute(
      "CREATE TABLE marmot_tree_nodes (gid TEXT, tag TEXT, snapshot BLOB)",
    );
    await connection.execute(
      "INSERT INTO marmot_group_records (gid, state) VALUES (?, ?)",
      ["group", new Uint8Array([1])],
    );
    const group = await sqliteDatabase(connection).groups.open("group");
    expect(await group.group()).toEqual({});
    await group.transaction((tx) => tx.updateGroup({ historyRoot: "aa" }));
    expect(await group.group()).toEqual({ historyRoot: "aa" });
    expect(
      await connection.execute(
        "SELECT name FROM sqlite_master WHERE name = 'marmot_tree_nodes'",
      ),
    ).toEqual([]);
    expect(
      await connection.execute("SELECT version FROM marmot_schema"),
    ).toEqual([{ version: 8 }]);
  },
);

it.skipIf(!sqlite)(
  "deletes the group record row once every field is cleared",
  async () => {
    const connection = connect(join(dir, `empty${counter++}.sqlite`));
    const group = await sqliteDatabase(connection).groups.open("group");
    await group.transaction((tx) =>
      tx.updateGroup({ state: new Uint8Array([1]) }),
    );
    await group.transaction((tx) => tx.updateGroup({ state: null }));
    expect(
      await connection.execute("SELECT gid FROM marmot_group_records"),
    ).toEqual([]);
  },
);

it.skipIf(!sqlite)("refuses a newer schema version", async () => {
  const connection = connect(join(dir, `newer${counter++}.sqlite`));
  await connection.execute(
    "CREATE TABLE marmot_schema (version INTEGER NOT NULL)",
  );
  await connection.execute("INSERT INTO marmot_schema VALUES (9)");
  const group = await sqliteDatabase(connection).groups.open("group");
  await expect(group.group()).rejects.toThrow(/schema version 9/);
});

it.skipIf(!sqlite)(
  "upgrades v7 group data in place with media secret tables",
  async () => {
    const file = join(dir, `media${counter++}.sqlite`);
    const connection = connect(file);
    const group = await sqliteDatabase(connection).groups.open("g");
    await group.transaction(async (tx) => {
      await tx.updateGroup({ state: new Uint8Array([1]), historyRoot: "t0" });
      await tx.messages.put({
        id: "m1",
        kind: 9,
        pubkey: "alice",
        createdAt: 1,
        content: "",
        tags: [],
      });
    });
    await removeMediaSecretTables(connection);
    await connection.execute("UPDATE marmot_schema SET version=7");

    const migrated = await sqliteDatabase(connect(file)).groups.open("g");
    expect(await migrated.group()).toEqual({
      state: new Uint8Array([1]),
      historyRoot: "t0",
    });
    expect((await migrated.messages.get("m1"))?.id).toBe("m1");
    await migrated.transaction(async (tx) => {
      await tx.updateGroup({ mediaSecretsRetiredThroughEpoch: 5 });
      await tx.mediaSecretRefs.put({
        id: "m1:0:t0",
        rumorId: "m1",
        attachmentIndex: 0,
        stateTag: "t0",
        epoch: 0,
        componentId: 2,
        ciphertextSha256: "c".repeat(64),
      });
    });
    expect((await migrated.group()).mediaSecretsRetiredThroughEpoch).toBe(5);
    expect(await migrated.mediaSecretRefs.countByState("t0")).toBe(1);
    expect(
      await connection.execute("SELECT version FROM marmot_schema"),
    ).toEqual([{ version: 8 }]);
    expect(await connection.execute("PRAGMA secure_delete")).toEqual([
      { secure_delete: 1 },
    ]);
  },
);

it.skipIf(!sqlite)(
  "upgrades v5 history node and state rows into one history row",
  async () => {
    const file = join(dir, `history${counter++}.sqlite`);
    const connection = connect(file);
    const current = sqliteDatabase(connection);
    // Create the current schema, then turn it back into v5's two tables.
    await (await current.groups.open("g")).group();
    await connection.execute("DROP TABLE marmot_history");
    await connection.execute(`CREATE TABLE marmot_history_nodes (
      gid TEXT NOT NULL, tag TEXT NOT NULL, epoch INTEGER NOT NULL,
      parent_tag TEXT, commit_digest TEXT, sender_leaf_index INTEGER,
      PRIMARY KEY (gid, tag)
    ) WITHOUT ROWID`);
    await connection.execute(`CREATE TABLE marmot_history_states (
      gid TEXT NOT NULL, tag TEXT NOT NULL, snapshot BLOB NOT NULL,
      commit_message BLOB, own_committer TEXT, own_priority TEXT,
      own_consumed_refs TEXT, PRIMARY KEY (gid, tag)
    )`);
    const node = (tag: string, epoch: number, parent?: string) =>
      connection.execute(
        "INSERT INTO marmot_history_nodes VALUES (?, ?, ?, ?, ?, ?)",
        [
          "g",
          tag,
          epoch,
          parent ?? null,
          parent ? "dd" : null,
          parent ? 0 : null,
        ],
      );
    await node("t0", 1);
    await node("t1", 2, "t0");
    // A node whose state row is missing is not carried over.
    await node("t2", 2, "t0");
    await connection.execute(
      "INSERT INTO marmot_history_states VALUES (?, ?, ?, ?, ?, ?, ?)",
      ["g", "t0", new Uint8Array([1]), null, null, null, null],
    );
    await connection.execute(
      "INSERT INTO marmot_history_states VALUES (?, ?, ?, ?, ?, ?, ?)",
      [
        "g",
        "t1",
        new Uint8Array([2]),
        new Uint8Array([3]),
        "alice",
        "ordinary",
        "[]",
      ],
    );
    await removeExpiryColumns(connection);
    await connection.execute("UPDATE marmot_schema SET version=5");

    const group = await sqliteDatabase(connect(file)).groups.open("g");
    expect(await group.history.nodes()).toEqual([
      { tag: "t0", epoch: 1 },
      {
        tag: "t1",
        epoch: 2,
        parentTag: "t0",
        commitDigest: "dd",
        senderLeafIndex: 0,
      },
    ]);
    expect(await group.history.get("t1")).toEqual({
      tag: "t1",
      epoch: 2,
      parentTag: "t0",
      commitDigest: "dd",
      senderLeafIndex: 0,
      snapshot: new Uint8Array([2]),
      commit: new Uint8Array([3]),
      ownCommitStamp: {
        committer: "alice",
        priority: "ordinary",
        consumedProposalRefs: [],
      },
    });
    expect(
      await connection.execute(
        "SELECT name FROM sqlite_master WHERE name LIKE 'marmot_history_%'",
      ),
    ).toEqual([]);
  },
);

it.skipIf(!sqlite)("rejects binary values nested in JSON columns", async () => {
  const database = sqliteDatabase(connect(join(dir, `db${counter++}.sqlite`)));
  const group = await database.groups.open("group");
  await expect(
    group.transaction((tx) =>
      tx.updateGroup({
        removal: { nested: new Uint8Array([1]) } as never,
      }),
    ),
  ).rejects.toThrow(/Binary value/);
  expect(await group.group()).toEqual({});
});

it.skipIf(!sqlite)(
  "upgrades v4 history and resumes the insertion feed across rollback, duplicate writes and reopen",
  async () => {
    const file = join(dir, `feed${counter++}.sqlite`);
    const connection = connect(file);
    const groupId = "alpha";
    const legacy = sqliteDatabase(connection);
    const group = await legacy.groups.open(groupId);
    const message = {
      id: "old",
      kind: 9,
      pubkey: "alice",
      createdAt: 999,
      content: "old",
      tags: [],
    };
    await group.transaction((tx) => tx.messages.put(message));
    // The pre-feed v4 schema contained exactly these messages, and no positions or cursors.
    await connection.execute("DROP TABLE marmot_message_positions");
    await connection.execute("DROP TABLE marmot_message_cursors");
    await removeExpiryColumns(connection);
    await connection.execute("UPDATE marmot_schema SET version=4");
    const migrated = sqliteDatabase(connect(file));
    const feed = migrated.messageFeed;
    expect(
      (await feed.read(groupId, 0)).map(({ message }) => message.id),
    ).toEqual(["old"]);
    const tail = await feed.open(groupId, "consumer");
    const fresh = await migrated.groups.open(groupId);
    await expect(
      fresh.transaction(async (tx) => {
        await tx.messages.put({ ...message, id: "rolled back" });
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    await fresh.transaction(async (tx) => {
      await tx.messages.put(message);
      await tx.messages.put({ ...message, id: "expired", expiresAt: "1" });
      await tx.messages.put({ ...message, id: "late", createdAt: 1 });
    });
    const batch = await feed.read(groupId, tail);
    expect(batch.map(({ message }) => message.id)).toEqual(["late"]);
    await feed.acknowledge(groupId, "consumer", batch[0]!.position);
    const reopened = sqliteDatabase(connect(file));
    const resumed = await reopened.messageFeed.open(groupId, "consumer");
    expect(await reopened.messageFeed.read(groupId, resumed)).toEqual([]);
    await reopened.groups.drop(groupId);
    expect(await reopened.messageFeed.open(groupId, "consumer")).toBe(0);
    expect(await reopened.groups.list?.()).toEqual([]);
  },
);

it.skipIf(!sqlite)(
  "retries schema setup after a transient failure",
  async () => {
    const db = new sqlite!.DatabaseSync(":memory:");
    let busy = true;
    const connection: SQLiteConnection = {
      execute(sql, params = []) {
        if (busy && /^BEGIN IMMEDIATE/.test(sql)) {
          busy = false;
          throw new Error("SQLITE_BUSY: database is locked");
        }
        const statement = db.prepare(sql);
        const args = params as (string | number | null | Uint8Array)[];
        if (/^\s*(SELECT|WITH|PRAGMA)/i.test(sql))
          return statement.all(...args) as Record<string, unknown>[];
        statement.run(...args);
        return [];
      },
    };
    const database = sqliteDatabase(connection);
    await expect(database.account.groups.all()).rejects.toThrow(/BUSY/);
    expect(await database.account.groups.all()).toEqual([]);
    db.close();
  },
);
