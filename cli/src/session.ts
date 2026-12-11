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
  createBlossomMediaTransport,
  KeyPackageStore,
  MarmotClient,
  type MediaCacheBackend,
  type Unsubscribable,
} from "@internet-privacy/marmot-ts/client";
import { PrivateKeySigner } from "applesauce-signers/signers/private-key-signer";
import { CliNetwork } from "./network.js";
import { protocolMethods, type LiveSession } from "./protocol-session.js";
import { RpcError } from "./rpc.js";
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

function noSigner() {
  return new RpcError(
    "NO_SIGNER",
    "This profile has no signer. Run signer generate",
  );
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

export function openSession(
  dir: string,
  db: Connection,
  options: {
    /** Downloaded and sent media; the library's in-memory cache when omitted. */
    mediaCache?: MediaCacheBackend;
  } = {},
) {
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
    if (!pubkey) throw noSigner();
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
      ...(options.mediaCache ? { mediaCache: options.mediaCache } : {}),
      // Local development and tests only: also reach loopback Blossom servers.
      ...(process.env.MARMOTS_ALLOW_LOOPBACK_MEDIA === "1"
        ? {
            mediaTransport: createBlossomMediaTransport({
              signer: account,
              allowDestination: (url) =>
                url.protocol === "https:" ||
                ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname),
            }),
          }
        : {}),
    });
    const subscriptions: Unsubscribable[] = [];
    const dispose = () => {
      for (const sub of subscriptions.splice(0)) sub.unsubscribe();
      client.dispose();
      network.close();
    };
    try {
      // Runtime diagnostics go to stderr, which a started daemon writes to daemon.log.
      const reason = (error: unknown) =>
        error instanceof Error ? error.message : String(error);
      // A broken group must not take the daemon down: log it and keep going.
      client.groups.on("loadFailed", (groupId, error) =>
        console.error(
          `marmotsd: group ${bytesToHex(groupId)} failed to load: ${reason(error)}`,
        ),
      );
      client.groups.on("rejected", (groupId, event, why) =>
        console.error(
          `marmotsd: group ${bytesToHex(groupId)} rejected event ${event.id}: ${why}`,
        ),
      );
      client.groups.on("ingestResult", (groupId, result) => {
        const group = `marmotsd: group ${bytesToHex(groupId)}`;
        if (result.kind === "unreadable")
          console.error(
            `${group} could not read event ${result.event.id}: ${reason(result.errors[0])}`,
          );
        else if (result.kind === "rejected")
          console.error(
            `${group} rejected event ${result.event.id}: ${result.reason ?? "unauthorized"}`,
          );
        else if (result.kind === "refused")
          console.error(
            `${group} is holding event ${result.event.id} in memory: ingestion pool full`,
          );
      });
      client.groups.on("subscriptionEnded", (groupId, error) =>
        console.error(
          `marmotsd: group ${bytesToHex(groupId)} live subscription ${error === undefined ? "closed" : `failed: ${reason(error)}`}; resubscribing`,
        ),
      );
      client.groups.on("removed", (groupId) =>
        console.error(`marmotsd: removed from group ${bytesToHex(groupId)}`),
      );
      client.groups.on("disbanded", (groupId) =>
        console.error(`marmotsd: group ${bytesToHex(groupId)} was disbanded`),
      );
      client.groups.connectAll({ fallbackRelays: relays });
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
    "signer.status": () => {
      const pubkey = identity();
      if (!pubkey) throw noSigner();
      return { pubkey };
    },
    /** Idempotent: an existing signer is kept and reported with `created: false`. */
    "signer.generate": () => {
      const existing = identity();
      if (existing) return { pubkey: existing, created: false };
      try {
        writeNewJson(signer, {
          type: "private-key",
          secretKey: bytesToHex(schnorr.utils.randomSecretKey()),
        });
      } catch (error) {
        // A concurrent generate won the race: report its signer.
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        return { pubkey: identity()!, created: false };
      }
      if (relays.length)
        void getLive().catch((error) =>
          console.error("Marmot session startup failed:", error.message),
        );
      return { pubkey: identity()!, created: true };
    },
    "group.list": async () =>
      (await database.account.groups.all()).map(({ id, status }) => ({
        groupId: id,
        status,
      })),
    "invite.list": async () =>
      (await database.account.invites.byState("unread")).map(
        ({ id, rumor }) => ({
          inviteId: id,
          // The inviter's timestamp on the Welcome, not when this daemon received it.
          createdAt: rumor?.created_at,
          inviter: rumor?.pubkey,
        }),
      ),
    // A refreshed slot keeps its used packages, so several refs can share an
    // identifier; eventId is the relay event that invites name.
    "key-package.list": async () =>
      (await new KeyPackageStore(database.account).list()).map(
        ({ keyPackageRef, identifier, used, nonCurrent, published = [] }) => ({
          ref: bytesToHex(keyPackageRef),
          identifier,
          used: used === true,
          nonCurrent: nonCurrent === true,
          eventId: published.at(-1)?.id ?? null,
        }),
      ),
  };
}
