import {
  existsSync,
  linkSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { schnorr } from "@noble/curves/secp256k1.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { sqliteDatabase } from "@internet-privacy/marmot-ts/databases/sqlite";

import {
  MarmotClient,
  type Unsubscribable,
} from "@internet-privacy/marmot-ts/client";
import { PrivateKeySigner } from "applesauce-signers/signers/private-key-signer";
import { CliNetwork } from "./network.js";
import { protocolMethods, type LiveSession } from "./protocol-session.js";
import { watchMessages, type WatchOptions, type WatchRecord } from "./watch.js";

interface Connection {
  exec(sql: string): unknown;
  prepare(sql: string): {
    all(...params: unknown[]): Record<string, unknown>[];
  };
  close(): void;
}

export async function openConnection(path: string): Promise<Connection> {
  const moduleName = process.versions.bun ? "bun:sqlite" : "node:sqlite";
  const driver = await import(moduleName);
  return process.versions.bun
    ? new driver.Database(path, { create: true })
    : new driver.DatabaseSync(path);
}

function writeNewJson(path: string, value: unknown) {
  const temp = path + "." + randomUUID();
  writeFileSync(temp, JSON.stringify(value) + "\n", {
    mode: 0o600,
    flag: "wx",
  });
  try {
    linkSync(temp, path);
  } finally {
    unlinkSync(temp);
  }
}

export function openSession(dir: string, db: Connection) {
  db.exec("PRAGMA journal_mode=WAL");
  db.exec(
    "CREATE TABLE IF NOT EXISTS cli_identity (singleton INTEGER PRIMARY KEY CHECK(singleton=1), pubkey TEXT NOT NULL)",
  );
  const signer = join(dir, "signer.json");
  const config = join(dir, "config.json");
  if (!existsSync(config)) writeNewJson(config, { relays: [] });
  const database = sqliteDatabase({
    execute: (sql, params = []) => db.prepare(sql).all(...params),
  });
  function identity() {
    const [owner] = db.prepare("SELECT pubkey FROM cli_identity").all();
    if (!existsSync(signer)) {
      if (owner) throw new Error("Missing signer for the existing database");
      return null;
    }
    const { secretKey } = JSON.parse(readFileSync(signer, "utf8"));
    const pubkey = bytesToHex(schnorr.getPublicKey(hexToBytes(secretKey)));
    if (owner && owner.pubkey !== pubkey)
      throw new Error("Signer and database identities differ");
    if (!owner)
      db.prepare("INSERT INTO cli_identity VALUES (1, ?)").all(pubkey);
    return pubkey;
  }
  identity();
  let live: Promise<LiveSession> | undefined;
  let disposeLive: (() => void) | undefined;
  let closed = false;

  const { relays } = JSON.parse(readFileSync(config, "utf8"));
  if (
    !Array.isArray(relays) ||
    relays.some((r) => typeof r !== "string" || !/^wss?:\/\//.test(r))
  )
    throw new Error(
      "Expected a relays array with ws or wss URLs in config.json",
    );

  async function connect(): Promise<LiveSession> {
    const pubkey = identity();
    if (!pubkey) throw new Error("Generate a signer first");
    if (!relays.length)
      throw new Error("Configure at least one relay with config set-relays");
    const { secretKey } = JSON.parse(readFileSync(signer, "utf8"));
    const account = PrivateKeySigner.fromKey(secretKey);
    db.exec(
      "CREATE TABLE IF NOT EXISTS cli_key_package_slot (singleton INTEGER PRIMARY KEY CHECK(singleton=1), identifier TEXT NOT NULL)",
    );
    const existing = db
      .prepare("SELECT identifier FROM cli_key_package_slot")
      .all()[0];
    const clientId = existing
      ? String(existing.identifier)
      : randomBytes(32).toString("hex");
    if (!existing)
      db.prepare("INSERT INTO cli_key_package_slot VALUES (1, ?)").all(
        clientId,
      );
    const network = new CliNetwork(relays, account);
    const client = new MarmotClient({
      database,
      network,
      signer: account,
      clientId,
    });
    const subscriptions: Unsubscribable[] = [];
    const dispose = () => {
      for (const sub of subscriptions.splice(0)) sub.unsubscribe();
      client.dispose();
      network.close();
    };
    try {
      subscriptions.push(client.groups.connectAll({ fallbackRelays: relays }));
      subscriptions.push(await client.invites.listen(relays));
      await client.groups.loadAll();
      if (closed) throw new Error("Session closed");
      disposeLive = dispose;
      return { client, network, relays, pubkey };
    } catch (error) {
      dispose();
      throw error;
    }
  }
  function getLive() {
    if (closed) throw new Error("Session closed");
    return (live ??= connect().catch((error) => {
      live = undefined;
      throw error;
    }));
  }

  return {
    ...protocolMethods(getLive),
    async start() {
      if (identity() && relays.length) await getLive();
    },
    async close() {
      closed = true;
      await live?.catch(() => undefined);
      disposeLive?.();
    },
    async watch(
      groupId: string,
      options: WatchOptions,
      signal: AbortSignal,
      deliver: (record: WatchRecord) => Promise<void>,
    ) {
      const { client, pubkey } = await getLive();
      const group = await client.groups.get(groupId);
      return watchMessages(
        database.messageFeed,
        group,
        pubkey,
        options,
        signal,
        deliver,
      );
    },
    "signer.status": () => ({ pubkey: identity() }),
    "signer.generate": () => {
      if (identity()) throw new Error("Signer already exists");
      writeNewJson(signer, {
        type: "private-key",
        secretKey: bytesToHex(schnorr.utils.randomSecretKey()),
      });
      if (relays.length)
        void getLive().catch((error) =>
          console.error("Marmot session startup failed:", error.message),
        );
      return { pubkey: identity() };
    },
    "group.list": async () =>
      (await database.account.groups.all()).map(({ id, status }) => ({
        id,
        groupId: id,
        status,
      })),
    "invite.list": async () =>
      (await database.account.invites.byState("unread")).map(
        ({ id, receivedAt, rumor }) => ({
          id,
          inviteId: id,
          receivedAt,
          inviter: rumor?.pubkey,
        }),
      ),
    "key-package.list": async () =>
      (await database.account.keyPackages.all()).map(
        ({ ref, identifier, used }) => ({ ref, identifier, used }),
      ),
  };
}
