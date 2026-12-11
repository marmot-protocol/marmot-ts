import { randomUUID } from "node:crypto";
import { link, mkdir, open, readFile, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import {
  encryptedMediaCache,
  mediaCacheKeyFromPassphrase,
  type MediaCacheBackend,
} from "@internet-privacy/marmot-ts/client";
import { fileSystemMediaCache } from "@internet-privacy/marmot-ts/databases/filesystem";
import { RpcError } from "./rpc.js";

/** Environment variable holding the media cache passphrase. */
export const PASSPHRASE_ENV = "MARMOTS_MEDIA_PASSPHRASE";
/** Environment variable naming a media key file, for daemons started on demand. */
export const KEY_FILE_ENV = "MARMOTS_MEDIA_KEY_FILE";

/** How the daemon's media cache key is supplied. Never logged or returned. */
export type MediaKeySource =
  | { kind: "none" }
  | { kind: "key-file"; path: string }
  | { kind: "passphrase"; passphrase: string };

/** The daemon's media cache, as opened by {@link openMediaCache}. */
export interface CliMediaCache {
  cache: MediaCacheBackend;
  directory: string;
  encrypted: boolean;
  /** The key file in use, so a restart can reuse it; a path, not a secret. */
  keyFile: string | null;
  /** Wipes the key from memory (encrypted caches). */
  close(): Promise<void>;
}

/**
 * Reads the key source from `--media-key-file` or the environment, removing
 * the passphrase from this process's environment once read.
 */
export function mediaKeySource(
  keyFile: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): MediaKeySource {
  const passphrase = env[PASSPHRASE_ENV];
  delete env[PASSPHRASE_ENV];
  const path = keyFile ?? env[KEY_FILE_ENV];
  if (path !== undefined && passphrase !== undefined)
    throw new Error(
      `Use either a media key file or ${PASSPHRASE_ENV}, not both`,
    );
  if (path !== undefined) {
    if (!path)
      throw new Error(
        `Expected a media key file path, not an empty ${KEY_FILE_ENV}`,
      );
    return { kind: "key-file", path: resolve(path) };
  }
  if (passphrase !== undefined) {
    if (!passphrase) throw new Error(`${PASSPHRASE_ENV} is empty`);
    return { kind: "passphrase", passphrase };
  }
  return { kind: "none" };
}

/**
 * The key file a restarted daemon gets, or an error when the restart would
 * fail to open the media cache: an encrypted cache needs its key file or
 * MARMOTS_MEDIA_PASSPHRASE, and the two cannot be combined.
 */
export function restartMediaKey(
  running: { encrypted: boolean; keyFile: string | null } | undefined,
  explicit: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const passphrase = env[PASSPHRASE_ENV] !== undefined;
  const envKeyFile = env[KEY_FILE_ENV] !== undefined;
  if (env[KEY_FILE_ENV] === "" || env[PASSPHRASE_ENV] === "")
    throw new RpcError(
      "BAD_REQUEST",
      `${env[KEY_FILE_ENV] === "" ? KEY_FILE_ENV : PASSPHRASE_ENV} is empty`,
    );
  if (passphrase && (explicit !== undefined || envKeyFile))
    throw new RpcError(
      "BAD_REQUEST",
      `Use either a media key file or ${PASSPHRASE_ENV}, not both`,
    );
  // A passphrase or key file in the environment replaces the running key.
  if (explicit !== undefined || passphrase || envKeyFile) return explicit;
  if (running?.keyFile) return running.keyFile;
  if (running?.encrypted)
    throw new RpcError(
      "MEDIA_KEY_REQUIRED",
      `The daemon's media cache is encrypted with a passphrase. Set ${PASSPHRASE_ENV} to restart it`,
    );
  return undefined;
}

/** 32 raw bytes, or 64 hex characters with optional surrounding whitespace. */
async function readKeyFile(path: string): Promise<Uint8Array> {
  const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
    throw new Error(
      `Cannot read the media key file ${path}: ${error.code ?? error.message}`,
    );
  });
  if (!info.isFile())
    throw new Error(`The media key file ${path} is not a regular file`);
  if (process.platform !== "win32" && info.mode & 0o077)
    throw new Error(
      `The media key file ${path} must be private. Run 'chmod 600 ${path}'`,
    );
  const raw = await readFile(path);
  try {
    if (raw.length === 32) return new Uint8Array(raw);
    const text = raw.toString("latin1").trim();
    if (/^[0-9a-fA-F]{64}$/.test(text)) return hexToBytes(text.toLowerCase());
    throw new Error(
      `The media key file ${path} must hold 32 raw bytes or 64 hex characters`,
    );
  } finally {
    raw.fill(0);
  }
}

