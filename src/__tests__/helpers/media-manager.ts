import { EventEmitter } from "eventemitter3";
import type { MarmotGroup } from "../../client/group/marmot-group.js";
import type { MediaBlobTransport } from "../../client/group/media-transfer.js";
import type { GroupsManager } from "../../client/groups-manager.js";
import { MediaManager } from "../../client/media-manager.js";
import type { MediaCacheBackend } from "../../client/media/media-cache.js";
import { memoryMediaCache } from "../../client/media/memory.js";
import { MediaCacheStore } from "../../client/media/store.js";
import type { MarmotDatabase } from "../../client/storage/database/types.js";

/**
 * A MediaManager over a minimal GroupsManager stand-in that serves
 * `holder.group` for every id. Swap `holder.group` to simulate a restart.
 */
export function testMediaManager(options: {
  group: MarmotGroup;
  database: MarmotDatabase;
  transport: MediaBlobTransport;
  cache?: MediaCacheBackend;
  /** Replaces `groups.send` (default: `group.submitIntent`). */
  send?: (id: unknown, intent: never) => Promise<unknown>;
}) {
  const holder = { group: options.group };
  const store = new MediaCacheStore(options.cache ?? memoryMediaCache());
  const groups = Object.assign(new EventEmitter(), {
    get: async () => holder.group,
    send:
      options.send ??
      ((_id: unknown, intent: Parameters<MarmotGroup["submitIntent"]>[0]) =>
        holder.group.submitIntent(intent)),
    get loaded() {
      return holder.group.disposedSignal.aborted ? [] : [holder.group];
    },
    database: options.database,
    mediaStore: store,
  });
  const media = new MediaManager({
    groups: groups as unknown as GroupsManager,
    transport: options.transport,
  });
  return { holder, media, store, cache: store.backend };
}
