# Migrating from v0.9

v0.10 replaces the v0.9 key-value stores (`groupStateStore`, `keyPackageStore`, `inviteStore`, `ingestStateStore`, `rewindStore`, `removedMarkerStore`, `lifecycleStore` and `historyFactory`) with one typed [`MarmotDatabase`](/client/storage). `migrateV09Database()` copies an account's v0.9 data into any v0.10 database, so users keep their groups, messages, key packages and invites. Nobody has to re-join a group or re-publish key packages.

```typescript
import { indexedDBDatabase } from "@internet-privacy/marmot-ts/databases/indexeddb";
import { migrateV09Database } from "@internet-privacy/marmot-ts/databases/migrate-v0.9";

const database = indexedDBDatabase({ prefix: `marmot:${pubkey}` });
const report = await migrateV09Database(
  {
    groupStateStore,
    keyPackageStore,
    inviteStore,
    ingestStateStore,
    rewindStore,
    removedMarkerStore,
  },
  database,
);

const client = new MarmotClient({ signer, network, database });
```

Run the migration once per account, **before** any `MarmotClient` opens the target database. It only reads the v0.9 stores and never changes them.

## Passing the v0.9 stores

Pass every store your v0.9 `MarmotClient` was constructed with, and leave out any it did not have. A store only needs `getItem(key)` and `keys()`, so v0.9 `GenericKeyValueStore`s, `localforage` instances and thin wrappers over database tables all work.

If your v0.9 stores were wrapped in v0.9's `EncryptedKeyValueStore`, v0.10 cannot decrypt them on its own. Install v0.9 alongside under an npm alias (for example `"marmot-ts-v09": "npm:@internet-privacy/marmot-ts@0.9"`), wrap each store with its `EncryptedKeyValueStore` and the same key, and pass the wrapped stores.

| Option               | v0.9 source                                                                                                                                                        |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `groupStateStore`    | Required. Also holds disband and removal records when v0.9 had no `lifecycleStore`.                                                                                |
| `lifecycleStore`     | Only if you passed one to v0.9; it defaults to `groupStateStore`, as it did in v0.9.                                                                               |
| `rewindStore`        | Fork history and pending commit publications.                                                                                                                      |
| `ingestStateStore`   | Replay protection, convergence effects, backfill cursors and delivery evidence.                                                                                    |
| `removedMarkerStore` | Removal markers.                                                                                                                                                   |
| `keyPackageStore`    | Key packages, including private keys.                                                                                                                              |
| `inviteStore`        | Received, unread and seen invites.                                                                                                                                 |
| `messages`           | A function that yields each group's stored rumors. `legacyKeyValueMessages(store)` reads a shared `KeyValueRumorHistoryBackend` store keyed `<groupId>:<rumorId>`. |

### localforage (browsers)

If you followed the v0.9 UI-frameworks guide, every account had one `localforage` database with one store per option:

```typescript
import localforage from "localforage";
import {
  legacyKeyValueMessages,
  migrateV09Database,
} from "@internet-privacy/marmot-ts/databases/migrate-v0.9";

const store = (storeName: string) =>
  localforage.createInstance({ name: `marmot-${pubkey}`, storeName });

const report = await migrateV09Database(
  {
    groupStateStore: store("groups"),
    keyPackageStore: store("keyPackages"),
    inviteStore: store("invites"),
    ingestStateStore: store("ingest"),
    rewindStore: store("rewind"),
    removedMarkerStore: store("removed"),
    messages: legacyKeyValueMessages(store("messages")),
  },
  indexedDBDatabase({ prefix: `marmot:${pubkey}` }),
);
```

If your history backend used one store per group, pass `messages` as your own function, for example `async function* (groupId) { … yield rumor; }`.

### Tagged-JSON tables (old OpenTUI example)

