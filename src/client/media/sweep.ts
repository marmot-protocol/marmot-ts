/** @module @category Client - Media Cache */
import type { ClientState } from "ts-mls";
import { deserializeClientState } from "../../core/client-state.js";
import { getGroupImageSource } from "../../core/group-image.js";
import { logger } from "../../utils/debug.js";
import type {
  MarmotDatabase,
  MarmotGroupDatabase,
} from "../storage/database/types.js";
import {
  isMediaCacheGroupId,
  isMediaCacheHash,
  type MediaCacheEntry,
} from "./media-cache.js";
import type { MediaCacheStore } from "./store.js";

const log = logger.extend("media-cache");

/**
 * Cache key of the group image a state selects, if it is a Blossom image: its
 * snapshot identity (a SHA-256 over the complete image metadata).
 */
export function groupImageCacheHash(state: ClientState): string | undefined {
  const source = getGroupImageSource(state);
  return source.kind === "blossom" ? source.snapshotIdentity : undefined;
}

/** What {@link sweepMediaCache} needs to know about a loaded group. */
export type SweepGroup = {
  database: MarmotGroupDatabase;
  state: ClientState;
};

/**
 * Reconciles the cache with the databases, deleting every body no stored
 * message or current group state needs:
 *
 * - every body of a group whose account row is missing or `left`, that is
 *   being destroyed, or whose database is gone (when the adapter lists them);
 * - attachments no `mediaSecretRefs` row references (by ciphertext hash);
 * - group images other than the image of the group's current state;
 * - entries with malformed keys are skipped, never deleted;
 * - the backend's own debris, through its optional `sweep()`.
 *
 * Reads only cache metadata and indexed reference lookups. Idempotent.
 *
 * @internal
 */
export async function sweepMediaCache(options: {
  store: MediaCacheStore;
  database: MarmotDatabase;
  /** The loaded instance of a group, used instead of opening its database. */
  loaded: (groupId: string) => SweepGroup | undefined;
  /** Bodies being downloaded or stored right now; never deleted. */
  busy?: (groupId: string, hash: string) => boolean;
  groupId?: string;
}): Promise<{ removed: number }> {
  const { store, database } = options;
  const ids =
    options.groupId !== undefined
      ? [options.groupId]
      : await store.backend.groups();
  let removed = 0;
  // Backend debris first (interrupted writes, corrupt bodies), so the
  // metadata read below is clean.
  if (store.backend.sweep)
    try {
      removed += (await store.backend.sweep(options.groupId)).removed;
    } catch (error) {
      log("backend sweep failed: %O", error);
    }
  // Groups being destroyed, and the databases that exist, when the adapter
  // can list them: neither is opened (opening would recreate a dropped one).
  const dropping = new Set(
    (await database.account.intents.all())
      .filter((intent) => intent.kind === "destroy")
      .map((intent) => intent.groupId),
  );
  // Enumeration can be unsupported (IndexedDB without `databases()`); then
  // fall back to the known ids.
  const existing = await database.groups.list?.().catch((error) => {
    log("listing group databases failed: %O", error);
    return undefined;
  });
  for (const groupId of ids) {
    if (!isMediaCacheGroupId(groupId)) continue;
    const entries = (await store.list(groupId)).filter((entry) =>
      isMediaCacheHash(entry.hash),
    );
    if (!entries.length) continue;
    const row = await database.account.groups.get(groupId);
    const gone =
      !options.loaded(groupId) &&
      existing !== undefined &&
      !existing.includes(groupId);
    if (!row || row.status === "left" || dropping.has(groupId) || gone) {
      await store.clear(groupId);
      removed += entries.length;
      continue;
    }
    const doomed = await unneeded(groupId, entries, options);
    for (const entry of doomed) {
      if (options.busy?.(groupId, entry.hash)) continue;
      await store.delete(groupId, entry.hash);
      removed++;
    }
  }
  if (removed) log("sweep removed %d cached bodies", removed);
  return { removed };
}

async function unneeded(
  groupId: string,
  entries: MediaCacheEntry[],
  options: Parameters<typeof sweepMediaCache>[0],
): Promise<MediaCacheEntry[]> {
  const loaded = options.loaded(groupId);
  const database =
    loaded?.database ?? (await options.database.groups.open(groupId));
  try {
    let image: string | undefined;
    let keepImages = false;
    const images = entries.filter((entry) => entry.kind === "group-image");
    if (images.length) {
      let state = loaded?.state;
      if (!state) {
        const record = await database.group();
        const bytes = record.state ?? record.registryState;
        try {
          state = bytes ? deserializeClientState(bytes) : undefined;
        } catch {
          // Unreadable state: keep its images until the group loads.
          keepImages = true;
        }
      }
      image = state ? groupImageCacheHash(state) : undefined;
    }
    const doomed: MediaCacheEntry[] = [];
    for (const entry of entries) {
      if (entry.kind === "group-image") {
        if (!keepImages && entry.hash !== image) doomed.push(entry);
      } else if (
        !(await database.mediaSecretRefs.byCiphertext(entry.hash)).length
      )
        doomed.push(entry);
    }
    return doomed;
  } finally {
    if (!loaded) await database.close();
  }
}
