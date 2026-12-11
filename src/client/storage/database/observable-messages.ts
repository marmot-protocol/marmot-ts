import type { Rumor } from "applesauce-common/helpers/gift-wrap";
import { Subject } from "rxjs";
import { rumorOfRow } from "./message-database.js";
import { isExpired } from "./query.js";
import type {
  GroupTransaction,
  MarmotGroupDatabase,
  MessageRow,
} from "./types.js";

/** Shared, connection-local notifications. Transactions publish only their final changes. */
export interface MessageNotifications {
  inserted: Subject<Rumor>;
  removed: Subject<Rumor>;
  retentionChanged: Subject<Pick<MessageRow, "id" | "expiresAt">>;
  transaction<T>(operation: (tx: GroupTransaction) => Promise<T>): Promise<T>;
  database: MarmotGroupDatabase;
}

const connections = new WeakMap<MarmotGroupDatabase, MessageNotifications>();

/** Wrap once so sessions and rumor adapters observe the same transaction boundary. */
export function observableMessages(
  database: MarmotGroupDatabase,
): MessageNotifications {
  const existing = connections.get(database);
  if (existing) return existing;
  let tail: Promise<unknown> = Promise.resolve();
  const notifications: MessageNotifications = {
    inserted: new Subject(),
    removed: new Subject(),
    retentionChanged: new Subject(),
    database: undefined!,
    transaction<T>(
      operation: (tx: GroupTransaction) => Promise<T>,
    ): Promise<T> {
      const write = tail.then(async () => {
        const before = new Map<string, Promise<MessageRow | undefined>>();
        const after = new Map<string, MessageRow | undefined>();
        const result = await database.transaction(async (tx) => {
          const remember = (id: string) => {
            if (!before.has(id)) before.set(id, tx.messages.get(id));
            return before.get(id)!;
          };
          const messages = new Proxy(tx.messages, {
            get(target, key) {
              if (key === "put")
                return async (row: MessageRow) => {
                  await remember(row.id);
                  await tx.messages.put(row);
                };
              if (key === "delete")
                return async (id: string) => {
                  await remember(id);
                  await tx.messages.delete(id);
                };
              const value = Reflect.get(target, key);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
          const value = await operation(
            new Proxy(tx, {
              get(target, key) {
                if (key === "messages") return messages;
                if (key === "clear" && target.clear)
                  return async () => {
                    for (const row of await tx.messages.allForCleanup())
                      if (!before.has(row.id))
                        before.set(row.id, Promise.resolve(row));
                    await target.clear!();
                  };
                const value = Reflect.get(target, key);
                return typeof value === "function" ? value.bind(target) : value;
              },
            }),
          );
          for (const id of before.keys())
            after.set(id, await tx.messages.get(id));
          return value;
        });
        for (const [id, previous] of before) {
          const old = await previous;
          const current = after.get(id);
          if (old && current && old.expiresAt !== current.expiresAt)
            notifications.retentionChanged.next({
              id,
              expiresAt: current.expiresAt,
            });
          else if (old && !current) notifications.removed.next(rumorOfRow(old));
          else if (current && !old && !isExpired(current))
            notifications.inserted.next(rumorOfRow(current));
        }
        return result;
      });
      tail = write.catch(() => {});
      return write;
    },
  };
  notifications.database = {
    group: () => database.group(),
    publication: () => database.publication(),
    history: database.history,
    disbandCandidates: database.disbandCandidates,
    wrappers: database.wrappers,
    effects: database.effects,
    backfill: database.backfill,
    messages: database.messages,
    messageRetention: database.messageRetention,
    deliveries: database.deliveries,
    mediaSecrets: database.mediaSecrets,
    mediaSecretRefs: database.mediaSecretRefs,
    transaction: (operation) => notifications.transaction(operation),
    close: () => database.close(),
  };
  connections.set(database, notifications);
  connections.set(notifications.database, notifications);
  return notifications;
}
