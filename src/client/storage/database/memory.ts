/** @module @category Storage */
import {
  applyGroupUpdate,
  compareExpiry,
  historyNodeOf,
  selectMessages,
} from "./query.js";
import type {
  AccountReader,
  AccountTransaction,
  BackfillRow,
  DeliveryRow,
  DisbandCandidateRow,
  EffectRow,
  GroupReader,
  GroupRecord,
  GroupRow,
  GroupTransaction,
  HistoryRow,
  IntentRow,
  InviteRow,
  KeyPackageRow,
  MarmotAccountDatabase,
  MediaSecretRefRow,
  MediaSecretRow,
  MarmotDatabase,
  MarmotGroupDatabase,
  MarmotGroupDatabases,
  MessageRow,
  PublicationRow,
  WrapperRow,
} from "./types.js";

type Tables = Record<string, Map<string, unknown>>;

/** Deep-copies a row so callers never share objects or buffers with the store. */
const copy = <T>(value: T): T => structuredClone(value);

/**
 * Serializes transactions and gives each one a copy-on-write view of the
 * committed tables, swapped in only when the callback succeeds.
 */
class MemoryStore {
  committed: Tables;
  #queue: Promise<unknown> = Promise.resolve();
  closed = false;

  constructor(readonly names: readonly string[]) {
    this.committed = MemoryStore.empty(names);
  }

  static empty(names: readonly string[]): Tables {
    return Object.fromEntries(names.map((name) => [name, new Map()]));
  }

  run<T>(
    fn: (
      tables: Tables,
      write: (table: string) => Map<string, unknown>,
    ) => Promise<T>,
  ): Promise<T> {
    const task = this.#queue.then(async () => {
      if (this.closed) throw new Error("Database is closed");
      const working: Tables = { ...this.committed };
      const copied = new Set<string>();
      const write = (table: string) => {
        if (!copied.has(table)) {
          working[table] = new Map(working[table]);
          copied.add(table);
        }
        return working[table]!;
      };
      const result = await fn(working, write);
      this.committed = working;
      return result;
    });
    this.#queue = task.catch(() => undefined);
    return task;
  }
}

const rows = <T>(tables: Tables, table: string): T[] =>
  [...tables[table]!.values()].map((row) => copy(row as T));
const get = <T>(tables: Tables, table: string, key: string): T | undefined => {
  const row = tables[table]!.get(key) as T | undefined;
  return row === undefined ? undefined : copy(row);
};
const byKey =
  <T>(key: (row: T) => string) =>
  (a: T, b: T) =>
    key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;

// ---------------------------------------------------------------------------
// Group database
// ---------------------------------------------------------------------------

const GROUP_TABLES = [
  "group",
  "publication",
  "history",
  "disbandCandidates",
  "wrappers",
  "effects",
  "backfill",
  "messages",
  "deliveries",
  "messagesExpiry",
  "messageRetention",
  "deliveriesExpiry",
  "mediaSecrets",
  "mediaSecretRefs",
] as const;

