import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bytesToHex } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vitest";
import { memoryDatabase } from "../../../src/__tests__/helpers/database.js";
import { MockNetwork } from "../../../src/__tests__/helpers/mock-network.js";
import { testAccount } from "../../../src/__tests__/helpers/test-accounts.js";
import {
  KeyPackageManager,
  MarmotClient,
} from "@internet-privacy/marmot-ts/client";
import { ADDRESSABLE_KEY_PACKAGE_KIND } from "@internet-privacy/marmot-ts/core";
import { sqliteDatabase } from "@internet-privacy/marmot-ts/databases/sqlite";
import { protocolMethods, type LiveSession } from "../protocol-session.js";
import { openConnection, openSession } from "../session.js";
import { help, parse } from "./helpers/program.js";

function setup(index: number, relays: string[], network = new MockNetwork()) {
  const account = testAccount(index);
  const client = new MarmotClient({
    database: memoryDatabase(),
    signer: account.signer,
    network,
    clientId: String(index).repeat(64),
  });
  const live = {
    client,
    network: { advertiseInbox: async () => undefined },
    pubkey: account.pubkey,
    relays,
  } as unknown as LiveSession;
  return { network, client, live, methods: protocolMethods(async () => live) };
}

describe("key-package command line", () => {
  const ref = "AB".repeat(32);

  it("parses rotate REF and purge REF...", async () => {
    await expect(parse(["key-package", "rotate", ref])).resolves.toEqual({
      command: "key-package.rotate",
      params: { ref: ref.toLowerCase() },
    });
    await expect(
      parse(["key-package", "purge", ref, "cd".repeat(48)]),
    ).resolves.toEqual({
      command: "key-package.purge",
      params: { refs: [ref.toLowerCase(), "cd".repeat(48)] },
    });
    await expect(parse(["key-package", "purge"])).rejects.toThrow(
      "Missing required argument 'refs'",
    );
    await expect(parse(["key-package", "rotate", "abc"])).rejects.toThrow(
      "Invalid REF 'abc'",
    );
  });

  it("explains used, nonCurrent and the replacement after accepting", async () => {
    expect(await help(["key-package"])).toContain("nonCurrent");
    expect(await help(["invite"])).toContain("keyPackage.replacement");
  });
});

describe("key-package commands", () => {
  it("ensure reports the configured relays, not earlier ones", async () => {
    const { live, methods } = setup(1, ["wss://a.test"]);
    const first = await methods["key-package.ensure"]();
    expect(first.relays).toEqual(["wss://a.test"]);

    live.relays = ["wss://b.test"];
    const second = await methods["key-package.ensure"]();
    expect(second).toEqual({
      ref: first.ref,
      identifier: first.identifier,
      relays: ["wss://b.test"],
    });
  });

  it("rotates and purges key packages through the library", async () => {
    const { client, network, methods } = setup(2, ["wss://a.test"]);
    const { ref } = await methods["key-package.ensure"]();

    const rotated = await methods["key-package.rotate"]({ ref });
    expect(rotated.replaced).toBe(ref);
    expect(rotated.ref).not.toBe(ref);
    expect(await client.keyPackages.has(ref)).toBe(false);
    await expect(methods["key-package.rotate"]({ ref })).rejects.toThrow(
      `Key package ${ref} not found. Run key-package list to see key packages`,
    );

    expect(await methods["key-package.purge"]({ refs: [rotated.ref] })).toEqual(
      { purged: [rotated.ref] },
    );
    expect(await client.keyPackages.list()).toEqual([]);
    expect(network.events.at(-1)?.kind).toBe(5);
  });

  it("invite accept reports the consumed key package and its replacement", async () => {
    const relays = ["wss://mock-relay.test"];
    const admin = setup(3, relays);
    const network = admin.network;
    const invitee = setup(4, relays, network);
    const inviteeClient = invitee.client;

    const { ref } = await invitee.methods["key-package.ensure"]();
    const keyPackage = network.events.find(
      (event) => event.kind === ADDRESSABLE_KEY_PACKAGE_KIND,
    )!;
    const group = await admin.client.groups.create("Accept", {
      adminPubkeys: [admin.live.pubkey],
      relays,
    });
    await admin.client.groups.invite(group.id, keyPackage);
    const giftWrap = network.events.find((event) => event.kind === 1059)!;
    await inviteeClient.invites.ingestEvent(giftWrap);
    const invite = await inviteeClient.invites.decryptGiftWrap(giftWrap.id);

    const accepted = await invitee.methods["invite.accept"]({
      inviteId: invite!.id,
    });

    const [replacement] = (await inviteeClient.keyPackages.list()).filter(
      (pkg) => !pkg.used,
    );
    expect(accepted.keyPackage).toEqual({
      consumed: ref,
      replacement: bytesToHex(replacement!.keyPackageRef),
    });
    expect(accepted.keyPackage.replacement).not.toBe(ref);
  });
});

it.skipIf(Number(process.versions.node.split(".")[0]) < 22)(
  "key-package list shows used, nonCurrent and the relay event id",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "marmots-"));
    const db = await openConnection(join(dir, "marmot.sqlite"));
    try {
      const session = openSession(dir, db);
      const database = sqliteDatabase({
        execute: (sql, params = []) => db.prepare(sql).all(...params),
      });
      const network = new MockNetwork();
      const manager = new KeyPackageManager({
        database: database.account,
        signer: testAccount(5).signer,
        network,
        clientId: "5".repeat(64),
      });
      const consumed = await manager.create({ relays: ["wss://a.test"] });
      await manager.markUsed(consumed.keyPackageRef);
      const replacement = await manager.replaceConsumed(consumed.keyPackageRef);
      const eventIds = network.events.map((event) => event.id);

      const listed = await session["key-package.list"]();
      expect(listed).toHaveLength(2);
      expect(listed).toEqual(
        expect.arrayContaining([
          {
            ref: bytesToHex(consumed.keyPackageRef),
            identifier: "5".repeat(64),
            used: true,
            nonCurrent: false,
            eventId: eventIds[0],
          },
          {
            ref: bytesToHex(replacement!.keyPackageRef),
            identifier: "5".repeat(64),
            used: false,
            nonCurrent: false,
            eventId: eventIds[1],
          },
        ]),
      );
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
