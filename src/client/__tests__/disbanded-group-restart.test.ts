import { describe, expect, it, onTestFinished, vi } from "vitest";
import { memoryDatabase } from "../../__tests__/helpers/database.js";
import { MockNetwork } from "../../__tests__/helpers/mock-network.js";
import { testAccount } from "../../__tests__/helpers/test-accounts.js";
import {
  ADDRESSABLE_KEY_PACKAGE_KIND,
  GROUP_EVENT_KIND,
} from "../../core/protocol.js";
import {
  createApplicationMessageIntent,
  createChatRumor,
} from "../group/application-message.js";
import { Proposals } from "../group/index.js";
import { MarmotClient } from "../marmot-client.js";
import type { MarmotDatabase } from "../storage/database/types.js";

const relays = ["wss://mock-relay.test"];

/** Two clients on one mock network, each with a database that survives restarts. */
async function setup() {
  const network = new MockNetwork();
  const accountA = testAccount(1);
  const accountB = testAccount(2);
  const databaseA = memoryDatabase();
  const databaseB = memoryDatabase();
  function client(
    database: MarmotDatabase,
    account: typeof accountA,
    id: string,
  ) {
    const c = new MarmotClient({
      database,
      signer: account.signer,
      network,
      clientId: id.repeat(32),
    });
    onTestFinished(() => c.dispose());
    return c;
  }
  const a = client(databaseA, accountA, "aa");
  const b = client(databaseB, accountB, "bb");

  async function groupWithB(name: string) {
    const groupA = await a.groups.create(name, {
      adminPubkeys: [accountA.pubkey],
      relays,
    });
    const before = network.events.length;
    await b.keyPackages.create({ relays });
    const keyPackage = network.events
      .slice(before)
      .find((event) => event.kind === ADDRESSABLE_KEY_PACKAGE_KIND)!;
    await a.groups.invite(groupA.id, keyPackage);
    const wrap = network.events
      .slice(before)
      .find((event) => event.kind === 1059)!;
    await b.invites.ingestEvent(wrap);
    const welcomeRumor = await b.invites.decryptGiftWrap(wrap.id);
    if (!welcomeRumor) throw new Error("Missing decrypted Welcome");
    const { group: groupB } = await b.joinGroupFromWelcome({ welcomeRumor });
    return { groupA, groupB };
  }

  /** Delivers A's group events published since `since` to B. */
  async function deliverToB(groupId: Uint8Array, since: number) {
    const events = network.events
      .slice(since)
      .filter((event) => event.kind === GROUP_EVENT_KIND);
    for await (const result of b.groups.ingest(groupId, events)) void result;
  }

  return {
    a,
    b,
    accountB,
    network,
    groupWithB,
    deliverToB,
    restartA: () => client(databaseA, accountA, "aa"),
    restartB: () => client(databaseB, accountB, "bb"),
  };
}

describe("broken and disbanded groups never stop the client", () => {
  it("restarts both seats after a remote disband (F73)", async () => {
    const f = await setup();
    const { groupA, groupB } = await f.groupWithB("Disbanded");
    const { groupB: otherB } = await f.groupWithB("Still active");

    const before = f.network.events.length;
    expect((await groupA.disband()).kind).toBe("acknowledged");
    const commits = f.network.events
      .slice(before)
      .filter((event) => event.kind === GROUP_EVENT_KIND);
    for await (const result of f.b.groups.ingest(groupB.id, commits))
      void result;
    await vi.waitFor(() => expect(groupB.status).toBe("disbanded"), {
      timeout: 3000,
    });
    f.a.dispose();
    f.b.dispose();

    // The member removed by the disband commit.
    const b = f.restartB();
    const loadFailed = vi.fn();
    b.groups.on("loadFailed", loadFailed);
    const loadedB = await b.groups.loadAll();
    expect(loadFailed).not.toHaveBeenCalled();
    expect(new Map(loadedB.map((g) => [g.idStr, g.status]))).toEqual(
      new Map([
        [groupB.idStr, "disbanded"],
        [otherB.idStr, "active"],
      ]),
    );

    // The disband committer.
    const a = f.restartA();
    const loadedA = await a.groups.loadAll();
    expect(loadedA.find((g) => g.idStr === groupA.idStr)?.status).toBe(
      "disbanded",
    );
  });

  it("loads the other groups and can destroy a group whose storage is broken", async () => {
    const f = await setup();
    const { groupB: broken } = await f.groupWithB("Broken");
    const { groupB: healthy } = await f.groupWithB("Healthy");
    // Lose the MLS material of every history row out from under the group.
    const database = await f.b.database.groups.open(broken.idStr);
    const tags = (await database.history.nodes()).map((node) => node.tag);
    await database.transaction(async (tx) => {
      for (const tag of tags) await tx.history.delete(tag);
    });
    await database.close();
    f.b.dispose();

    const b = f.restartB();
    const loadFailed = vi.fn();
    b.groups.on("loadFailed", loadFailed);
    const loaded = await b.groups.loadAll();
    expect(loaded.map((group) => group.idStr)).toEqual([healthy.idStr]);
    expect(loadFailed).toHaveBeenCalledOnce();
    expect(loadFailed.mock.calls[0][0]).toEqual(broken.id);
    await expect(b.groups.get(broken.id)).rejects.toThrow();

    await b.groups.destroy(broken.id);
    expect(await b.database.account.groups.get(broken.idStr)).toBeUndefined();
    expect((await b.groups.loadAll()).map((group) => group.idStr)).toEqual([
      healthy.idStr,
    ]);
    expect(loadFailed).toHaveBeenCalledOnce();
  });
});