function groupReader(tables: () => Tables): GroupReader {
  function expiry<Row>(table: string) {
    const deadlines = () => tables()[`${table}Expiry`]! as Map<string, string>;
    return {
      due: async (now: string) => {
        const result: Row[] = [];
        for (const [id, deadline] of deadlines())
          if (compareExpiry(deadline, now) <= 0)
            result.push(get<Row>(tables(), table, id)!);
        return result;
      },
      nextExpiry: async () => {
        let first: string | undefined;
        for (const deadline of deadlines().values())
          if (first === undefined || compareExpiry(deadline, first) < 0)
            first = deadline;
        return first;
      },
    };
  }
  const deliveries = () => rows<DeliveryRow>(tables(), "deliveries");
  const byId = byKey<DeliveryRow>((row) => row.id);
  const refs = () => rows<MediaSecretRefRow>(tables(), "mediaSecretRefs");
  const byRefId = byKey<MediaSecretRefRow>((row) => row.id);
  return {
    group: async () => get<GroupRecord>(tables(), "group", "group") ?? {},
    publication: async () =>
      get<PublicationRow>(tables(), "publication", "publication"),
    history: {
      nodes: async () =>
        rows<HistoryRow>(tables(), "history")
          .map(historyNodeOf)
          .sort(byKey((row) => row.tag)),
      get: async (tag) => get<HistoryRow>(tables(), "history", tag),
      all: async () =>
        rows<HistoryRow>(tables(), "history").sort(byKey((row) => row.tag)),
    },
    disbandCandidates: {
      all: async () =>
        rows<DisbandCandidateRow>(tables(), "disbandCandidates").sort(
          byKey((row) => row.commitDigest),
        ),
    },
    wrappers: {
      getSyncPairs: async (since, until) =>
        rows<WrapperRow>(tables(), "wrappers").flatMap(({ id, created_at }) =>
          created_at !== undefined && created_at >= since && created_at <= until
            ? [{ id, created_at }]
            : [],
        ),
      all: async () =>
        rows<WrapperRow>(tables(), "wrappers").sort(byKey((row) => row.id)),
      get: async (id) => get<WrapperRow>(tables(), "wrappers", id),
    },
    effects: {
      all: async () =>
        rows<EffectRow>(tables(), "effects").sort(byKey((row) => row.digest)),
      get: async (digest) => get<EffectRow>(tables(), "effects", digest),
      byState: async (state) =>
        rows<EffectRow>(tables(), "effects")
          .filter((row) => row.state === state)
          .sort(byKey((row) => row.digest)),
    },
    backfill: {
      all: async () =>
        rows<BackfillRow>(tables(), "backfill").sort(byKey((row) => row.relay)),
      get: async (relay) => get<BackfillRow>(tables(), "backfill", relay),
    },
    messageRetention: {
      get: async (id) => get<string | null>(tables(), "messageRetention", id),
    },
    messages: {
      ...expiry<MessageRow>("messages"),
      all: async () =>
        rows<MessageRow>(tables(), "messages").sort(byKey((row) => row.id)),
      get: async (id) => get<MessageRow>(tables(), "messages", id),
      query: async (filter) =>
        selectMessages(rows<MessageRow>(tables(), "messages"), filter),
    },
    deliveries: {
      ...expiry<DeliveryRow>("deliveries"),
      all: async () => deliveries().sort(byId),
      byRumor: async (rumorId) =>
        deliveries()
          .filter((row) => row.rumorId === rumorId)
          .sort(byId),
      countByRumor: async (rumorId) =>
        deliveries().filter(
          (row) => row.rumorId === rumorId && row.witness === undefined,
        ).length,
      withWitness: async () =>
        deliveries()
          .filter((row) => row.witness !== undefined)
          .sort(byId),
      withEvidence: async () =>
        deliveries()
          .filter((row) => row.evidence !== undefined)
          .sort(byId),
    },
    mediaSecrets: {
      get: async (componentId, stateTag) =>
        get<MediaSecretRow>(
          tables(),
          "mediaSecrets",
          `${componentId}:${stateTag}`,
        ),
      list: async () =>
        rows<MediaSecretRow>(tables(), "mediaSecrets")
          .map(({ secret, ...info }) => {
            secret.fill(0);
            return info;
          })
          .sort(byKey((row) => row.id)),
    },
    mediaSecretRefs: {
      all: async () => refs().sort(byRefId),
      byRumor: async (rumorId) =>
        refs()
          .filter((row) => row.rumorId === rumorId)
          .sort(byRefId),
      countByState: async (stateTag) =>
        refs().filter((row) => row.stateTag === stateTag).length,
      byCiphertext: async (hash) =>
        refs()
          .filter((row) => row.ciphertextSha256 === hash)
          .sort(byRefId),
    },
  };
}

class MemoryGroupDatabase implements MarmotGroupDatabase {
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

  constructor(readonly store: MemoryStore) {
    const reader = groupReader(() => store.committed);
    this.group = reader.group;
    this.publication = reader.publication;
    this.history = reader.history;
    this.disbandCandidates = reader.disbandCandidates;
    this.wrappers = reader.wrappers;
    this.effects = reader.effects;
    this.backfill = reader.backfill;
    this.messages = reader.messages;
    this.messageRetention = reader.messageRetention;
    this.deliveries = reader.deliveries;
    this.mediaSecrets = reader.mediaSecrets;
    this.mediaSecretRefs = reader.mediaSecretRefs;
  }

