/** @module @category Storage */
import type { Rumor } from "applesauce-common/helpers/gift-wrap";
import type { IAsyncEventDatabase } from "applesauce-core/event-store";
import {
  getReplaceableIdentifier,
  isAddressableKind,
} from "applesauce-core/helpers/event";
import type { Filter } from "applesauce-core/helpers/filter";
import type { Observable } from "rxjs";
import type { MarmotGroupDatabase, MessageRow } from "./types.js";
import { observableMessages } from "./observable-messages.js";
import { isExpired } from "./query.js";
import { deleteMessageRow } from "../media-secrets.js";

/** The message row of a rumor. */
export function messageRow(rumor: Rumor): MessageRow {
  return {
    id: rumor.id,
    kind: rumor.kind,
    pubkey: rumor.pubkey,
    createdAt: rumor.created_at,
    content: rumor.content,
    tags: rumor.tags.map((tag) => [...tag]),
  };
}

/** The rumor stored in a message row. */
export function rumorOfRow(row: MessageRow): Rumor {
  const rumor = {
    id: row.id,
    kind: row.kind,
    pubkey: row.pubkey,
    created_at: row.createdAt,
    content: row.content,
    tags: row.tags,
  } as Rumor;
  if (row.expiresAt !== undefined) deadlines.set(rumor, row.expiresAt);
  return rumor;
}

// Retention metadata belongs to the authenticated projection, not the rumor
// or its Nostr tags. Keep it out of serialization and do not retain the body.
const deadlines = new WeakMap<Rumor, string>();
export function rumorDeadline(rumor: Rumor): string | undefined {
  return deadlines.get(rumor);
}

/** An applesauce database with connection-local, post-commit rumor notifications. */
export interface ObservableRumorDatabase extends IAsyncEventDatabase<Rumor> {
  readonly inserted$: Observable<Rumor>;
  readonly removed$: Observable<Rumor>;
}

/**
 * Exposes a group database's `messages` table as an applesauce
 * `IAsyncEventDatabase<Rumor>`, for `AsyncRumorStore` and applesauce models.
 *
 * The group session writes message rows inside its own transactions; `add`
 * here only inserts rumors the table does not already hold, and `remove`
 * reports success once the rumor is absent.
 */
export class RumorDatabase implements ObservableRumorDatabase {
  readonly database: MarmotGroupDatabase;
  readonly #notifications;
  readonly inserted$;
  readonly removed$;

  constructor(database: MarmotGroupDatabase) {
    this.#notifications = observableMessages(database);
    this.database = this.#notifications.database;
    this.inserted$ = this.#notifications.inserted.asObservable();
    this.removed$ = this.#notifications.removed.asObservable();
  }

  async #query(filters: Filter | Filter[]): Promise<Rumor[]> {
    const list = Array.isArray(filters) ? filters : [filters];
    const byId = new Map<string, Rumor>();
    // Each filter's limit applies to that filter alone (NIP-01).
    for (const rows of await Promise.all(
      list.map((filter) => this.database.messages.query(filter)),
    ))
      for (const row of rows)
        if (!isExpired(row)) byId.set(row.id, rumorOfRow(row));
    return [...byId.values()];
  }

  async hasEvent(id: string): Promise<boolean> {
    const row = await this.database.messages.get(id);
    return row !== undefined && !isExpired(row);
  }

  async getEvent(id: string): Promise<Rumor | undefined> {
    const row = await this.database.messages.get(id);
    return row && !isExpired(row) ? rumorOfRow(row) : undefined;
  }

  #replaceableFilter(
    kind: number,
    pubkey: string,
    identifier?: string,
  ): Filter {
    const filter: Filter = { kinds: [kind], authors: [pubkey] };
    if (isAddressableKind(kind)) filter["#d"] = [identifier ?? ""];
    return filter;
  }

  async hasReplaceable(
    kind: number,
    pubkey: string,
    identifier?: string,
  ): Promise<boolean> {
    return (await this.getReplaceable(kind, pubkey, identifier)) !== undefined;
  }

  async getReplaceable(
    kind: number,
    pubkey: string,
    identifier?: string,
  ): Promise<Rumor | undefined> {
    return (await this.getReplaceableHistory(kind, pubkey, identifier))?.[0];
  }

  async getReplaceableHistory(
    kind: number,
    pubkey: string,
    identifier?: string,
  ): Promise<Rumor[] | undefined> {
    const rumors = (
      await this.getTimeline(this.#replaceableFilter(kind, pubkey, identifier))
    ).filter(
      (rumor) =>
        !isAddressableKind(kind) ||
        getReplaceableIdentifier(rumor) === (identifier ?? ""),
    );
    return rumors.length ? rumors : undefined;
  }

  getByFilters(filters: Filter | Filter[]): Promise<Rumor[]> {
    return this.#query(filters);
  }

  async getTimeline(filters: Filter | Filter[]): Promise<Rumor[]> {
    return (await this.#query(filters)).sort(
      (a, b) =>
        b.created_at - a.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
  }

  async add(rumor: Rumor): Promise<Rumor> {
    await this.#notifications.transaction(async (tx) => {
      if (await tx.messages.get(rumor.id)) return;
      const deadline = await tx.messageRetention.get(rumor.id);
      const row = messageRow(rumor);
      if (deadline != null) row.expiresAt = deadline;
      if (!isExpired(row)) await tx.messages.put(row);
    });
    return rumor;
  }

  async remove(rumor: string | Rumor): Promise<boolean> {
    const id = typeof rumor === "string" ? rumor : rumor.id;
    await this.#notifications.transaction((tx) => deleteMessageRow(tx, id));
    return true;
  }

  async removeByFilters(filters: Filter | Filter[]): Promise<number> {
    const rumors = await this.#query(filters);
    if (!rumors.length) return 0;
    await this.#notifications.transaction(async (tx) => {
      for (const rumor of rumors) await deleteMessageRow(tx, rumor.id);
    });
    return rumors.length;
  }
}
