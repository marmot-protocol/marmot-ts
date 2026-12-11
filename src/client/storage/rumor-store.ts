import {
  AsyncRumorStore,
  EventMemory,
  EventStore,
} from "applesauce-core/event-store";
import type { Rumor } from "applesauce-common/helpers/gift-wrap";
import { setCachedValue } from "applesauce-core/helpers/cache";
import { EventStoreSymbol } from "applesauce-core/helpers/event";
import { addSeenRelay } from "applesauce-core/helpers/relays";
import type { Filter } from "applesauce-core/helpers/filter";
import type {
  AddressPointer,
  AddressPointerWithoutD,
} from "applesauce-core/helpers/pointers";
import { map, Subscription } from "rxjs";
import { RumorDatabase, rumorDeadline } from "./database/message-database.js";
import { observableMessages } from "./database/observable-messages.js";
import { isExpired } from "./database/query.js";
import type { MarmotGroupDatabase } from "./database/types.js";

/** Applies to inherited applesauce paths too, including async timeline hydration. */
class RumorMemory extends EventMemory<Rumor> {
  #disposed = false;
  // Only deadline changes to an existing projection go here. Readers and
  // models may still hold its pre-authentication instance after cache eviction.
  readonly #changedDeadlines = new Map<string, string | undefined>();

  changeDeadline(id: string, expiresAt: string | undefined): void {
    this.#changedDeadlines.set(id, expiresAt);
    this.remove(id);
  }

  beginProjection(rumor: Rumor): Rumor {
    this.#changedDeadlines.delete(rumor.id);
    return this.add(rumor);
  }

  deadline(rumor: Rumor): string | undefined {
    return this.#changedDeadlines.has(rumor.id)
      ? this.#changedDeadlines.get(rumor.id)
      : rumorDeadline(rumor);
  }

  visible(rumor: Rumor): boolean {
    return !isExpired({ expiresAt: this.deadline(rumor) });
  }

  override add(rumor: Rumor): Rumor {
    if (this.#disposed || this.deadline(rumor) !== undefined) return rumor;
    return super.add(rumor);
  }

  dispose(): void {
    this.#disposed = true;
    this.#changedDeadlines.clear();
    this.reset();
  }
}

/**
 * An applesauce rumor store observing externally committed Marmot transactions.
 * Protocol ingestion owns retention: reading a rumor never schedules its deletion.
 */
export class MarmotRumorStore extends AsyncRumorStore {
  override memory = new RumorMemory();
  readonly #changes = new Subscription();
  readonly #visibleEvent = (rumor: Rumor | undefined) =>
    rumor && this.memory.visible(rumor) ? rumor : undefined;

