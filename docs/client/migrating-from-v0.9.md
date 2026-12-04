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

### Tagged-JSON tables (opentui SQLite store)

Some v0.9 adapters, such as the opentui example's SQLite store, kept each value as JSON text, with `Uint8Array` written as `{"__u8a__": base64}` and `bigint` as `{"__bigint__": "…"}`. Wrap such a table with `legacyJsonStore()`. Here `connection` is the SQLite connection your v0.10 `sqliteDatabase()` uses:

```typescript
import { Database } from "bun:sqlite";
import { sqliteDatabase } from "@internet-privacy/marmot-ts/databases/sqlite";
import {
  legacyJsonStore,
  legacyKeyValueMessages,
  migrateV09Database,
} from "@internet-privacy/marmot-ts/databases/migrate-v0.9";

const db = new Database(`${profileDir}/state.db`);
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

await migrateV09Database(
  {
    groupStateStore: table("groups"),
    rewindStore: table("rewind"),
    keyPackageStore: table("keypackages"),
    inviteStore: table("invites"),
    messages: legacyKeyValueMessages(table("messages")),
  },
  sqliteDatabase(connection),
);
```

## Reading the report

`migrateV09Database()` resolves to a report with one entry per group:

| `status`    | Meaning                                                                                                                                                                 |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `migrated`  | Everything with a v0.10 home was copied.                                                                                                                                |
| `stateOnly` | The group works, but its fork history was incomplete and was dropped. It continues from its current state; forks that started before the migration cannot be recovered. |
| `skipped`   | The target already holds this group.                                                                                                                                    |
| `failed`    | The group's MLS state could not be read. Nothing of it was written.                                                                                                     |

Each entry lists `warnings` for individual records that could not be converted, and `counts` of the rows that were written. `keyPackages` and `invites` report how many were migrated or skipped.

Things to know about specific records:

- v0.9 stored backfill cursors under a hash of the relay URL. The migration recovers the URL from the group's relays (current and past). A cursor for any other relay is dropped with a warning, which costs one full backfill from that relay; pass `knownRelays` to keep it.
- Delivery evidence that no longer matches the fork history loses its evidence but keeps its row, so the message stays.
- A message v0.9 was still retracting is retracted during the migration.

## Re-running and options

- Groups, key packages and invites already in the target are **skipped**, so you can safely re-run an interrupted migration. If a run is interrupted partway through a group, the client discards that half-written group the next time it opens the database, and the next run migrates it again.
- `overwrite: true` replaces groups and records the target already holds.
- `dryRun: true` converts and validates everything and returns the report without writing.
- `onProgress` is called before each group and before the account records.

Delete the v0.9 stores only once every group reports `migrated` (or `stateOnly`, if you accept losing that group's fork history).
