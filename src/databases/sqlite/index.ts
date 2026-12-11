/**
 * SQLite adapter for {@link MarmotDatabase} over any driver that can run a
 * statement and return rows (`node:sqlite`, `bun:sqlite`, `better-sqlite3`,
 * libSQL, SQLCipher). Every group shares one connection: each group's rows
 * carry its id in their primary key, and dropping a group deletes them in one
 * transaction.
 *
 * Scalars are stored in typed columns, MLS objects in BLOB columns and nested
 * records (Nostr events, tags, notifications) in JSON TEXT columns.
 *
 * Values are stored as given (plaintext). Use an encrypted SQLite build
 * (SQLCipher) or an encrypted file system when the threat model requires it.
 *
 * @module @category Storage
 */
import {
  compileMessageFilter,
  currentUnixSecond,
  indexTags,
  matchesMessage,
} from "../../client/storage/database/query.js";
import type {
  AccountReader,
  AccountTransaction,
  BackfillRow,
  CommitPriority,
  DeliveryRow,
  DisbandCandidateRow,
  EffectRow,
  GroupReader,
  GroupRecord,
  GroupRecordUpdate,
  GroupRow,
  GroupTransaction,
  HistoryNodeRow,
  HistoryRow,
  IntentRow,
  InviteRow,
  KeyPackageRow,
  MarmotAccountDatabase,
  MarmotDatabase,
  MarmotGroupDatabase,
  MarmotGroupDatabases,
  MediaSecretRefRow,
  MediaSecretRow,
  MessageRow,
  PublicationRow,
  WrapperRow,
} from "../../client/storage/database/types.js";

/**
 * A SQLite connection. `execute` runs one statement with positional `?`
 * parameters and returns its result rows as plain objects (an empty array for
 * statements without results). Use one connection per account, dedicated to
 * this adapter, so its transactions are not interleaved with other work.
 */
export interface SQLiteConnection {
  execute(
    sql: string,
    params?: readonly unknown[],
  ):
    | readonly Record<string, unknown>[]
    | Promise<readonly Record<string, unknown>[]>;
}

/** Options for {@link sqliteDatabase}. */
export interface SQLiteDatabaseOptions {
  /** Table name prefix; defaults to `marmot_`. Letters, digits and `_` only. */
  tablePrefix?: string;
}

/** Durable positions in the local commit order of retained group messages. */
export interface SQLiteMessageFeed {
  /** Opens at the saved position, or at the current tail for a new consumer. */
  open(groupId: string, cursor?: string): Promise<number>;
  /** Reads at most 64 committed messages after a position, oldest insertion first. */
  read(
    groupId: string,
    after: number,
  ): Promise<{ position: number; message: MessageRow }[]>;
  /** Records the last successfully processed position for a named consumer. */
  acknowledge(groupId: string, cursor: string, position: number): Promise<void>;
}

const SCHEMA_VERSION = 8;

// A pair of digit count and decimal text compares exactly even above int64.
const visibleMessage =
  "(m.expires_at IS NULL OR (length(m.expires_at),m.expires_at) > (?,?))";

type Execute = (
  sql: string,
  params?: readonly unknown[],
) => Promise<readonly Record<string, unknown>[]>;

type Row = Record<string, unknown>;

// ---------------------------------------------------------------------------
// Value codecs
// ---------------------------------------------------------------------------

/** Normalizes a driver BLOB (Buffer, ArrayBuffer, …) to a plain `Uint8Array`. */
function bytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array)
    return new Uint8Array(
      value.buffer,
      value.byteOffset,
      value.byteLength,
    ).slice();
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  throw new Error("SQLite returned a non-binary value");
}

const isNull = (value: unknown): value is null | undefined =>
  value === null || value === undefined;

const optionalBytes = (value: unknown): Uint8Array | undefined =>
  isNull(value) ? undefined : bytes(value);
const optionalString = (value: unknown): string | undefined =>
  isNull(value) ? undefined : String(value);
const optionalNumber = (value: unknown): number | undefined =>
  isNull(value) ? undefined : Number(value);
const optionalBoolean = (value: unknown): boolean | undefined =>
  isNull(value) ? undefined : Number(value) !== 0;

/**
 * Encodes a nested record as JSON. The storage contract keeps binary values in
 * top-level row fields only, so a `Uint8Array` here is a contract violation.
 */
function toJson(value: unknown): string {
  return JSON.stringify(value, function (key, encoded: unknown) {
    // `this[key]` is the raw value, before any `toJSON` (Buffer) ran.
    if ((this as Record<string, unknown>)[key] instanceof Uint8Array)
      throw new Error(
        `Binary value in a nested record${key ? ` (field ${key})` : ""}`,
      );
    return encoded;
  });
}

const fromJson = <T>(text: unknown): T => JSON.parse(String(text)) as T;

const optionalJson = <T>(text: unknown): T | undefined =>
  isNull(text) ? undefined : fromJson<T>(text);
const optionalToJson = (value: unknown): string | null =>
  value === undefined ? null : toJson(value);

/** Sets `key` on `target` only when `value` is defined (optional fields stay absent). */
function assign<T extends object, K extends keyof T>(
  target: T,
  key: K,
  value: T[K] | undefined,
): void {
  if (value !== undefined) target[key] = value;
}

const placeholders = (values: readonly unknown[]) =>
  values.map(() => "?").join(", ");

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

/** Every table this adapter has ever created, for dropping older schemas. */
const ALL_TABLES = [
  "account_meta",
  "key_packages",
  "invites",
  "groups",
  "intents",
  "group_meta",
  "group_records",
  "publications",
  "tree_nodes",
  "history",
  "history_nodes",
  "history_states",
  "disband_candidates",
  "wrappers",
  "effects",
  "backfill",
  "messages",
  "message_tags",
  "message_positions",
  "message_retention",
  "message_cursors",
  "deliveries",
  "media_secrets",
  "media_secret_refs",
];

/** Tables holding per-group rows, keyed by `gid`. */
const GROUP_TABLES = [
  "group_records",
  "publications",
  "history",
  "disband_candidates",
  "wrappers",
  "effects",
  "backfill",
  "messages",
  "message_tags",
  "deliveries",
  "message_retention",
  "media_secrets",
  "media_secret_refs",
];