  constructor(database: MarmotGroupDatabase) {
    const rumors = new RumorDatabase(database);
    super({
      database: rumors,
      keepDeleted: true,
      keepExpired: true,
      keepOldVersions: true,
    });
    this.#changes.add(
      observableMessages(database).retentionChanged.subscribe(
        ({ id, expiresAt }) => {
          this.memory.changeDeadline(id, expiresAt);
        },
      ),
    );
    this.#changes.add(
      rumors.inserted$.subscribe((rumor) => {
        // A newly inserted projection supersedes an old, removed projection.
        const instance = this.memory.beginProjection(rumor);
        setCachedValue(instance, EventStoreSymbol, this);
        this.insert$.next(instance);
      }),
    );
    this.#changes.add(
      rumors.removed$.subscribe((rumor) => {
        const instance = this.memory.getEvent(rumor.id) ?? rumor;
        Reflect.deleteProperty(instance, EventStoreSymbol);
        this.memory.remove(rumor.id);
        this.remove$.next(instance);
      }),
    );
  }

  // Consult durable visibility even on cache hits.
  override async getEvent(
    pointer: Parameters<AsyncRumorStore["getEvent"]>[0],
  ): Promise<Rumor | undefined> {
    if (typeof pointer !== "string" && !("id" in pointer))
      return this.getReplaceable(
        pointer.kind,
        pointer.pubkey,
        pointer.identifier,
      );
    const row = await this.database.getEvent(
      typeof pointer === "string" ? pointer : pointer.id,
    );
    return row && this.memory.visible(row) ? this.memory.add(row) : undefined;
  }

  override async hasEvent(
    pointer: Parameters<AsyncRumorStore["hasEvent"]>[0],
  ): Promise<boolean> {
    if (typeof pointer !== "string" && !("id" in pointer))
      return this.hasReplaceable(
        pointer.kind,
        pointer.pubkey,
        pointer.identifier,
      );
    return this.database.hasEvent(
      typeof pointer === "string" ? pointer : pointer.id,
    );
  }

  override async getReplaceable(
    kind: number,
    pubkey: string,
    identifier?: string,
  ) {
    const row = await this.database.getReplaceable(kind, pubkey, identifier);
    return row && this.memory.visible(row) ? this.memory.add(row) : undefined;
  }

  override hasReplaceable(kind: number, pubkey: string, identifier?: string) {
    return this.database.hasReplaceable(kind, pubkey, identifier);
  }

  override async getReplaceableHistory(
    kind: number,
    pubkey: string,
    identifier?: string,
  ) {
    const rows = await this.database.getReplaceableHistory(
      kind,
      pubkey,
      identifier,
    );
    const visible = rows?.filter((row) => this.memory.visible(row));
    return visible?.length
      ? visible.map((row) => this.memory.add(row))
      : undefined;
  }

  async #write(
    rumor: Rumor,
    notifyUpdate: boolean,
    fromRelay?: string,
  ): Promise<Rumor | null> {
    if (this.verifyEvent && !this.verifyEvent(rumor)) return null;
    if (fromRelay) addSeenRelay(rumor, fromRelay);
    // The database feed owns cache updates and notifications for every writer,
    // including this store. Never cache a write before it has committed.
    await this.database.add(rumor);
    const instance = await this.getEvent(rumor.id);
    if (instance && this.memory.visible(instance)) {
      const changed = EventStore.copySymbolsToDuplicateEvent(rumor, instance);
      if (changed || notifyUpdate) this.update$.next(instance);
      return instance;
    }
    return null;
  }

  override add(rumor: Rumor, fromRelay?: string): Promise<Rumor | null> {
    return this.#write(rumor, false, fromRelay);
  }

  override async update(rumor: Rumor): Promise<void> {
    await this.#write(rumor, true);
  }

  override timeline(...args: Parameters<AsyncRumorStore["timeline"]>) {
    // Applesauce can replay a shared snapshot or flush a buffered batch
    // before the session's cleanup notification reaches the model.
    return super
      .timeline(...args)
      .pipe(
        map((events) => events.filter((rumor) => this.memory.visible(rumor))),
      );
  }

  override async getTimeline(filters: Filter | Filter[]) {
    return (await super.getTimeline(filters)).filter((rumor) =>
      this.memory.visible(rumor),
    );
  }

  override async getByFilters(filters: Filter | Filter[]) {
    return (await super.getByFilters(filters)).filter((rumor) =>
      this.memory.visible(rumor),
    );
  }

  override event(pointer: Parameters<AsyncRumorStore["event"]>[0]) {
    return super.event(pointer).pipe(map(this.#visibleEvent));
  }

  override replaceable(
    pointer: AddressPointer | AddressPointerWithoutD,
  ): ReturnType<AsyncRumorStore["replaceable"]>;
  override replaceable(
    kind: number,
    pubkey: string,
    identifier?: string,
  ): ReturnType<AsyncRumorStore["replaceable"]>;
  override replaceable(
    ...args:
      [AddressPointer | AddressPointerWithoutD] | [number, string, string?]
  ) {
    const result =
      args.length === 1
        ? super.replaceable(args[0])
        : super.replaceable(...args);
    return result.pipe(map(this.#visibleEvent));
  }

  override remove(rumor: string | Rumor): Promise<boolean> {
    return this.database.remove(rumor);
  }

  override removeByFilters(filters: Filter | Filter[]): Promise<number> {
    return this.database.removeByFilters(filters);
  }

  override dispose(): void {
    this.#changes.unsubscribe();
    this.memory.dispose();
    super.dispose();
  }
}
