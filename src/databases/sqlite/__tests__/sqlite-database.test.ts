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
      if (/^\s*(SELECT|WITH)/i.test(sql))
        return statement.all(...args) as Record<string, unknown>[];
      statement.run(...args);
      return [];
    },
  };
}

let counter = 0;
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
    ).toEqual([{ version: 5 }]);
  },
);

it.skipIf(!sqlite)("refuses a newer schema version", async () => {
  const connection = connect(join(dir, `newer${counter++}.sqlite`));
  await connection.execute(
    "CREATE TABLE marmot_schema (version INTEGER NOT NULL)",
  );
  await connection.execute("INSERT INTO marmot_schema VALUES (6)");
  const group = await sqliteDatabase(connection).groups.open("group");
  await expect(group.group()).rejects.toThrow(/schema version 6/);
});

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
