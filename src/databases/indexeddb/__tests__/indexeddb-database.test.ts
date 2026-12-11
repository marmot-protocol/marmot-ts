import "fake-indexeddb/auto";
import { openDB } from "idb";
import { expect, it } from "vitest";
import { runDatabaseConformance } from "../../../client/storage/database/__tests__/conformance.js";
import { indexedDBDatabase } from "../index.js";

let counter = 0;

runDatabaseConformance(
  "indexeddb",
  async () => indexedDBDatabase({ prefix: `t${counter++}` }),
  async () => indexedDBDatabase({ prefix: `t${counter - 1}` }),
  { requireInspection: true },
);

it("upgrades v4 group data in place without inferring deadlines from rumor tags", async () => {
  const prefix = `legacy${counter++}`;
  const database = indexedDBDatabase({ prefix });
  const name = `${prefix}:group:g`;
  const legacy = await openDB(name, 4, {
    upgrade(db) {
      db.createObjectStore("messages", { keyPath: "id" });
      db.createObjectStore("deliveries", { keyPath: "id" });
      for (const name of [
        "group",
        "publication",
        "historyNodes",
        "historyStates",
        "disbandCandidates",
        "wrappers",
        "effects",
        "backfill",
      ])
        db.createObjectStore(name);
    },
  });
  const row = {
    id: "legacy",
    kind: 9,
    createdAt: 100,
    content: "",
    tags: [["expiration", "1"]],
    pubkey: "alice",
  };
  await legacy.put("messages", row);
  legacy.close();
  const group = await database.groups.open("g");
  expect(await group.messages.get(row.id)).toEqual(row);
  expect(await group.messages.nextExpiry()).toBeUndefined();
  await group.transaction((tx) =>
    tx.messages.put({ ...row, expiresAt: "100" }),
  );
  expect(await group.messages.due("100")).toEqual([
    { ...row, expiresAt: "100" },
  ]);
  // Version 6 adds the media secret stores.
  await group.transaction((tx) =>
    tx.mediaSecretRefs.put({
      id: "legacy:0:t0",
      rumorId: "legacy",
      attachmentIndex: 0,
      stateTag: "t0",
      epoch: 0,
      componentId: 2,
      ciphertextSha256: "c".repeat(64),
    }),
  );
  expect(await group.mediaSecretRefs.countByState("t0")).toBe(1);
  await group.close();
});

it("fails closed when one half of a history row is missing", async () => {
  const prefix = `split${counter++}`;
  const database = indexedDBDatabase({ prefix });
  const group = await database.groups.open("g");
  await group.transaction(async (tx) => {
    for (const tag of ["t0", "t1"])
      await tx.history.put({ tag, epoch: 1, snapshot: new Uint8Array([1]) });
  });
  // The node fields and MLS material live in two stores; drop one half each.
  const raw = await openDB(`${prefix}:group:g`);
  await raw.delete("historyStates", "t0");
  await raw.delete("historyNodes", "t1");
  raw.close();
  // `nodes()` reads the node store alone, so a group still opens.
  expect((await group.history.nodes()).map((node) => node.tag)).toEqual(["t0"]);
  await expect(group.history.get("t0")).rejects.toThrow("incomplete");
  await expect(group.history.get("t1")).rejects.toThrow("incomplete");
  await expect(group.history.all!()).rejects.toThrow("incomplete");
  await group.close();
  await database.account.close();
});
