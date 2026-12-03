import {
  existsSync,
  linkSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { schnorr } from "@noble/curves/secp256k1.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { sqliteDatabase } from "@internet-privacy/marmot-ts/databases/sqlite";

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
  return {
    "signer.status": () => ({ pubkey: identity() }),
    "signer.generate": () => {
      if (identity()) throw new Error("Signer already exists");
      writeNewJson(signer, {
        type: "private-key",
        secretKey: bytesToHex(schnorr.utils.randomSecretKey()),
      });
      return { pubkey: identity() };
    },
    "group.list": async () =>
      (await database.account.groups.all()).map(({ id, status }) => ({
        id,
        status,
      })),
    "invite.list": async () =>
      (await database.account.invites.byState("unread")).map(
        ({ id, receivedAt }) => ({ id, receivedAt }),
      ),
    "key-package.list": async () =>
      (await database.account.keyPackages.all()).map(
        ({ ref, identifier, used }) => ({ ref, identifier, used }),
      ),
  };
}
