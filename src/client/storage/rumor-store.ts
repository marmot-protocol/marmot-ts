import { AsyncRumorStore, EventStore } from "applesauce-core/event-store";
import type { Rumor } from "applesauce-common/helpers/gift-wrap";
import { setCachedValue } from "applesauce-core/helpers/cache";
import { EventStoreSymbol } from "applesauce-core/helpers/event";
import { addSeenRelay } from "applesauce-core/helpers/relays";
import type { Filter } from "applesauce-core/helpers/filter";
import { Subscription } from "rxjs";
import { RumorDatabase } from "./database/message-database.js";
import type { MarmotGroupDatabase } from "./database/types.js";

/**
 * An applesauce rumor store observing externally committed Marmot transactions.
 * Protocol ingestion owns retention: reading a rumor never schedules its deletion.
 */
export class MarmotRumorStore extends AsyncRumorStore {
  readonly #changes = new Subscription();

  constructor(database: MarmotGroupDatabase) {
    const rumors = new RumorDatabase(database);
    super({
      database: rumors,
      keepDeleted: true,
      keepExpired: true,
      keepOldVersions: true,
    });
    this.#changes.add(
      rumors.inserted$.subscribe((rumor) => {
        const instance = this.memory.add(rumor);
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

  override async add(rumor: Rumor, fromRelay?: string): Promise<Rumor | null> {
    if (this.verifyEvent && !this.verifyEvent(rumor)) return null;
    if (fromRelay) addSeenRelay(rumor, fromRelay);
    // The database feed owns cache updates and notifications for every writer,
    // including this store. Never cache a write before it has committed.
    await this.database.add(rumor);
    const instance = this.memory.getEvent(rumor.id);
    if (instance && EventStore.copySymbolsToDuplicateEvent(rumor, instance))
      this.update$.next(instance);
    return instance ?? rumor;
  }

  override remove(rumor: string | Rumor): Promise<boolean> {
    return this.database.remove(rumor);
  }

  override removeByFilters(filters: Filter | Filter[]): Promise<number> {
    return this.database.removeByFilters(filters);
  }

  override dispose(): void {
    this.#changes.unsubscribe();
    super.dispose();
  }
}