function schema(p: string): string[] {
  return [
    // Account database
    `CREATE TABLE IF NOT EXISTS ${p}key_packages (
      ref TEXT PRIMARY KEY,
      public_package BLOB NOT NULL,
      private_package BLOB,
      identifier TEXT,
      not_before INTEGER NOT NULL,
      used INTEGER NOT NULL,
      published TEXT NOT NULL,
      relays TEXT,
      consumption_receipts TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS ${p}invites (
      id TEXT PRIMARY KEY,
      state TEXT NOT NULL,
      rumor_id TEXT,
      received_at INTEGER NOT NULL,
      giftwrap TEXT,
      rumor TEXT,
      attempted INTEGER,
      invalid INTEGER
    )`,
    `CREATE INDEX IF NOT EXISTS ${p}invites_state ON ${p}invites (state, received_at, id)`,
    `CREATE INDEX IF NOT EXISTS ${p}invites_rumor ON ${p}invites (rumor_id) WHERE rumor_id IS NOT NULL`,
    `CREATE TABLE IF NOT EXISTS ${p}groups (id TEXT PRIMARY KEY, status TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS ${p}intents (id TEXT PRIMARY KEY, kind TEXT NOT NULL, group_id TEXT NOT NULL)`,
    // Group databases
    `CREATE TABLE IF NOT EXISTS ${p}group_records (
      gid TEXT PRIMARY KEY,
      state BLOB,
      registry_state BLOB,
      adoption_ids TEXT,
      removed INTEGER,
      removal TEXT,
      disband_request TEXT,
      disband_convergence TEXT,
      disband_tombstone TEXT,
      history_root TEXT,
      media_secrets_retired_through_epoch INTEGER,
      media_secrets_backfilled INTEGER
    ) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS ${p}publications (
      gid TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      envelope TEXT NOT NULL,
      pending_kind TEXT NOT NULL,
      parent_state BLOB NOT NULL,
      new_state BLOB NOT NULL,
      commit_message BLOB NOT NULL,
      own_commit_stamp TEXT,
      terminal_evidence TEXT,
      welcome BLOB,
      actor_pubkey TEXT,
      welcome_recipients TEXT,
      relays TEXT NOT NULL,
      acknowledged INTEGER NOT NULL,
      response TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS ${p}history (
      gid TEXT NOT NULL,
      tag TEXT NOT NULL,
      epoch INTEGER NOT NULL,
      parent_tag TEXT,
      commit_digest TEXT,
      sender_leaf_index INTEGER,
      snapshot BLOB NOT NULL,
      commit_message BLOB,
      own_committer TEXT,
      own_priority TEXT,
      own_consumed_refs TEXT,
      PRIMARY KEY (gid, tag)
    )`,
    `CREATE TABLE IF NOT EXISTS ${p}disband_candidates (
      gid TEXT NOT NULL,
      commit_digest TEXT NOT NULL,
      actor_pubkey TEXT NOT NULL,
      source_epoch INTEGER NOT NULL,
      parent_tag TEXT NOT NULL,
      child_tag TEXT NOT NULL,
      commit_message BLOB NOT NULL,
      resulting_state BLOB NOT NULL,
      PRIMARY KEY (gid, commit_digest)
    )`,
    `CREATE TABLE IF NOT EXISTS ${p}wrappers (
      gid TEXT NOT NULL,
      id TEXT NOT NULL,
      epoch INTEGER NOT NULL,
      outcome TEXT NOT NULL,
      created_at INTEGER,
      PRIMARY KEY (gid, id)
    ) WITHOUT ROWID`,
    `CREATE INDEX IF NOT EXISTS ${p}wrappers_sync ON ${p}wrappers (gid, created_at, id)`,
    `CREATE INDEX IF NOT EXISTS ${p}wrappers_epoch ON ${p}wrappers (gid, epoch)`,
    `CREATE TABLE IF NOT EXISTS ${p}effects (
      gid TEXT NOT NULL,
      digest TEXT NOT NULL,
      state TEXT NOT NULL,
      direction TEXT NOT NULL,
      fork_epoch INTEGER,
      producing_epoch INTEGER,
      notifications TEXT NOT NULL,
      PRIMARY KEY (gid, digest)
    ) WITHOUT ROWID`,
    `CREATE INDEX IF NOT EXISTS ${p}effects_state ON ${p}effects (gid, state, digest)`,
    `CREATE TABLE IF NOT EXISTS ${p}backfill (
      gid TEXT NOT NULL,
      relay TEXT NOT NULL,
      cursor INTEGER,
      progress_from INTEGER,
      progress_to INTEGER,
      PRIMARY KEY (gid, relay)
    ) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS ${p}messages (
      gid TEXT NOT NULL,
      expires_at TEXT,
      id TEXT NOT NULL,
      kind INTEGER NOT NULL,
      pubkey TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      content TEXT NOT NULL,
      tags TEXT NOT NULL,
      PRIMARY KEY (gid, id)
    ) WITHOUT ROWID`,
    `CREATE INDEX IF NOT EXISTS ${p}messages_time ON ${p}messages (gid, created_at DESC, id)`,
    `CREATE INDEX IF NOT EXISTS ${p}messages_kind ON ${p}messages (gid, kind, created_at DESC, id)`,
    `CREATE INDEX IF NOT EXISTS ${p}messages_pubkey ON ${p}messages (gid, pubkey, created_at DESC, id)`,
    `CREATE TABLE IF NOT EXISTS ${p}message_positions (
      position INTEGER PRIMARY KEY AUTOINCREMENT, gid TEXT NOT NULL, id TEXT NOT NULL,
      UNIQUE (gid, id)
    )`,
    `CREATE TABLE IF NOT EXISTS ${p}message_retention (
      gid TEXT NOT NULL, rumor_id TEXT NOT NULL, expires_at TEXT,
      PRIMARY KEY (gid, rumor_id)
    ) WITHOUT ROWID`,
    `CREATE INDEX IF NOT EXISTS ${p}message_positions_group ON ${p}message_positions (gid, position)`,
    `CREATE TABLE IF NOT EXISTS ${p}message_cursors (
      gid TEXT NOT NULL, cursor TEXT NOT NULL, position INTEGER NOT NULL,
      PRIMARY KEY (gid, cursor)
    ) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS ${p}message_tags (
      gid TEXT NOT NULL,
      tag TEXT NOT NULL,
      message_id TEXT NOT NULL,
      PRIMARY KEY (gid, tag, message_id)
    ) WITHOUT ROWID`,
    `CREATE INDEX IF NOT EXISTS ${p}message_tags_message ON ${p}message_tags (gid, message_id)`,
    `CREATE TABLE IF NOT EXISTS ${p}deliveries (
      gid TEXT NOT NULL,
      expires_at TEXT,
      witness TEXT,
      id TEXT NOT NULL,
      rumor_id TEXT NOT NULL,
      state_tag TEXT NOT NULL,
      epoch INTEGER NOT NULL,
      transport_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      evidence_envelope TEXT,
      evidence_message BLOB,
      evidence_payload BLOB,
      evidence_commit_digest TEXT,
      PRIMARY KEY (gid, id)
    ) WITHOUT ROWID`,
    `CREATE INDEX IF NOT EXISTS ${p}deliveries_rumor ON ${p}deliveries (gid, rumor_id, id)`,
    `CREATE INDEX IF NOT EXISTS ${p}deliveries_evidence ON ${p}deliveries (gid, id) WHERE evidence_envelope IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS ${p}deliveries_witness ON ${p}deliveries (gid, id) WHERE witness IS NOT NULL`,
    `CREATE TABLE IF NOT EXISTS ${p}media_secrets (
      gid TEXT NOT NULL,
      id TEXT NOT NULL,
      component_id INTEGER NOT NULL,
      state_tag TEXT NOT NULL,
      epoch INTEGER NOT NULL,
      secret BLOB NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (gid, id)
    ) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS ${p}media_secret_refs (
      gid TEXT NOT NULL,
      id TEXT NOT NULL,
      rumor_id TEXT NOT NULL,
      attachment_index INTEGER NOT NULL,
      state_tag TEXT NOT NULL,
      epoch INTEGER NOT NULL,
      component_id INTEGER NOT NULL,
      ciphertext_sha256 TEXT NOT NULL,
      PRIMARY KEY (gid, id)
    ) WITHOUT ROWID`,
    `CREATE INDEX IF NOT EXISTS ${p}media_secret_refs_rumor ON ${p}media_secret_refs (gid, rumor_id, id)`,
    `CREATE INDEX IF NOT EXISTS ${p}media_secret_refs_state ON ${p}media_secret_refs (gid, state_tag)`,
    `CREATE INDEX IF NOT EXISTS ${p}media_secret_refs_ciphertext ON ${p}media_secret_refs (gid, ciphertext_sha256, id)`,
    ...["messages", "deliveries"].map(
      (table) =>
        `CREATE INDEX IF NOT EXISTS ${p}${table}_expiry ON ${p}${table} (gid,length(expires_at),expires_at) WHERE expires_at IS NOT NULL`,
    ),
  ];
}

/** Serializes every statement on one connection; transactions hold the lane. */
class Lane {
  #tail: Promise<unknown> = Promise.resolve();
  #ready: Promise<void> | undefined;