/**
 * Creates `path` with `data` unless it exists, never leaving a partial file:
 * written to a private temporary file, synced, then linked into place.
 */
async function writeOnce(path: string, data: Uint8Array | string) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(temp, "wx", 0o600);
    try {
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
    await link(temp, path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
  } finally {
    await rm(temp, { force: true });
  }
}

/** The profile's random scrypt salt, created on first use. Not secret. */
async function keySalt(directory: string): Promise<Uint8Array> {
  const path = join(directory, ".key-salt");
  await writeOnce(path, crypto.getRandomValues(new Uint8Array(16)));
  const salt = new Uint8Array(await readFile(path));
  if (salt.length < 16)
    throw new Error(
      `The media key salt ${path} is damaged. Remove ${directory} to start a new media cache`,
    );
  return salt;
}

/** A value that identifies the key without revealing it. */
function keyCheck(key: Uint8Array): string {
  return bytesToHex(
    hmac(sha256, key, utf8ToBytes("marmots media cache key check v1")),
  );
}

/**
 * Records that this cache is encrypted, and under which key, so a daemon
 * never writes plaintext into it, nor mixes in bodies under another key.
 */
async function checkMarker(
  directory: string,
  key: Uint8Array | undefined,
  inner: MediaCacheBackend,
): Promise<void> {
  const path = join(directory, ".encrypted");
  let recorded: string | undefined;
  try {
    const marker = JSON.parse(await readFile(path, "utf8")) as {
      check?: unknown;
    };
    recorded = typeof marker.check === "string" ? marker.check : "";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") recorded = "";
  }
  const remove = `To start a new, re-downloadable media cache, stop the daemon and remove ${directory}`;
  if (!key) {
    if (recorded !== undefined)
      throw new Error(
        `This profile's media cache is encrypted. Set ${PASSPHRASE_ENV} or pass --media-key-file. ${remove}`,
      );
    return;
  }
  const check = keyCheck(key);
  if (recorded === undefined) {
    // Turning encryption on: drop plaintext bodies cached before.
    await inner.clear();
    await writeOnce(path, JSON.stringify({ v: 1, check }) + "\n");
    // Another writer may have won; compare with what is there now.
    return checkMarker(directory, key, inner);
  }
  if (!recorded)
    throw new Error(`The media cache marker ${path} is unreadable. ${remove}`);
  if (recorded !== check)
    throw new Error(
      `The media key does not match this profile's encrypted media cache. ${remove}`,
    );
}

/**
 * Opens `<profile>/media` as a filesystem media cache, encrypted at rest when
 * a key file or passphrase is given. The plaintext cache refuses to open over
 * an encrypted one.
 */
export async function openMediaCache(
  profileDir: string,
  source: MediaKeySource,
): Promise<CliMediaCache> {
  const directory = join(profileDir, "media");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const inner = fileSystemMediaCache({ directory });
  if (source.kind === "none") {
    await checkMarker(directory, undefined, inner);
    return {
      cache: inner,
      directory,
      encrypted: false,
      keyFile: null,
      close: async () => {},
    };
  }
  const key =
    source.kind === "key-file"
      ? await readKeyFile(source.path)
      : await mediaCacheKeyFromPassphrase(
          source.passphrase,
          await keySalt(directory),
        );
  try {
    await checkMarker(directory, key, inner);
    const cache = encryptedMediaCache(inner, { key });
    return {
      cache,
      directory,
      encrypted: true,
      keyFile: source.kind === "key-file" ? source.path : null,
      close: () => cache.close!(),
    };
  } finally {
    // The wrapper keeps its own copy.
    key.fill(0);
  }
}
