import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Subject } from "rxjs";
import { expect, it, vi } from "vitest";
import { sqliteDatabase } from "@internet-privacy/marmot-ts/databases/sqlite";
import type { MarmotGroupSnapshot } from "@internet-privacy/marmot-ts/client";
import {
  watchMessages,
  type WatchedGroup,
  type WatchRecord,
} from "../watch.js";

const sqlite = await import("node:sqlite").catch(() => undefined);
const store = { insert$: new Subject<void>() };

function fakeGroup(status = "active", epoch = 1n) {
  const events = new EventEmitter();
  return Object.assign(events, {
    idStr: "group",
    database: {
      messages: { get: async () => undefined },
    },
    store,
    snapshot: { status, epoch, members: [] } as unknown as MarmotGroupSnapshot,
    /** Installs a new snapshot and emits `changed`, as MarmotGroup does. */
    change(next: Partial<MarmotGroupSnapshot>) {
      this.snapshot = { ...this.snapshot, ...next };
      events.emit("changed");
    },
  }) satisfies WatchedGroup;
}
const group = fakeGroup();

const chat = (id: string, pubkey: string, position: number) => ({
  position,
  message: { id, kind: 9, pubkey, createdAt: 1, content: id, tags: [] },
});

/** A feed whose tail is `rows`; open() returns the tail for a new watch. */
function memoryFeed(rows: ReturnType<typeof chat>[]) {
  return {
    open: async () => rows.length,
    read: async (_group: string, after: number) =>
      rows.filter((row) => row.position > after),
    acknowledge: async () => {},
  };
}

const ids = (records: WatchRecord[]) =>
  records.map((r) => (r.type === "message" ? r.messageId : r.type));