  constructor(
    readonly connection: SQLiteConnection,
    readonly prefix: string,
  ) {}

  readonly execute: Execute = async (sql, params = []) =>
    this.connection.execute(sql, params);

  #init(): Promise<void> {
    const p = this.prefix;
    this.#ready ??= (async () => {
      // Deleted content, including retired media secrets, is overwritten.
      await this.execute("PRAGMA secure_delete = ON");
      await this.execute(
        `CREATE TABLE IF NOT EXISTS ${p}schema (version INTEGER NOT NULL)`,
      );
      const readVersion = async () => {
        const [row] = await this.execute(
          `SELECT version FROM ${p}schema LIMIT 1`,
        );
        const version = row ? Number(row.version) : undefined;
        if (version !== undefined && version > SCHEMA_VERSION)
          throw new Error(
            `Unsupported Marmot SQLite schema version ${version}`,
          );
        return version;
      };
      if ((await readVersion()) !== SCHEMA_VERSION) {
        await this.execute("BEGIN IMMEDIATE");
        try {
          // Another connection may have completed the migration while we
          // waited for the write lock. Never apply ALTER TABLE twice.
          const version = await readVersion();
          if (version === SCHEMA_VERSION) {
            await this.execute("COMMIT");
            return;
          }
          if (version === 3)
            await this.execute(
              `ALTER TABLE ${p}wrappers ADD COLUMN created_at INTEGER`,
            );
          else if (version !== undefined && version < 3)
            for (const table of ALL_TABLES)
              await this.execute(`DROP TABLE IF EXISTS ${p}${table}`);
          if (version !== undefined && version >= 3 && version < 7) {
            for (const table of ["messages", "deliveries"])
              await this.execute(
                `ALTER TABLE ${p}${table} ADD COLUMN expires_at TEXT`,
              );
            await this.execute(
              `ALTER TABLE ${p}deliveries ADD COLUMN witness TEXT`,
            );
          }
          if (version !== undefined && version >= 3 && version < 8)
            for (const column of [
              "media_secrets_retired_through_epoch",
              "media_secrets_backfilled",
            ])
              await this.execute(
                `ALTER TABLE ${p}group_records ADD COLUMN ${column} INTEGER`,
              );
          for (const statement of schema(p)) await this.execute(statement);
          // Before v6 a history node and its MLS material were two rows.
          if (version !== undefined && version >= 3 && version < 6)
            await this.#mergeHistoryTables();
          // There were no resumable consumers before v5. Give retained history a
          // stable starting order before any new consumer captures its tail.
          if (version === 3 || version === 4)
            await this.execute(
              `INSERT INTO ${p}message_positions (gid,id) SELECT gid,id FROM ${p}messages ORDER BY gid,created_at,id`,
            );
          await this.execute(`DELETE FROM ${p}schema`);
          await this.execute(`INSERT INTO ${p}schema (version) VALUES (?)`, [
            SCHEMA_VERSION,
          ]);
          await this.execute("COMMIT");
        } catch (error) {
          await this.execute("ROLLBACK");
          throw error;
        }
      }
    })().catch((error) => {
      // Let the next call retry a transient failure (SQLITE_BUSY, I/O).
      this.#ready = undefined;
      throw error;
    });
    return this.#ready;
  }

  /** Joins pre-v6 `history_nodes` and `history_states` rows into `history`. */
  async #mergeHistoryTables(): Promise<void> {
    const p = this.prefix;
    const tables = await this.execute(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (?, ?)`,
      [`${p}history_nodes`, `${p}history_states`],
    );
    if (tables.length === 2)
      // A node without its state row is dropped; the group then fails to
      // load its history instead of degrading.
      await this.execute(
        `INSERT OR IGNORE INTO ${p}history (gid, tag, epoch, parent_tag, commit_digest, sender_leaf_index, snapshot, commit_message, own_committer, own_priority, own_consumed_refs)
         SELECT n.gid, n.tag, n.epoch, n.parent_tag, n.commit_digest, n.sender_leaf_index, s.snapshot, s.commit_message, s.own_committer, s.own_priority, s.own_consumed_refs
         FROM ${p}history_nodes n JOIN ${p}history_states s ON s.gid = n.gid AND s.tag = n.tag`,
      );
    await this.execute(`DROP TABLE IF EXISTS ${p}history_nodes`);
    await this.execute(`DROP TABLE IF EXISTS ${p}history_states`);
  }

  /** Runs `work` alone on the connection, optionally inside a transaction. */
  run<T>(write: boolean, work: (execute: Execute) => Promise<T>): Promise<T> {
    const task = this.#tail.then(async () => {
      await this.#init();
      if (!write) return work(this.execute);
      await this.execute("BEGIN IMMEDIATE");
      try {
        const result = await work(this.execute);
        await this.execute("COMMIT");
        return result;
      } catch (error) {
        await this.execute("ROLLBACK");
        throw error;
      }
    });
    this.#tail = task.catch(() => undefined);
    return task;
  }
}

// ---------------------------------------------------------------------------
// Group database
// ---------------------------------------------------------------------------

type GroupFieldKind = "bytes" | "boolean" | "string" | "number" | "json";

/** How each {@link GroupRecord} field maps to a `group_records` column. */
const GROUP_FIELDS: {
  [K in keyof Required<GroupRecord>]: {
    column: string;
    kind: GroupFieldKind;
  };
} = {
  state: { column: "state", kind: "bytes" },
  registryState: { column: "registry_state", kind: "bytes" },
  adoptionIds: { column: "adoption_ids", kind: "json" },
  removed: { column: "removed", kind: "boolean" },
  removal: { column: "removal", kind: "json" },
  disbandRequest: { column: "disband_request", kind: "json" },
  disbandConvergence: { column: "disband_convergence", kind: "json" },
  disbandTombstone: { column: "disband_tombstone", kind: "json" },
  historyRoot: { column: "history_root", kind: "string" },
  mediaSecretsRetiredThroughEpoch: {
    column: "media_secrets_retired_through_epoch",
    kind: "number",
  },
  mediaSecretsBackfilled: {
    column: "media_secrets_backfilled",
    kind: "boolean",
  },
};

function groupRecordFromRow(row: Row): GroupRecord {
  const record: Record<string, unknown> = {};
  for (const [field, { column, kind }] of Object.entries(GROUP_FIELDS)) {
    const value = row[column];
    if (isNull(value)) continue;
    record[field] =
      kind === "bytes"
        ? bytes(value)
        : kind === "boolean"
          ? Number(value) !== 0
          : kind === "string"
            ? String(value)
            : kind === "number"
              ? Number(value)
              : fromJson(value);
  }
  return record as GroupRecord;
}

/** SQL condition that holds when every group record column is NULL. */
const EMPTY_GROUP_RECORD = Object.values(GROUP_FIELDS)
  .map(({ column }) => `${column} IS NULL`)
  .join(" AND ");

function groupFieldToColumn(kind: GroupFieldKind, value: unknown): unknown {
  if (value === null) return null;
  if (kind === "boolean") return value ? 1 : 0;
  if (kind === "json") return toJson(value);
  return value;
}

function historyNodeFromRow(row: Row): HistoryNodeRow {
  const node: HistoryNodeRow = {
    tag: String(row.tag),
    epoch: Number(row.epoch),
  };
  assign(node, "parentTag", optionalString(row.parent_tag));
  assign(node, "commitDigest", optionalString(row.commit_digest));
  assign(node, "senderLeafIndex", optionalNumber(row.sender_leaf_index));
  return node;
}

function historyFromRow(row: Row): HistoryRow {
  const history: HistoryRow = {
    ...historyNodeFromRow(row),
    snapshot: bytes(row.snapshot),
  };
  assign(history, "commit", optionalBytes(row.commit_message));
  if (!isNull(row.own_committer))
    history.ownCommitStamp = {
      committer: String(row.own_committer),
      priority: String(row.own_priority) as CommitPriority,
      consumedProposalRefs: fromJson(row.own_consumed_refs),
    };
  return history;
}

function disbandCandidateFromRow(row: Row): DisbandCandidateRow {
  return {
    commitDigest: String(row.commit_digest),
    actorPubkey: String(row.actor_pubkey),
    sourceEpoch: Number(row.source_epoch),
    parentTag: String(row.parent_tag),
    childTag: String(row.child_tag),
    commitMessage: bytes(row.commit_message),
    resultingState: bytes(row.resulting_state),
  };
}

function publicationFromRow(row: Row): PublicationRow {
  const publication: PublicationRow = {
    kind: String(row.kind) as PublicationRow["kind"],
    envelope: fromJson(row.envelope),
    pendingKind: String(row.pending_kind) as PublicationRow["pendingKind"],
    parentState: bytes(row.parent_state),
    newState: bytes(row.new_state),
    commitMessage: bytes(row.commit_message),
    relays: fromJson(row.relays),
    acknowledged: Number(row.acknowledged) !== 0,
  };
  assign(publication, "ownCommitStamp", optionalJson(row.own_commit_stamp));
  assign(publication, "terminalEvidence", optionalJson(row.terminal_evidence));
  assign(publication, "welcome", optionalBytes(row.welcome));
  assign(publication, "actorPubkey", optionalString(row.actor_pubkey));
  assign(
    publication,
    "welcomeRecipients",
    optionalJson(row.welcome_recipients),
  );
  assign(publication, "response", optionalJson(row.response));
  return publication;
}

function effectFromRow(row: Row): EffectRow {
  const effect: EffectRow = {
    digest: String(row.digest),
    state: String(row.state) as EffectRow["state"],
    direction: String(row.direction) as EffectRow["direction"],
    notifications: fromJson(row.notifications),
  };
  assign(effect, "forkEpoch", optionalNumber(row.fork_epoch));
  assign(effect, "producingEpoch", optionalNumber(row.producing_epoch));
  return effect;
}

function backfillFromRow(row: Row): BackfillRow {
  const backfill: BackfillRow = { relay: String(row.relay) };
  assign(backfill, "cursor", optionalNumber(row.cursor));
  if (!isNull(row.progress_from) && !isNull(row.progress_to))
    backfill.progress = {
      from: Number(row.progress_from),
      to: Number(row.progress_to),
    };
  return backfill;
}

function messageFromRow(row: Row): MessageRow {
  return {
    ...(!isNull(row.expires_at) && { expiresAt: String(row.expires_at) }),
    id: String(row.id),
    kind: Number(row.kind),
    pubkey: String(row.pubkey),
    createdAt: Number(row.created_at),
    content: String(row.content),
    tags: fromJson(row.tags),
  };
}

function deliveryFromRow(row: Row): DeliveryRow {
  const delivery: DeliveryRow = {
    ...(!isNull(row.expires_at) && { expiresAt: String(row.expires_at) }),
    id: String(row.id),
    rumorId: String(row.rumor_id),
    stateTag: String(row.state_tag),
    epoch: Number(row.epoch),
    transportId: String(row.transport_id),
    createdAt: Number(row.created_at),
  };
  if (!isNull(row.witness)) delivery.witness = fromJson(row.witness);
  if (!isNull(row.evidence_envelope)) {
    delivery.evidence = {
      envelope: fromJson(row.evidence_envelope),
      message: bytes(row.evidence_message),
      payload: bytes(row.evidence_payload),
    };
    assign(
      delivery.evidence,
      "commitDigest",
      optionalString(row.evidence_commit_digest),
    );
  }
  return delivery;
}

function mediaSecretFromRow(row: Row): MediaSecretRow {
  return {
    id: String(row.id),
    componentId: Number(row.component_id),
    stateTag: String(row.state_tag),
    epoch: Number(row.epoch),
    secret: bytes(row.secret),
    createdAt: Number(row.created_at),
  };
}

function mediaSecretRefFromRow(row: Row): MediaSecretRefRow {
  return {
    id: String(row.id),
    rumorId: String(row.rumor_id),
    attachmentIndex: Number(row.attachment_index),
    stateTag: String(row.state_tag),
    epoch: Number(row.epoch),
    componentId: Number(row.component_id),
    ciphertextSha256: String(row.ciphertext_sha256),
  };
}

function groupReader(p: string, gid: string, execute: Execute): GroupReader {
  const one = async (sql: string, params: unknown[]) =>
    (await execute(sql, params))[0];
  function expiry<T>(table: string, decode: (row: Row) => T) {
    const from = `FROM ${p}${table} WHERE gid=? AND expires_at IS NOT NULL`;
    return {
      due: async (now: string) =>
        (
          await execute(
            `SELECT * ${from} AND (length(expires_at),expires_at) <= (?,?)`,
            [gid, now.length, now],
          )
        ).map(decode),
      nextExpiry: async () =>
        optionalString(
          (
            await one(
              `SELECT expires_at ${from} ORDER BY length(expires_at),expires_at LIMIT 1`,
              [gid],
            )
          )?.expires_at,
        ),
    };
  }
  return {
    group: async () => {
      const row = await one(`SELECT * FROM ${p}group_records WHERE gid = ?`, [
        gid,
      ]);
      return row ? groupRecordFromRow(row) : {};
    },
    publication: async () => {
      const row = await one(`SELECT * FROM ${p}publications WHERE gid = ?`, [
        gid,
      ]);
      return row ? publicationFromRow(row) : undefined;
    },
    history: {
      nodes: async () =>
        (
          await execute(
            `SELECT tag, epoch, parent_tag, commit_digest, sender_leaf_index FROM ${p}history WHERE gid = ? ORDER BY tag`,
            [gid],
          )
        ).map(historyNodeFromRow),
      get: async (tag) => {
        const row = await one(
          `SELECT * FROM ${p}history WHERE gid = ? AND tag = ?`,
          [gid, tag],
        );
        return row ? historyFromRow(row) : undefined;
      },
      all: async () =>
        (
          await execute(
            `SELECT * FROM ${p}history WHERE gid = ? ORDER BY tag`,
            [gid],
          )
        ).map(historyFromRow),
    },
    disbandCandidates: {
      all: async () =>
        (
          await execute(
            `SELECT * FROM ${p}disband_candidates WHERE gid = ? ORDER BY commit_digest`,
            [gid],
          )
        ).map(disbandCandidateFromRow),
    },
    wrappers: {
      getSyncPairs: async (since, until) =>
        (
          await execute(
            `SELECT id, created_at FROM ${p}wrappers WHERE gid = ? AND created_at BETWEEN ? AND ?`,
            [gid, since, until],
          )
        ).map((row) => ({
          id: String(row.id),
          created_at: Number(row.created_at),
        })),
      all: async () =>
        (
          await execute(
            `SELECT * FROM ${p}wrappers WHERE gid = ? ORDER BY id`,
            [gid],
          )
        ).map((row): WrapperRow => ({
          id: String(row.id),
          epoch: Number(row.epoch),
          ...(row.created_at != null && { created_at: Number(row.created_at) }),
          outcome: String(row.outcome) as WrapperRow["outcome"],
        })),
      get: async (id) => {
        const row = await one(
          `SELECT epoch, outcome, created_at FROM ${p}wrappers WHERE gid = ? AND id = ?`,
          [gid, id],
        );
        return row
          ? {
              id,
              epoch: Number(row.epoch),
              ...(row.created_at != null && {
                created_at: Number(row.created_at),
              }),
              outcome: String(row.outcome) as WrapperRow["outcome"],
            }
          : undefined;
      },
    },
    effects: {
      all: async () =>
        (
          await execute(
            `SELECT * FROM ${p}effects WHERE gid = ? ORDER BY digest`,
            [gid],
          )
        ).map(effectFromRow),
      get: async (digest) => {
        const row = await one(
          `SELECT * FROM ${p}effects WHERE gid = ? AND digest = ?`,
          [gid, digest],
        );
        return row ? effectFromRow(row) : undefined;
      },
      byState: async (state) =>
        (
          await execute(
            `SELECT * FROM ${p}effects WHERE gid = ? AND state = ? ORDER BY digest`,
            [gid, state],
          )
        ).map(effectFromRow),
    },
    backfill: {
      all: async () =>
        (
          await execute(
            `SELECT * FROM ${p}backfill WHERE gid = ? ORDER BY relay`,
            [gid],
          )
        ).map(backfillFromRow),
      get: async (relay) => {
        const row = await one(
          `SELECT * FROM ${p}backfill WHERE gid = ? AND relay = ?`,
          [gid, relay],
        );
        return row ? backfillFromRow(row) : undefined;
      },
    },
    messageRetention: {
      get: async (id) => {
        const row = await one(
          `SELECT expires_at FROM ${p}message_retention WHERE gid=? AND rumor_id=?`,
          [gid, id],
        );
        return row ? (optionalString(row.expires_at) ?? null) : undefined;
      },
    },
    messages: {
      ...expiry("messages", messageFromRow),
      all: async () =>
        (
          await execute(
            `SELECT * FROM ${p}messages WHERE gid = ? ORDER BY id`,
            [gid],
          )
        ).map(messageFromRow),
      get: async (id) => {
        const row = await one(
          `SELECT * FROM ${p}messages WHERE gid = ? AND id = ?`,
          [gid, id],
        );
        return row ? messageFromRow(row) : undefined;
      },
      query: async (filter) => {
        const plan = compileMessageFilter(filter);
        if (!plan.possible) return [];
        const now = currentUnixSecond();
        const where = ["m.gid = ?", visibleMessage];
        const params: unknown[] = [gid, now.length, now];
        const list = (column: string, values: readonly unknown[]) => {
          where.push(`${column} IN (${placeholders(values)})`);
          params.push(...values);
        };
        if (plan.ids) list("m.id", plan.ids);
        if (plan.kinds) list("m.kind", plan.kinds);
        if (plan.authors) list("m.pubkey", plan.authors);
        if (plan.since !== undefined) {
          where.push("m.created_at >= ?");
          params.push(plan.since);
        }
        if (plan.until !== undefined) {
          where.push("m.created_at <= ?");
          params.push(plan.until);
        }
        for (const alternatives of [
          ...plan.allTags.map((key) => [key]),
          ...plan.anyTags,
        ]) {
          where.push(
            `EXISTS (SELECT 1 FROM ${p}message_tags t WHERE t.gid = m.gid AND t.message_id = m.id AND t.tag IN (${placeholders(alternatives)}))`,
          );
          params.push(...alternatives);
        }
        let sql = `SELECT m.* FROM ${p}messages m WHERE ${where.join(" AND ")} ORDER BY m.created_at DESC, m.id ASC`;
        // SQLite's LOWER() folds ASCII only, so search is matched in JS.
        if (plan.limit !== undefined && plan.search === undefined) {
          sql += " LIMIT ?";
          params.push(plan.limit);
        }
        let rows = (await execute(sql, params)).map(messageFromRow);
        if (plan.search !== undefined) {
          rows = rows.filter((row) => matchesMessage(row, plan));
          if (plan.limit !== undefined) rows = rows.slice(0, plan.limit);
        }
        return rows;
      },
    },
    deliveries: {
      ...expiry("deliveries", deliveryFromRow),
      all: async () =>
        (
          await execute(
            `SELECT * FROM ${p}deliveries WHERE gid = ? ORDER BY id`,
            [gid],
          )
        ).map(deliveryFromRow),
      byRumor: async (rumorId) =>
        (
          await execute(
            `SELECT * FROM ${p}deliveries WHERE gid = ? AND rumor_id = ? ORDER BY id`,
            [gid, rumorId],
          )
        ).map(deliveryFromRow),
      countByRumor: async (rumorId) => {
        const row = await one(
          `SELECT COUNT(*) AS n FROM ${p}deliveries WHERE gid = ? AND rumor_id = ? AND witness IS NULL`,
          [gid, rumorId],
        );
        return Number(row?.n ?? 0);
      },
      withEvidence: async () =>
        (
          await execute(
            `SELECT * FROM ${p}deliveries WHERE gid = ? AND evidence_envelope IS NOT NULL ORDER BY id`,
            [gid],
          )
        ).map(deliveryFromRow),
      withWitness: async () =>
        (
          await execute(
            `SELECT * FROM ${p}deliveries WHERE gid = ? AND witness IS NOT NULL ORDER BY id`,
            [gid],
          )
        ).map(deliveryFromRow),
    },
    mediaSecrets: {
      get: async (componentId, stateTag) => {
        const row = await one(
          `SELECT * FROM ${p}media_secrets WHERE gid = ? AND id = ?`,
          [gid, `${componentId}:${stateTag}`],
        );
        return row ? mediaSecretFromRow(row) : undefined;
      },
      list: async () =>
        (
          await execute(
            `SELECT id, component_id, state_tag, epoch, created_at FROM ${p}media_secrets WHERE gid = ? ORDER BY id`,
            [gid],
          )
        ).map((row) => ({
          id: String(row.id),
          componentId: Number(row.component_id),
          stateTag: String(row.state_tag),
          epoch: Number(row.epoch),
          createdAt: Number(row.created_at),
        })),
    },
    mediaSecretRefs: {
      all: async () =>
        (
          await execute(
            `SELECT * FROM ${p}media_secret_refs WHERE gid = ? ORDER BY id`,
            [gid],
          )
        ).map(mediaSecretRefFromRow),
      byRumor: async (rumorId) =>
        (
          await execute(
            `SELECT * FROM ${p}media_secret_refs WHERE gid = ? AND rumor_id = ? ORDER BY id`,
            [gid, rumorId],
          )
        ).map(mediaSecretRefFromRow),
      countByState: async (stateTag) =>
        Number(
          (
            await one(
              `SELECT COUNT(*) AS n FROM ${p}media_secret_refs WHERE gid = ? AND state_tag = ?`,
              [gid, stateTag],
            )
          )?.n ?? 0,
        ),
      byCiphertext: async (hash) =>
        (
          await execute(
            `SELECT * FROM ${p}media_secret_refs WHERE gid = ? AND ciphertext_sha256 = ? ORDER BY id`,
            [gid, hash],
          )
        ).map(mediaSecretRefFromRow),
    },
  };
}

async function clearGroup(p: string, gid: string, execute: Execute) {
  for (const table of [...GROUP_TABLES, "message_positions", "message_cursors"])
    await execute(`DELETE FROM ${p}${table} WHERE gid = ?`, [gid]);
}

function groupTransaction(
  p: string,
  gid: string,
  execute: Execute,
): GroupTransaction {
  const reader = groupReader(p, gid, execute);
  const remove = async (table: string, column: string, key: string) => {
    await execute(`DELETE FROM ${p}${table} WHERE gid = ? AND ${column} = ?`, [
      gid,
      key,
    ]);
  };
  return {
    ...reader,
    clear: () => clearGroup(p, gid, execute),
    updateGroup: async (update: GroupRecordUpdate) => {
      const sets: string[] = [];
      const params: unknown[] = [];
      for (const [field, value] of Object.entries(update)) {
        if (value === undefined) continue;
        const spec = GROUP_FIELDS[field as keyof GroupRecord];
        if (!spec) throw new Error(`Unknown group record field ${field}`);
        sets.push(`${spec.column} = ?`);
        params.push(groupFieldToColumn(spec.kind, value));
      }
      if (!sets.length) return;
      await execute(
        `INSERT OR IGNORE INTO ${p}group_records (gid) VALUES (?)`,
        [gid],
      );
      await execute(
        `UPDATE ${p}group_records SET ${sets.join(", ")} WHERE gid = ?`,
        [...params, gid],
      );
      // A record with every field cleared is no record at all.
      await execute(
        `DELETE FROM ${p}group_records WHERE gid = ? AND ${EMPTY_GROUP_RECORD}`,
        [gid],
      );
    },
    setPublication: async (row) => {
      if (!row) {
        await execute(`DELETE FROM ${p}publications WHERE gid = ?`, [gid]);
        return;
      }
      await execute(
        `INSERT OR REPLACE INTO ${p}publications (gid, kind, envelope, pending_kind, parent_state, new_state, commit_message, own_commit_stamp, terminal_evidence, welcome, actor_pubkey, welcome_recipients, relays, acknowledged, response) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          gid,
          row.kind,
          toJson(row.envelope),
          row.pendingKind,
          row.parentState,
          row.newState,
          row.commitMessage,
          optionalToJson(row.ownCommitStamp),
          optionalToJson(row.terminalEvidence),
          row.welcome ?? null,
          row.actorPubkey ?? null,
          optionalToJson(row.welcomeRecipients),
          toJson(row.relays),
          row.acknowledged ? 1 : 0,
          optionalToJson(row.response),
        ],
      );
    },
    history: {
      ...reader.history,
      put: async (row) => {
        const stamp = row.ownCommitStamp;
        await execute(
          `INSERT OR REPLACE INTO ${p}history (gid, tag, epoch, parent_tag, commit_digest, sender_leaf_index, snapshot, commit_message, own_committer, own_priority, own_consumed_refs) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            gid,
            row.tag,
            row.epoch,
            row.parentTag ?? null,
            row.commitDigest ?? null,
            row.senderLeafIndex ?? null,
            row.snapshot,
            row.commit ?? null,
            stamp?.committer ?? null,
            stamp?.priority ?? null,
            stamp ? toJson(stamp.consumedProposalRefs) : null,
          ],
        );
      },
      delete: (tag) => remove("history", "tag", tag),
    },
    disbandCandidates: {
      ...reader.disbandCandidates,
      put: async (row) => {
        await execute(
          `INSERT OR REPLACE INTO ${p}disband_candidates (gid, commit_digest, actor_pubkey, source_epoch, parent_tag, child_tag, commit_message, resulting_state) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            gid,
            row.commitDigest,
            row.actorPubkey,
            row.sourceEpoch,
            row.parentTag,
            row.childTag,
            row.commitMessage,
            row.resultingState,
          ],
        );
      },
      clear: async () => {
        await execute(`DELETE FROM ${p}disband_candidates WHERE gid = ?`, [
          gid,
        ]);
      },
    },
    wrappers: {
      ...reader.wrappers,
      put: async (row) => {
        await execute(
          `INSERT OR REPLACE INTO ${p}wrappers (gid, id, epoch, outcome, created_at) VALUES (?, ?, ?, ?, ?)`,
          [gid, row.id, row.epoch, row.outcome, row.created_at ?? null],
        );
      },
      deleteBelow: async (floor, except = []) => {
        const keep = except.length
          ? ` AND id NOT IN (${placeholders(except)})`
          : "";
        await execute(
          `DELETE FROM ${p}wrappers WHERE gid = ? AND epoch < ?${keep}`,
          [gid, floor, ...except],
        );
      },
    },
    effects: {
      ...reader.effects,
      put: async (row) => {
        await execute(
          `INSERT OR REPLACE INTO ${p}effects (gid, digest, state, direction, fork_epoch, producing_epoch, notifications) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            gid,
            row.digest,
            row.state,
            row.direction,
            row.forkEpoch ?? null,
            row.producingEpoch ?? null,
            toJson(row.notifications),
          ],
        );
      },
      delete: (digest) => remove("effects", "digest", digest),
    },
    backfill: {
      ...reader.backfill,
      put: async (row) => {
        await execute(
          `INSERT OR REPLACE INTO ${p}backfill (gid, relay, cursor, progress_from, progress_to) VALUES (?, ?, ?, ?, ?)`,
          [
            gid,
            row.relay,
            row.cursor ?? null,
            row.progress?.from ?? null,
            row.progress?.to ?? null,
          ],
        );
      },
      delete: (relay) => remove("backfill", "relay", relay),
    },
    messages: {
      ...reader.messages,
      allForCleanup: reader.messages.all!,
      put: async (row) => {
        await execute(
          `INSERT OR REPLACE INTO ${p}messages (gid, id, kind, pubkey, created_at, content, tags, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            gid,
            row.id,
            row.kind,
            row.pubkey,
            row.createdAt,
            row.content,
            toJson(row.tags),
            row.expiresAt ?? null,
          ],
        );
        await execute(
          `INSERT OR IGNORE INTO ${p}message_positions (gid,id) VALUES (?,?)`,
          [gid, row.id],
        );
        await remove("message_tags", "message_id", row.id);
        for (const tag of indexTags(row.tags))
          await execute(
            `INSERT INTO ${p}message_tags (gid, tag, message_id) VALUES (?, ?, ?)`,
            [gid, tag, row.id],
          );
      },
      delete: async (id) => {
        await remove("messages", "id", id);
        await remove("message_positions", "id", id);
        await remove("message_tags", "message_id", id);
      },
    },
    deliveries: {
      ...reader.deliveries,
      allForCleanup: reader.deliveries.all!,
      put: async (row) => {
        const evidence = row.evidence;
        await execute(
          `INSERT OR REPLACE INTO ${p}deliveries (gid, id, rumor_id, state_tag, epoch, transport_id, created_at, evidence_envelope, evidence_message, evidence_payload, evidence_commit_digest, expires_at, witness) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            gid,
            row.id,
            row.rumorId,
            row.stateTag,
            row.epoch,
            row.transportId,
            row.createdAt,
            evidence ? toJson(evidence.envelope) : null,
            evidence?.message ?? null,
            evidence?.payload ?? null,
            evidence?.commitDigest ?? null,
            row.expiresAt ?? null,
            row.witness ? toJson(row.witness) : null,
          ],
        );
      },
      delete: (id) => remove("deliveries", "id", id),
    },
    messageRetention: {
      ...reader.messageRetention,
      put: async (id, deadline) => {
        await execute(
          `INSERT OR IGNORE INTO ${p}message_retention (gid,rumor_id,expires_at) VALUES (?,?,?)`,
          [gid, id, deadline],
        );
      },
      clear: async () => {
        await execute(`DELETE FROM ${p}message_retention WHERE gid=?`, [gid]);
      },
    },
    mediaSecrets: {
      ...reader.mediaSecrets,
      put: async (row) => {
        await execute(
          `INSERT OR REPLACE INTO ${p}media_secrets (gid, id, component_id, state_tag, epoch, secret, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            gid,
            row.id,
            row.componentId,
            row.stateTag,
            row.epoch,
            row.secret,
            row.createdAt,
          ],
        );
      },
      delete: (componentId, stateTag) =>
        remove("media_secrets", "id", `${componentId}:${stateTag}`),
    },
    mediaSecretRefs: {
      ...reader.mediaSecretRefs,
      put: async (row) => {
        await execute(
          `INSERT OR REPLACE INTO ${p}media_secret_refs (gid, id, rumor_id, attachment_index, state_tag, epoch, component_id, ciphertext_sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            gid,
            row.id,
            row.rumorId,
            row.attachmentIndex,
            row.stateTag,
            row.epoch,
            row.componentId,
            row.ciphertextSha256,
          ],
        );
      },
      delete: (id) => remove("media_secret_refs", "id", id),
      clear: async () => {
        await execute(`DELETE FROM ${p}media_secret_refs WHERE gid = ?`, [gid]);
      },
    },
  };
}

class SQLiteGroupDatabase implements MarmotGroupDatabase {
  readonly group: GroupReader["group"];
  readonly publication: GroupReader["publication"];
  readonly history: GroupReader["history"];
  readonly disbandCandidates: GroupReader["disbandCandidates"];
  readonly wrappers: GroupReader["wrappers"];
  readonly effects: GroupReader["effects"];
  readonly backfill: GroupReader["backfill"];
  readonly messages: GroupReader["messages"];
  readonly messageRetention: GroupReader["messageRetention"];
  readonly deliveries: GroupReader["deliveries"];
  readonly mediaSecrets: GroupReader["mediaSecrets"];
  readonly mediaSecretRefs: GroupReader["mediaSecretRefs"];

  /** Set when the group is dropped: the handle stays readable but rejects writes. */
  dropped = false;

  constructor(
    readonly lane: Lane,
    readonly gid: string,
    readonly onClose: (handle: SQLiteGroupDatabase) => void = () => {},
  ) {
    const read = <T>(fn: (reader: GroupReader) => Promise<T>) =>
      lane.run(false, (execute) => fn(groupReader(lane.prefix, gid, execute)));
    this.group = () => read((r) => r.group());
    this.publication = () => read((r) => r.publication());
    this.history = {
      nodes: () => read((r) => r.history.nodes()),
      get: (tag) => read((r) => r.history.get(tag)),
      all: () => read((r) => r.history.all!()),
    };
    this.disbandCandidates = {
      all: () => read((r) => r.disbandCandidates.all()),
    };
    this.wrappers = {
      getSyncPairs: (since, until) =>
        read((r) => r.wrappers.getSyncPairs!(since, until)),
      all: () => read((r) => r.wrappers.all!()),
      get: (id) => read((r) => r.wrappers.get(id)),
    };
    this.effects = {
      all: () => read((r) => r.effects.all!()),
      get: (digest) => read((r) => r.effects.get(digest)),
      byState: (state) => read((r) => r.effects.byState(state)),
    };
    this.backfill = {
      all: () => read((r) => r.backfill.all!()),
      get: (relay) => read((r) => r.backfill.get(relay)),
    };
    this.messages = {
      due: (now) => read((r) => r.messages.due(now)),
      nextExpiry: () => read((r) => r.messages.nextExpiry()),
      all: () => read((r) => r.messages.all!()),
      get: (id) => read((r) => r.messages.get(id)),
      query: (query) => read((r) => r.messages.query(query)),
    };
    this.messageRetention = {
      get: (id) => read((r) => r.messageRetention.get(id)),
    };
    this.deliveries = {
      due: (now) => read((r) => r.deliveries.due(now)),
      nextExpiry: () => read((r) => r.deliveries.nextExpiry()),
      all: () => read((r) => r.deliveries.all!()),
      byRumor: (id) => read((r) => r.deliveries.byRumor(id)),
      countByRumor: (id) => read((r) => r.deliveries.countByRumor(id)),
      withEvidence: () => read((r) => r.deliveries.withEvidence()),
      withWitness: () => read((r) => r.deliveries.withWitness()),
    };
    this.mediaSecrets = {
      get: (componentId, stateTag) =>
        read((r) => r.mediaSecrets.get(componentId, stateTag)),
      list: () => read((r) => r.mediaSecrets.list()),
    };
    this.mediaSecretRefs = {
      all: () => read((r) => r.mediaSecretRefs.all!()),
      byRumor: (id) => read((r) => r.mediaSecretRefs.byRumor(id)),
      countByState: (tag) => read((r) => r.mediaSecretRefs.countByState(tag)),
      byCiphertext: (hash) => read((r) => r.mediaSecretRefs.byCiphertext(hash)),
    };
  }

  transaction<T>(fn: (tx: GroupTransaction) => Promise<T>): Promise<T> {
    // A write through a handle opened before `drop` would bring the dropped
    // group's rows back.
    if (this.dropped) return Promise.reject(new Error("Database is closed"));
    return this.lane.run(true, async (execute) => {
      if (this.dropped) throw new Error("Database is closed");
      return fn(groupTransaction(this.lane.prefix, this.gid, execute));
    });
  }

  async close(): Promise<void> {
    this.onClose(this);
  }
}

class SQLiteGroupDatabases implements MarmotGroupDatabases {
  readonly #handles = new Map<string, Set<SQLiteGroupDatabase>>();

  constructor(readonly lane: Lane) {}

  list(): Promise<string[]> {
    const p = this.lane.prefix;
    return this.lane.run(false, async (execute) =>
      (
        await execute(
          GROUP_TABLES.map((table) => `SELECT gid FROM ${p}${table}`).join(
            " UNION ",
          ) + " ORDER BY gid",
        )
      ).map((row) => String(row.gid)),
    );
  }

  async open(groupId: string): Promise<MarmotGroupDatabase> {
    const handle = new SQLiteGroupDatabase(this.lane, groupId, (closed) => {
      const handles = this.#handles.get(groupId);
      handles?.delete(closed);
      if (handles?.size === 0) this.#handles.delete(groupId);
    });
    let handles = this.#handles.get(groupId);
    if (!handles) this.#handles.set(groupId, (handles = new Set()));
    handles.add(handle);
    return handle;
  }

  async drop(groupId: string): Promise<void> {
    const handles = [...(this.#handles.get(groupId) ?? [])];
    try {
      await this.lane.run(true, async (execute) => {
        await clearGroup(this.lane.prefix, groupId, execute);
        // Fence old handles before the lane admits the next transaction.
        for (const handle of handles) handle.dropped = true;
      });
    } catch (error) {
      for (const handle of handles) handle.dropped = false;
      throw error;
    }
    for (const handle of handles) this.#handles.get(groupId)?.delete(handle);
    if (this.#handles.get(groupId)?.size === 0) this.#handles.delete(groupId);
  }
}

// ---------------------------------------------------------------------------
// Account database
// ---------------------------------------------------------------------------

function keyPackageFromRow(row: Row): KeyPackageRow {
  const keyPackage: KeyPackageRow = {
    ref: String(row.ref),
    publicPackage: bytes(row.public_package),
    notBefore: Number(row.not_before),
    used: Number(row.used) !== 0,
    published: fromJson(row.published),
    consumptionReceipts: fromJson(row.consumption_receipts),
  };
  assign(keyPackage, "privatePackage", optionalBytes(row.private_package));
  assign(keyPackage, "identifier", optionalString(row.identifier));
  assign(keyPackage, "relays", optionalJson<string[]>(row.relays));
  return keyPackage;
}

function inviteFromRow(row: Row): InviteRow {
  const invite: InviteRow = {
    id: String(row.id),
    state: String(row.state) as InviteRow["state"],
    receivedAt: Number(row.received_at),
  };
  assign(invite, "rumorId", optionalString(row.rumor_id));
  assign(invite, "giftwrap", optionalJson(row.giftwrap));
  assign(invite, "rumor", optionalJson(row.rumor));
  assign(invite, "attempted", optionalBoolean(row.attempted));
  assign(invite, "invalid", optionalBoolean(row.invalid));
  return invite;
}

const groupFromRow = (row: Row): GroupRow => ({
  id: String(row.id),
  status: String(row.status) as GroupRow["status"],
});

const intentFromRow = (row: Row): IntentRow => ({
  id: String(row.id),
  kind: String(row.kind) as IntentRow["kind"],
  groupId: String(row.group_id),
});

const booleanColumn = (value: boolean | undefined) =>
  value === undefined ? null : value ? 1 : 0;

function accountReader(p: string, execute: Execute): AccountReader {
  const one = async (sql: string, params: unknown[]) =>
    (await execute(sql, params))[0];
  return {
    keyPackages: {
      get: async (ref) => {
        const row = await one(`SELECT * FROM ${p}key_packages WHERE ref = ?`, [
          ref,
        ]);
        return row ? keyPackageFromRow(row) : undefined;
      },
      all: async () =>
        (await execute(`SELECT * FROM ${p}key_packages ORDER BY ref`)).map(
          keyPackageFromRow,
        ),
    },
    invites: {
      all: async () =>
        (await execute(`SELECT * FROM ${p}invites ORDER BY id`)).map(
          inviteFromRow,
        ),
      get: async (id) => {
        const row = await one(`SELECT * FROM ${p}invites WHERE id = ?`, [id]);
        return row ? inviteFromRow(row) : undefined;
      },
      byState: async (state) =>
        (
          await execute(
            `SELECT * FROM ${p}invites WHERE state = ? ORDER BY received_at, id`,
            [state],
          )
        ).map(inviteFromRow),
      byRumor: async (rumorId) => {
        const row = await one(
          `SELECT * FROM ${p}invites WHERE rumor_id = ? ORDER BY id LIMIT 1`,
          [rumorId],
        );
        return row ? inviteFromRow(row) : undefined;
      },
    },
    groups: {
      get: async (id) => {
        const row = await one(`SELECT * FROM ${p}groups WHERE id = ?`, [id]);
        return row ? groupFromRow(row) : undefined;
      },
      all: async () =>
        (await execute(`SELECT * FROM ${p}groups ORDER BY id`)).map(
          groupFromRow,
        ),
    },
    intents: {
      all: async () =>
        (await execute(`SELECT * FROM ${p}intents ORDER BY id`)).map(
          intentFromRow,
        ),
    },
  };
}

function accountTransaction(p: string, execute: Execute): AccountTransaction {
  const reader = accountReader(p, execute);
  const remove = async (table: string, column: string, key: string) => {
    await execute(`DELETE FROM ${p}${table} WHERE ${column} = ?`, [key]);
  };
  return {
    keyPackages: {
      ...reader.keyPackages,
      put: async (row) => {
        await execute(
          `INSERT OR REPLACE INTO ${p}key_packages (ref, public_package, private_package, identifier, not_before, used, published, relays, consumption_receipts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            row.ref,
            row.publicPackage,
            row.privatePackage ?? null,
            row.identifier ?? null,
            row.notBefore,
            row.used ? 1 : 0,
            toJson(row.published),
            row.relays ? toJson(row.relays) : null,
            toJson(row.consumptionReceipts),
          ],
        );
      },
      delete: (ref) => remove("key_packages", "ref", ref),
    },
    invites: {
      ...reader.invites,
      put: async (row) => {
        await execute(
          `INSERT OR REPLACE INTO ${p}invites (id, state, rumor_id, received_at, giftwrap, rumor, attempted, invalid) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            row.id,
            row.state,
            row.rumorId ?? null,
            row.receivedAt,
            row.giftwrap ? toJson(row.giftwrap) : null,
            row.rumor ? toJson(row.rumor) : null,
            booleanColumn(row.attempted),
            booleanColumn(row.invalid),
          ],
        );
      },
      delete: (id) => remove("invites", "id", id),
    },
    groups: {
      ...reader.groups,
      put: async (row) => {
        await execute(
          `INSERT OR REPLACE INTO ${p}groups (id, status) VALUES (?, ?)`,
          [row.id, row.status],
        );
      },
      delete: (id) => remove("groups", "id", id),
    },
    intents: {
      ...reader.intents,
      put: async (row) => {
        await execute(
          `INSERT OR REPLACE INTO ${p}intents (id, kind, group_id) VALUES (?, ?, ?)`,
          [row.id, row.kind, row.groupId],
        );
      },
      delete: (id) => remove("intents", "id", id),
    },
  };
}

class SQLiteAccountDatabase implements MarmotAccountDatabase {
  readonly keyPackages: AccountReader["keyPackages"];
  readonly invites: AccountReader["invites"];
  readonly groups: AccountReader["groups"];
  readonly intents: AccountReader["intents"];

  constructor(readonly lane: Lane) {
    const read = <T>(fn: (reader: AccountReader) => Promise<T>) =>
      lane.run(false, (execute) => fn(accountReader(lane.prefix, execute)));
    this.keyPackages = {
      get: (ref) => read((r) => r.keyPackages.get(ref)),
      all: () => read((r) => r.keyPackages.all()),
    };
    this.invites = {
      all: () => read((r) => r.invites.all!()),
      get: (id) => read((r) => r.invites.get(id)),
      byState: (state) => read((r) => r.invites.byState(state)),
      byRumor: (id) => read((r) => r.invites.byRumor(id)),
    };
    this.groups = {
      get: (id) => read((r) => r.groups.get(id)),
      all: () => read((r) => r.groups.all()),
    };
    this.intents = { all: () => read((r) => r.intents.all()) };
  }

  transaction<T>(fn: (tx: AccountTransaction) => Promise<T>): Promise<T> {
    return this.lane.run(true, (execute) =>
      fn(accountTransaction(this.lane.prefix, execute)),
    );
  }

  async close(): Promise<void> {}
}

/** A {@link MarmotDatabase} stored in SQLite through `connection`. */
export function sqliteDatabase(
  connection: SQLiteConnection,
  options: SQLiteDatabaseOptions = {},
): MarmotDatabase & { messageFeed: SQLiteMessageFeed } {
  const prefix = options.tablePrefix ?? "marmot_";
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(prefix))
    throw new Error("Invalid SQLite table prefix");
  const lane = new Lane(connection, prefix);
  return {
    messageFeed: {
      open: (groupId, cursor) =>
        lane.run(cursor !== undefined, async (execute) => {
          if (cursor !== undefined) {
            const [saved] = await execute(
              `SELECT position FROM ${prefix}message_cursors WHERE gid=? AND cursor=?`,
              [groupId, cursor],
            );
            if (saved) return Number(saved.position);
          }
          const [tail] = await execute(
            `SELECT COALESCE(MAX(position),0) AS position FROM ${prefix}message_positions WHERE gid=?`,
            [groupId],
          );
          const position = Number(tail!.position);
          if (cursor !== undefined)
            await execute(
              `INSERT INTO ${prefix}message_cursors (gid,cursor,position) VALUES (?,?,?)`,
              [groupId, cursor, position],
            );
          return position;
        }),
      read: (groupId, after) =>
        lane.run(false, async (execute) => {
          const now = currentUnixSecond();
          return (
            await execute(
              `SELECT p.position,m.* FROM ${prefix}message_positions p
          JOIN ${prefix}messages m ON m.gid=p.gid AND m.id=p.id
          WHERE p.gid=? AND p.position>? AND ${visibleMessage} ORDER BY p.position LIMIT 64`,
              [groupId, after, now.length, now],
            )
          ).map((row) => ({
            position: Number(row.position),
            message: messageFromRow(row),
          }));
        }),
      acknowledge: (groupId, cursor, position) =>
        lane.run(true, async (execute) => {
          await execute(
            `UPDATE ${prefix}message_cursors SET position=MAX(position,?) WHERE gid=? AND cursor=?`,
            [position, groupId, cursor],
          );
        }),
    },
    account: new SQLiteAccountDatabase(lane),
    groups: new SQLiteGroupDatabases(lane),
  };
}