  transaction<T>(fn: (tx: GroupTransaction) => Promise<T>): Promise<T> {
    return this.store.run((tables, write) => {
      const reader = groupReader(() => tables);
      const put = (table: string, key: string, row: unknown) => {
        write(table).set(key, copy(row));
      };
      const remove = (table: string, key: string) => {
        write(table).delete(key);
      };
      function expiringWrites<Row extends MessageRow | DeliveryRow>(
        table: string,
      ) {
        const index = `${table}Expiry`;
        return {
          put: async (row: Row) => {
            put(table, row.id, row);
            if (row.expiresAt === undefined) remove(index, row.id);
            else put(index, row.id, row.expiresAt);
          },
          delete: async (id: string) => {
            remove(table, id);
            remove(index, id);
          },
        };
      }
      const tx: GroupTransaction = {
        ...reader,
        clear: async () => {
          for (const table of GROUP_TABLES) write(table).clear();
        },
        updateGroup: async (update) => {
          const current =
            (tables.group!.get("group") as GroupRecord | undefined) ?? {};
          const next = applyGroupUpdate(current, update);
          // A record with every field cleared is no record at all.
          if (Object.keys(next).length) put("group", "group", next);
          else remove("group", "group");
        },
        setPublication: async (row) => {
          if (row) put("publication", "publication", row);
          else remove("publication", "publication");
        },
        history: {
          ...reader.history,
          put: async (row) => put("history", row.tag, row),
          delete: async (tag) => remove("history", tag),
        },
        disbandCandidates: {
          ...reader.disbandCandidates,
          put: async (row) => put("disbandCandidates", row.commitDigest, row),
          clear: async () => write("disbandCandidates").clear(),
        },
        wrappers: {
          ...reader.wrappers,
          put: async (row) => put("wrappers", row.id, row),
          deleteBelow: async (floor, except = []) => {
            const keep = new Set(except);
            const table = write("wrappers");
            for (const [id, row] of table)
              if ((row as WrapperRow).epoch < floor && !keep.has(id))
                table.delete(id);
          },
        },
        effects: {
          ...reader.effects,
          put: async (row) => put("effects", row.digest, row),
          delete: async (digest) => remove("effects", digest),
        },
        backfill: {
          ...reader.backfill,
          put: async (row) => put("backfill", row.relay, row),
          delete: async (relay) => remove("backfill", relay),
        },
        messageRetention: {
          ...reader.messageRetention,
          put: async (id, deadline) => {
            if (!tables.messageRetention!.has(id))
              put("messageRetention", id, deadline);
          },
          clear: async () => write("messageRetention").clear(),
        },
        messages: {
          ...reader.messages,
          allForCleanup: reader.messages.all!,
          ...expiringWrites<MessageRow>("messages"),
        },
        deliveries: {
          ...reader.deliveries,
          allForCleanup: reader.deliveries.all!,
          ...expiringWrites<DeliveryRow>("deliveries"),
        },
        mediaSecrets: {
          ...reader.mediaSecrets,
          put: async (row) => put("mediaSecrets", row.id, row),
          delete: async (componentId, stateTag) =>
            remove("mediaSecrets", `${componentId}:${stateTag}`),
        },
        mediaSecretRefs: {
          ...reader.mediaSecretRefs,
          put: async (row) => put("mediaSecretRefs", row.id, row),
          delete: async (id) => remove("mediaSecretRefs", id),
          clear: async () => write("mediaSecretRefs").clear(),
        },
      };
      return fn(tx);
    });
  }

  async close(): Promise<void> {}
}

/** A standalone in-memory {@link MarmotGroupDatabase} (tests and demos). */
export function memoryGroupDatabase(): MarmotGroupDatabase {
  return new MemoryGroupDatabase(new MemoryStore(GROUP_TABLES));
}

/** In-memory {@link MarmotGroupDatabases}. Not durable. */
export class MemoryGroupDatabases implements MarmotGroupDatabases {
  readonly #stores = new Map<string, MemoryStore>();