it("replays history after a position and includes own messages on request", async () => {
  const feed = memoryFeed([
    chat("mine", "bob", 1),
    chat("theirs", "alice", 2),
    chat("later", "alice", 3),
  ]);
  const watch = async (options: Parameters<typeof watchMessages>[3]) => {
    const received: WatchRecord[] = [];
    await expect(
      watchMessages(
        feed,
        group,
        "bob",
        { timeoutMs: 50, ...options },
        new AbortController().signal,
        async (record) => {
          received.push(record);
        },
      ),
    ).rejects.toMatchObject({ code: "TIMEOUT" });
    return received;
  };
  expect(ids(await watch({}))).toEqual(["ready"]);
  expect(ids(await watch({ after: 0 }))).toEqual(["ready", "theirs", "later"]);
  expect(ids(await watch({ after: 1, includeOwn: true }))).toEqual([
    "ready",
    "theirs",
    "later",
  ]);
  expect(ids(await watch({ after: 0, includeOwn: true }))).toEqual([
    "ready",
    "mine",
    "theirs",
    "later",
  ]);
  await expect(
    watchMessages(
      feed,
      group,
      "bob",
      { after: 0, cursor: "inbox" },
      new AbortController().signal,
      async () => {},
    ),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

it("fails fast on a disbanded group", async () => {
  const deliver = vi.fn(async () => {});
  await expect(
    watchMessages(
      memoryFeed([]),
      fakeGroup("disbanded"),
      "bob",
      {},
      new AbortController().signal,
      deliver,
    ),
  ).rejects.toThrow("Group is disbanded");
  expect(deliver).not.toHaveBeenCalled();
});

it("emits the group after each new epoch and ends when it is disbanded", async () => {
  const watched = fakeGroup();
  const received: WatchRecord[] = [];
  await expect(
    watchMessages(
      memoryFeed([]),
      watched,
      "bob",
      { once: true },
      new AbortController().signal,
      async (record) => {
        received.push(record);
        if (record.type === "ready") watched.change({ epoch: 2n });
        else if (record.type === "group" && record.epoch === "2")
          watched.change({ epoch: 3n, status: "disbanded" });
      },
    ),
  ).rejects.toThrow("Group is disbanded");
  expect(received.map((r) => r.type)).toEqual(["ready", "group", "group"]);
  expect(received[1]).toMatchObject({
    version: 1,
    type: "group",
    groupId: "group",
    position: "0",
    status: "active",
    epoch: "2",
  });
  expect(received[2]).toMatchObject({ status: "disbanded", epoch: "3" });
  expect(watched.listenerCount("changed")).toBe(0);
});

it("skips a message that expires while an earlier watch record is consumed", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
  const acknowledged: number[] = [];
  const delivered: string[] = [];
  const rows = ["first", "expires", "last"].map((id, index) => ({
    position: index + 1,
    message: {
      id,
      kind: 9,
      pubkey: "alice",
      createdAt: 1,
      content: id,
      tags: [],
      expiresAt: id === "expires" ? "2" : undefined,
    },
  }));
  try {
    await expect(
      watchMessages(
        {
          open: async () => 0,
          read: async () => rows,
          acknowledge: async (_group, _cursor, position) => {
            acknowledged.push(position);
          },
        },
        group,
        "bob",
        { cursor: "parked" },
        new AbortController().signal,
        async (record) => {
          if (record.type !== "message") return;
          delivered.push(record.messageId);
          clock.mockReturnValue(2000);
          if (record.messageId === "last") throw new Error("end of stream");
        },
      ),
    ).rejects.toThrow("end of stream");
    expect(delivered).toEqual(["first", "last"]);
    expect(acknowledged).toEqual([1, 2]);
  } finally {
    clock.mockRestore();
  }
});

it.skipIf(!sqlite)(
  "resumes committed incoming chat, including late arrivals, only after acknowledgement",
  async () => {
    const directory = mkdtempSync(join(tmpdir(), "watch-"));
    const file = join(directory, "test.sqlite");
    const open = () => {
      const db = new sqlite!.DatabaseSync(file);
      const database = sqliteDatabase({
        execute: (sql, params = []) =>
          db
            .prepare(sql)
            .all(...(params as (string | number | null | Uint8Array)[])),
      });
      return { db, database };
    };
    let { db, database } = open();
    try {
      const messages = await database.groups.open(group.idStr);
      const put = (id: string, createdAt: number, kind = 9, pubkey = "alice") =>
        messages.transaction((tx) =>
          tx.messages.put({
            id,
            createdAt,
            kind,
            pubkey,
            content: id,
            tags: [],
          }),
        );
      await put("already here", 90);
      const options = { once: true, cursor: "agent", timeoutMs: 3000 };
      const signal = new AbortController().signal;
      const received: WatchRecord[] = [];
      const capture = async (record: WatchRecord) => {
        received.push(record);
      };
      await expect(
        watchMessages(
          database.messageFeed,
          group,
          "bob",
          options,
          signal,
          async (record) => {
            await capture(record);
            if (record.type === "ready") {
              await expect(
                watchMessages(
                  database.messageFeed,
                  group,
                  "bob",
                  options,
                  signal,
                  capture,
                ),
              ).rejects.toMatchObject({ code: "CURSOR_IN_USE" });
              await put("own", 1000, 9, "bob");
              await put("other kind", 1100, 7);
              await put("late", 60);
            } else throw new Error("stdout disconnected");
          },
        ),
      ).rejects.toThrow("stdout disconnected");
      expect(
        received.map((e) => (e.type === "message" ? e.messageId : e.type)),
      ).toEqual(["ready", "late"]);
      db.close();
      ({ db, database } = open());
      received.length = 0;
      await watchMessages(
        database.messageFeed,
        group,
        "bob",
        options,
        signal,
        capture,
      );
      expect(
        received.map((e) => (e.type === "message" ? e.messageId : e.type)),
      ).toEqual(["ready", "late"]);
      received.length = 0;
      await expect(
        watchMessages(
          database.messageFeed,
          group,
          "bob",
          { ...options, timeoutMs: 80 },
          signal,
          capture,
        ),
      ).rejects.toMatchObject({ code: "TIMEOUT" });
      expect(received.map((e) => e.type)).toEqual(["ready"]);
      const running = watchMessages(
        database.messageFeed,
        group,
        "bob",
        options,
        signal,
        capture,
      );
      await vi.waitFor(() => expect(received.length).toBe(2));
      await (
        await database.groups.open(group.idStr)
      ).transaction((tx) =>
        tx.messages.put({
          id: "live",
          createdAt: 1,
          kind: 9,
          pubkey: "alice",
          content: "live",
          tags: [],
        }),
      );
      store.insert$.next();
      await running;
      expect(received.at(-1)).toMatchObject({
        type: "message",
        messageId: "live",
      });
      expect(store.insert$.observed).toBe(false);
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