describe("group departure keeps a record with a terminal status", () => {
  const status = (client: MarmotClient, id: string) =>
    client.database.account.groups.get(id).then((row) => row?.status);

  it("disband settles status, request, epoch and keeps history on every seat", async () => {
    const f = await setup();
    const { groupA, groupB } = await f.groupWithB("Disbanded");
    const before = f.network.events.length;
    const message = createChatRumor({
      pubkey: await groupA.signer.getPublicKey(),
      content: "kept after disband",
    });
    await f.a.groups.send(groupA.id, createApplicationMessageIntent(message));
    expect((await groupA.disband()).kind).toBe("acknowledged");
    await f.deliverToB(groupB.id, before);

    for (const [client, group] of [
      [f.a, groupA],
      [f.b, groupB],
    ] as const) {
      await vi.waitFor(() => expect(group.status).toBe("disbanded"), {
        timeout: 3000,
      });
      await vi.waitFor(
        async () => expect(await status(client, group.idStr)).toBe("disbanded"),
        { timeout: 3000 },
      );
      // The request is settled on the requester's seat too.
      expect(await group.session.disbandRequest()).toBeUndefined();
      expect(
        (await group.database.messages.query({ kinds: [9] })).map((m) => m.id),
      ).toEqual([message.id]);
    }
    // Every seat reports the disband commit's epoch.
    expect(groupB.snapshot.epoch).toBe(groupA.snapshot.epoch);
    expect(groupA.snapshot.epoch).toBe(
      BigInt(groupA.session.terminalTombstone!.selectedEpoch),
    );

    // Kept messages still expire on their deadlines.
    const row = (await groupB.database.messages.get(message.id))!;
    await groupB.database.transaction((tx) =>
      tx.messages.put({ ...row, expiresAt: "1" }),
    );
    f.b.dispose();
    const b = f.restartB();
    const restored = await b.groups.get(groupB.id);
    expect(restored.status).toBe("disbanded");
    await vi.waitFor(
      async () =>
        expect(
          await restored.database.transaction((tx) =>
            tx.messages.allForCleanup(),
          ),
        ).toEqual([]),
      { timeout: 3000 },
    );
  });

  it("records a removal and corrects a stale row on load", async () => {
    const f = await setup();
    const { groupA, groupB } = await f.groupWithB("Removal");
    const before = f.network.events.length;
    await f.a.groups.commit(groupA.id, {
      extraProposals: [Proposals.proposeRemoveUser(f.accountB.pubkey)],
    });
    await f.deliverToB(groupB.id, before);
    await vi.waitFor(
      async () => expect(await status(f.b, groupB.idStr)).toBe("removed"),
      { timeout: 3000 },
    );
    // Rows written before statuses were recorded are corrected on load.
    await f.b.database.account.transaction((tx) =>
      tx.groups.put({ id: groupB.idStr, status: "active" }),
    );
    f.b.dispose();
    const b = f.restartB();
    expect((await b.groups.get(groupB.id)).status).toBe("removed");
    expect(await status(b, groupB.idStr)).toBe("removed");
  });

  it("lets a sole admin disband a group nobody else joined", async () => {
    const f = await setup();
    const group = await f.a.groups.create("Solo", { relays });
    expect((await group.disband()).kind).toBe("acknowledged");
    await vi.waitFor(
      async () => expect(await status(f.a, group.idStr)).toBe("disbanded"),
      { timeout: 3000 },
    );
    expect(await group.session.disbandRequest()).toBeUndefined();
  });

  it("refuses an admin's leave and records a member's leave as left", async () => {
    const f = await setup();
    const { groupA, groupB } = await f.groupWithB("Leave");
    await expect(f.a.groups.leave(groupA.id)).rejects.toThrow(
      "The last group admin cannot leave: promote another admin first, or disband the group",
    );

    await f.b.groups.leave(groupB.id);
    expect(await status(f.b, groupB.idStr)).toBe("left");
    await expect(f.b.groups.get(groupB.id)).rejects.toThrow(/was left/);
    expect(await f.b.groups.listIds()).toEqual([]);
    await f.b.groups.destroy(groupB.id);
    expect(await status(f.b, groupB.idStr)).toBeUndefined();
  });
});