  async open(groupId: string): Promise<MarmotGroupDatabase> {
    let store = this.#stores.get(groupId);
    if (!store) {
      store = new MemoryStore(GROUP_TABLES);
      this.#stores.set(groupId, store);
    }
    return new MemoryGroupDatabase(store);
  }

  async drop(groupId: string): Promise<void> {
    const store = this.#stores.get(groupId);
    if (store) {
      // Handles still open on a dropped database see it empty and read-only.
      store.closed = true;
      store.committed = MemoryStore.empty(GROUP_TABLES);
    }
    this.#stores.delete(groupId);
  }

  /** Ids of groups that currently have a database (for tests). */
  ids(): string[] {
    return [...this.#stores.keys()];
  }

  async list(): Promise<string[]> {
    return this.ids().sort();
  }
}

// ---------------------------------------------------------------------------
// Account database
// ---------------------------------------------------------------------------

const ACCOUNT_TABLES = ["keyPackages", "invites", "groups", "intents"] as const;

function accountReader(tables: () => Tables): AccountReader {
  const byId = byKey<{ id: string }>((row) => row.id);
  const invites = () => rows<InviteRow>(tables(), "invites");
  return {
    keyPackages: {
      get: async (ref) => get<KeyPackageRow>(tables(), "keyPackages", ref),
      all: async () =>
        rows<KeyPackageRow>(tables(), "keyPackages").sort(
          byKey((row) => row.ref),
        ),
    },
    invites: {
      all: async () => invites().sort(byId),
      get: async (id) => get<InviteRow>(tables(), "invites", id),
      byState: async (state) =>
        invites()
          .filter((row) => row.state === state)
          .sort((a, b) => a.receivedAt - b.receivedAt || byId(a, b)),
      byRumor: async (rumorId) =>
        invites().find((row) => row.rumorId === rumorId),
    },
    groups: {
      get: async (id) => get<GroupRow>(tables(), "groups", id),
      all: async () => rows<GroupRow>(tables(), "groups").sort(byId),
    },
    intents: {
      all: async () => rows<IntentRow>(tables(), "intents").sort(byId),
    },
  };
}

/** In-memory {@link MarmotAccountDatabase}. Not durable. */
export class MemoryAccountDatabase implements MarmotAccountDatabase {
  /** @internal */
  readonly store = new MemoryStore(ACCOUNT_TABLES);
  readonly keyPackages: AccountReader["keyPackages"];
  readonly invites: AccountReader["invites"];
  readonly groups: AccountReader["groups"];
  readonly intents: AccountReader["intents"];

  constructor() {
    const reader = accountReader(() => this.store.committed);
    this.keyPackages = reader.keyPackages;
    this.invites = reader.invites;
    this.groups = reader.groups;
    this.intents = reader.intents;
  }

  transaction<T>(fn: (tx: AccountTransaction) => Promise<T>): Promise<T> {
    return this.store.run((tables, write) => {
      const reader = accountReader(() => tables);
      const put = (table: string, key: string, row: unknown) => {
        write(table).set(key, copy(row));
      };
      const remove = (table: string, key: string) => {
        write(table).delete(key);
      };
      const tx: AccountTransaction = {
        keyPackages: {
          ...reader.keyPackages,
          put: async (row) => put("keyPackages", row.ref, row),
          delete: async (ref) => remove("keyPackages", ref),
        },
        invites: {
          ...reader.invites,
          put: async (row) => put("invites", row.id, row),
          delete: async (id) => remove("invites", id),
        },
        groups: {
          ...reader.groups,
          put: async (row) => put("groups", row.id, row),
          delete: async (id) => remove("groups", id),
        },
        intents: {
          ...reader.intents,
          put: async (row) => put("intents", row.id, row),
          delete: async (id) => remove("intents", id),
        },
      };
      return fn(tx);
    });
  }

  async close(): Promise<void> {}
}

/** A fresh in-memory {@link MarmotDatabase} (tests, demos, ephemeral clients). */
export function memoryDatabase(): MarmotDatabase & {
  account: MemoryAccountDatabase;
  groups: MemoryGroupDatabases;
} {
  return {
    account: new MemoryAccountDatabase(),
    groups: new MemoryGroupDatabases(),
  };
}
