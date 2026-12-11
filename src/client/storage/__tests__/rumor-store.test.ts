import type { Rumor } from "applesauce-common/helpers/gift-wrap";
import { AsyncRumorStore } from "applesauce-core/event-store";
import { getEventHash } from "applesauce-core/helpers/event";
import { firstValueFrom } from "rxjs";
import { describe, expect, it, vi } from "vitest";
import { memoryGroupDatabase } from "../database/memory.js";
import { messageRow, RumorDatabase } from "../database/message-database.js";
import { MarmotRumorStore } from "../rumor-store.js";

let counter = 0;
function rumor(kind = 9, tags: string[][] = []): Rumor {
  const draft = {
    kind,
    tags,
    pubkey: "a".repeat(64),
    created_at: 100,
    content: `message ${counter++}`,
  };
  return { ...draft, id: getEventHash(draft) } as Rumor;
}

function setup() {
  const rumors = new RumorDatabase(memoryGroupDatabase());
  const store = new MarmotRumorStore(rumors.database);
  return { rumors, store, db: rumors.database };
}

describe("MarmotRumorStore", () => {
  it("applies authenticated expiry to optimistic cache and warm model instances without a second insertion", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(99000);
    const { db, store, rumors } = setup();
    const inserted = vi.fn();
    const removed = vi.fn();
    const stored = vi.fn();
    store.insert$.subscribe(inserted);
    store.remove$.subscribe(removed);
    rumors.inserted$.subscribe(stored);
    try {
      const r = rumor(30000, [["d", "test"]]);
      const optimistic = await store.add(r);
      expect(store.memory.getEvent(r.id)).toBe(optimistic);
      const timeline = store.timeline({});
      expect((await firstValueFrom(timeline))[0]).toBe(optimistic);
      // A different instance is now held by the event model.
      store.memory.remove(r.id);
      expect(await firstValueFrom(store.event(r.id))).not.toBe(optimistic);
      await db.transaction(async (tx) => {
        await tx.messageRetention.put(r.id, "100");
        await tx.messages.put({ ...messageRow(r), expiresAt: "100" });
      });
      expect(await store.getEvent(r.id)).toEqual(r);
      expect(store.memory.getEvent(r.id)).toBeUndefined();
      clock.mockReturnValue(100000);
      expect(await firstValueFrom(timeline)).toEqual([]);
      expect(await firstValueFrom(store.event(r.id))).toBeUndefined();
      expect(await store.getEvent(r.id)).toBeUndefined();
      expect([...store.unclaimed()]).toEqual([]);
      expect(inserted).toHaveBeenCalledExactlyOnceWith(r);
      expect(stored).toHaveBeenCalledExactlyOnceWith(r);
      expect(removed).not.toHaveBeenCalled();
      await db.transaction((tx) => tx.messages.delete(r.id));
      expect(removed).toHaveBeenCalledExactlyOnceWith(r);
    } finally {
      clock.mockRestore();
      store.dispose();
    }
  });
  it("never caches expiring bodies and hides warm model replays before cleanup runs", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(99000);
    const { db, store } = setup();
    try {
      const r = rumor(30000, [["d", "test"]]);
      await db.transaction((tx) =>
        tx.messages.put({ ...messageRow(r), expiresAt: "100" }),
      );
      expect(await store.getEvent(r.id)).toEqual(r);
      expect(await firstValueFrom(store.timeline({}))).toEqual([r]);
      expect(await firstValueFrom(store.event(r.id))).toEqual(r);
      expect(
        await firstValueFrom(store.replaceable(r.kind, r.pubkey, "test")),
      ).toEqual(r);
      expect(await store.getByFilters({})).toEqual([r]);
      expect(store.memory.getEvent(r.id)).toBeUndefined();
      expect([...store.unclaimed()]).toEqual([]);
      const updated = vi.fn();
      store.update$.subscribe(updated);
      await store.update(r);
      expect(updated).toHaveBeenCalledExactlyOnceWith(r);
      clock.mockReturnValue(100000);
      await store.update(r);
      expect(updated).toHaveBeenCalledTimes(1);
      expect(await firstValueFrom(store.timeline({}))).toEqual([]);
      expect(await firstValueFrom(store.event(r.id))).toBeUndefined();
      expect(
        await firstValueFrom(store.replaceable(r.kind, r.pubkey, "test")),
      ).toBeUndefined();
      expect(await store.hasEvent(r.id)).toBe(false);
      expect(await store.getEvent(r.id)).toBeUndefined();
      expect(
        await store.getReplaceable(r.kind, r.pubkey, "test"),
      ).toBeUndefined();
      expect(
        await store.getReplaceableHistory(r.kind, r.pubkey, "test"),
      ).toBeUndefined();
      expect(await store.getTimeline({})).toEqual([]);
      await db.transaction(async (tx) => {
        await tx.messageRetention.put(r.id, "100");
        await tx.messages.delete(r.id);
      });
      expect(await store.add(r)).toBeNull();
      await store.update(r);
      expect(updated).toHaveBeenCalledTimes(1);
      expect(await db.messages.get(r.id)).toBeUndefined();
    } finally {
      clock.mockRestore();
      store.dispose();
    }
  });
  it("clears its own memory on dispose, including in-flight read results", async () => {
    const { store } = setup();
    const r = rumor();
    await store.add(r);
    expect(store.memory.getEvent(r.id)).toEqual(r);
    const pending = store.getTimeline({});
    store.dispose();
    await pending;
    expect(store.memory.size).toBe(0);
    expect([...store.unclaimed()]).toEqual([]);
  });

  it("reconciles clear with other writes and emits nothing for a rolled-back clear", async () => {
    const { db, store } = setup();
    const [gone, kept, temporary, fresh] = [
      rumor(),
      rumor(),
      rumor(),
      rumor(),
    ] as const;
    await store.add(gone);
    await store.add(kept);
    const inserted = vi.fn();
    const removed = vi.fn();
    store.insert$.subscribe(inserted);
    store.remove$.subscribe(removed);
    await expect(
      db.transaction(async (tx) => {
        await tx.clear!();
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(removed).not.toHaveBeenCalled();
    expect(store.memory.getEvent(gone.id)).toEqual(gone);
    await db.transaction(async (tx) => {
      await tx.messages.put(messageRow(temporary));
      await tx.clear!();
      await tx.messages.put(messageRow(kept));
      await tx.messages.put(messageRow(fresh));
    });
    expect(removed).toHaveBeenCalledExactlyOnceWith(gone);
    expect(inserted).toHaveBeenCalledExactlyOnceWith(fresh);
    expect(store.memory.getEvent(gone.id)).toBeUndefined();
    expect(store.memory.getEvent(kept.id)).toEqual(kept);
    store.dispose();
  });
  it("keeps cache and streams unchanged when store mutations fail", async () => {
    const raw = memoryGroupDatabase();
    let fail = true;
    const store = new MarmotRumorStore({
      ...raw,
      transaction: (operation) =>
        raw.transaction(async (tx) => {
          const result = await operation(tx);
          if (fail) throw new Error("rollback");
          return result;
        }),
    });
    const inserted = vi.fn();
    const removed = vi.fn();
    store.insert$.subscribe(inserted);
    store.remove$.subscribe(removed);
    const r = rumor();
    await expect(store.add(r)).rejects.toThrow("rollback");
    expect(await store.getEvent(r.id)).toBeUndefined();
    expect(inserted).not.toHaveBeenCalled();
    fail = false;
    await store.add(r);
    fail = true;
    await expect(store.remove(r)).rejects.toThrow("rollback");
    await expect(store.removeByFilters({})).rejects.toThrow("rollback");
    expect(await store.getEvent(r.id)).toEqual(r);
    expect(removed).not.toHaveBeenCalled();
    expect(inserted).toHaveBeenCalledOnce();
    store.dispose();
  });

  it("loads historical rumors and exposes the applesauce API", async () => {
    const { db, store } = setup();
    const r = rumor();
    await db.transaction((tx) => tx.messages.put(messageRow(r)));
    store.dispose();
    const restored = new MarmotRumorStore(db);
    expect(restored).toBeInstanceOf(AsyncRumorStore);
    expect(await firstValueFrom(restored.timeline({ kinds: [9] }))).toEqual([
      r,
    ]);
    expect(await restored.getEvent(r.id)).toEqual(r);
    restored.dispose();
  });

  it("announces only durable writes and rolls back state and rumors together", async () => {
    const { db, store } = setup();
    const inserted = vi.fn();
    store.insert$.subscribe(inserted);
    const r = rumor();
    await expect(
      db.transaction(async (tx) => {
        await tx.updateGroup({ removed: true });
        await tx.messages.put(messageRow(r));
        expect(inserted).not.toHaveBeenCalled();
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await db.group()).toEqual({});
    expect(await store.getEvent(r.id)).toBeUndefined();
    expect(inserted).not.toHaveBeenCalled();
    await db.transaction(async (tx) => {
      await tx.updateGroup({ removed: true });
      await tx.messages.put(messageRow(r));
    });
    expect(inserted).toHaveBeenCalledExactlyOnceWith(r);
    expect((await db.group()).removed).toBe(true);
    store.dispose();
  });

  it("announces replaceable inserts even if read into memory before notification", async () => {
    const raw = memoryGroupDatabase();
    let committed!: () => void;
    let acknowledge!: () => void;
    const durable = new Promise<void>((resolve) => {
      committed = resolve;
    });
    const acknowledgement = new Promise<void>((resolve) => {
      acknowledge = resolve;
    });
    const rumors = new RumorDatabase({
      ...raw,
      transaction: async (operation) => {
        const result = await raw.transaction(operation);
        committed();
        await acknowledgement;
        return result;
      },
    });
    const store = new MarmotRumorStore(rumors.database);
    const r = rumor(30000, [["d", "test"]]);
    const inserted = vi.fn();
    store.insert$.subscribe(inserted);
    const writing = rumors.database.transaction((tx) =>
      tx.messages.put(messageRow(r)),
    );
    await durable;
    expect(await store.getEvent(r.id)).toEqual(r);
    expect(inserted).not.toHaveBeenCalled();
    acknowledge();
    await writing;
    expect(inserted).toHaveBeenCalledExactlyOnceWith(r);
    await rumors.add(r);
    expect(inserted).toHaveBeenCalledTimes(1);
    store.dispose();
  });

  it("reports uncached removals and only net transaction changes", async () => {
    const { db, store } = setup();
    const r = rumor();
    await db.transaction((tx) => tx.messages.put(messageRow(r)));
    store.memory.remove(r.id);
    const removed = vi.fn();
    const inserted = vi.fn();
    store.remove$.subscribe(removed);
    store.insert$.subscribe(inserted);
    await db.transaction(async (tx) => {
      await tx.messages.delete(r.id);
      await tx.messages.put(messageRow(r));
    });
    expect(removed).not.toHaveBeenCalled();
    expect(inserted).not.toHaveBeenCalled();
    await db.transaction((tx) => tx.messages.delete(r.id));
    expect(removed).toHaveBeenCalledExactlyOnceWith(r);
    expect(await store.getEvent(r.id)).toBeUndefined();
    store.dispose();
  });

  it("emits once for store writes and updates other stores on the same connection", async () => {
    const { db, store } = setup();
    const other = new MarmotRumorStore(db);
    const inserted = vi.fn();
    const mirrored = vi.fn();
    const removed = vi.fn();
    store.insert$.subscribe(inserted);
    other.insert$.subscribe(mirrored);
    store.remove$.subscribe(removed);
    const r = rumor();
    await store.add(r);
    await store.add(r);
    expect(inserted).toHaveBeenCalledExactlyOnceWith(r);
    expect(mirrored).toHaveBeenCalledExactlyOnceWith(r);
    store.memory.remove(r.id);
    await store.remove(r);
    expect(removed).toHaveBeenCalledExactlyOnceWith(r);
    expect(await other.getEvent(r.id)).toBeUndefined();
    store.dispose();
    other.dispose();
  });

  it("preserves protocol-ingested expiry, deletion and replaceable history", async () => {
    const { db, store } = setup();
    const expired = rumor(9, [["expiration", "1"]]);
    const old = rumor(30000, [["d", "test"]]);
    const next = rumor(30000, [["d", "test"]]);
    const deletion = rumor(5, [["e", expired.id]]);
    await db.transaction(async (tx) => {
      for (const r of [expired, old, next, deletion])
        await tx.messages.put(messageRow(r));
    });
    expect(await store.getTimeline({})).toHaveLength(4);
    expect(await store.getEvent(expired.id)).toEqual(expired);
    store.dispose();
  });

  it("orders concurrent commits, clears live timelines, and releases subscriptions", async () => {
    const { db, store, rumors } = setup();
    const r = rumor();
    const changes: string[] = [];
    const snapshots: Rumor[][] = [];
    store.insert$.subscribe(() => changes.push("insert"));
    store.remove$.subscribe(() => changes.push("remove"));
    const subscription = store
      .timeline({}, { batchWindow: false })
      .subscribe((v) => snapshots.push(v));
    await firstValueFrom(store.timeline({}));
    await Promise.all([
      db.transaction((tx) => tx.messages.put(messageRow(r))),
      db.transaction((tx) => tx.messages.delete(r.id)),
      db.transaction((tx) => tx.messages.put(messageRow(r))),
    ]);
    expect(changes).toEqual(["insert", "remove", "insert"]);
    await rumors.removeByFilters({});
    expect(snapshots.at(-1)).toEqual([]);
    store.dispose();
    expect(subscription.closed).toBe(true);
    await rumors.add(r);
    expect(changes).toEqual(["insert", "remove", "insert", "remove"]);
  });

  it("does not resurrect an insertion when a database observer queues its removal", async () => {
    const { db, store, rumors } = setup();
    const r = rumor();
    let removal: Promise<void> | undefined;
    const changes: string[] = [];
    rumors.inserted$.subscribe(() => {
      removal = db.transaction((tx) => tx.messages.delete(r.id));
    });
    store.insert$.subscribe(() => changes.push("insert"));
    store.remove$.subscribe(() => changes.push("remove"));
    await store.add(r);
    await removal;
    expect(changes).toEqual(["insert", "remove"]);
    expect(await store.getEvent(r.id)).toBeUndefined();
    store.dispose();
  });
});