Some v0.9 adapters, such as the SQLite store of the old `examples/opentui` app, kept each value as JSON text, with `Uint8Array` written as `{"__u8a__": base64}` and `bigint` as `{"__bigint__": "…"}`. Wrap such a table with `legacyJsonStore()`. The terminal chat app (`marmots-tui`), which replaces that example, doesn't migrate these profiles on startup. To migrate a profile with this layout, close the client, save the snippet as `migrate-v09.ts`, and run `bun migrate-v09.ts /path/to/profile`.

```typescript
import { Database } from "bun:sqlite";
import { sqliteDatabase } from "@internet-privacy/marmot-ts/databases/sqlite";
import {
  legacyJsonStore,
  legacyKeyValueMessages,
  migrateV09Database,
} from "@internet-privacy/marmot-ts/databases/migrate-v0.9";

const profileDir = process.argv[2];
if (!profileDir) throw new Error("Usage: bun migrate-v09.ts /path/to/profile");

const db = new Database(`${profileDir}/state.db`, { create: false });
const table = (name: string) =>
  legacyJsonStore<any>({
    getItem: async (key) =>
      (db.query(`SELECT value FROM "${name}" WHERE key = ?`).get(key) as any)
        ?.value ?? null,
    keys: async () =>
      (db.query(`SELECT key FROM "${name}"`).all() as { key: string }[]).map(
        (row) => row.key,
      ),
  });

try {
  const database = sqliteDatabase({
    execute: (sql, params = []) =>
      db
        .query(sql)
        .all(...(params as (string | number | null | Uint8Array)[])) as Record<
        string,
        unknown
      >[],
  });
  const report = await migrateV09Database(
    {
      groupStateStore: table("groups"),
      rewindStore: table("rewind"),
      keyPackageStore: table("keypackages"),
      inviteStore: table("invites"),
      messages: legacyKeyValueMessages(table("messages")),
    },
    database,
  );
  console.log(JSON.stringify(report, null, 2));
} finally {
  db.close();
}
```

## Reading the report

`migrateV09Database()` resolves to a report with one entry per group:

| `status`    | Meaning                                                                                                                                                                 |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `migrated`  | Everything with a v0.10 home was copied.                                                                                                                                |
| `stateOnly` | The group works, but its fork history was incomplete and was dropped. It continues from its current state; forks that started before the migration cannot be recovered. |
| `skipped`   | The target already holds this group.                                                                                                                                    |
| `failed`    | The group could not be converted or written. Any existing target group data was kept.                                                                                   |

Each entry lists `warnings` for individual records that could not be converted, and `counts` of the rows that were written. `keyPackages` and `invites` report how many were migrated or skipped.

Things to know about specific records:

- v0.9 stored backfill cursors under a hash of the relay URL. The migration recovers the URL from the group's relays (current and past). A cursor for any other relay is dropped with a warning, which costs one full backfill from that relay; pass `knownRelays` to keep it.
- Delivery evidence that no longer matches the fork history loses its evidence but keeps its row, so the message stays.
- A message v0.9 was still retracting is retracted during the migration.

## Re-running and options

- Groups, key packages and invites already in the target are **skipped**, so you can safely re-run an interrupted migration. A group whose transaction committed is kept; a group that didn't commit can be retried.
- Don't run the migration again once a client has used the target. It cannot tell a key package, invite or group the client deleted from one it never copied, and would bring it back. Record that the migration finished (or delete the v0.9 stores) instead of migrating on every start.
- `overwrite: true` replaces groups and records the target already holds. It never replaces a group whose MLS state in the target differs from the source (a client has used it, and replacing it would make the next message reuse a spent key) or that the target marks as left, removed or disbanded; those are reported as `skipped` with a warning. The built-in databases replace each group in one transaction, so a failed overwrite keeps the existing group data. A custom adapter must implement `GroupTransaction.clear()` to overwrite groups; otherwise the migration reports them as failed and leaves them intact.
- `dryRun: true` converts and validates everything and returns the report without writing.
- `onProgress` is called before each group and before the account records.

Delete the v0.9 stores only once every group reports `migrated` (or `stateOnly`, if you accept losing that group's fork history).
