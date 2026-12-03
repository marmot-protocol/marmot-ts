import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Subject } from "rxjs";
import { expect, it, vi } from "vitest";
import { sqliteDatabase } from "../../databases/sqlite/index.js";
import { watchMessages, type WatchRecord } from "../watch.js";

const sqlite = await import("node:sqlite").catch(() => undefined);
const store = { insert$: new Subject<void>() };
const group = { idStr: "group", store };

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
