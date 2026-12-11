import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  KEY_FILE_ENV,
  mediaKeySource,
  openMediaCache,
  PASSPHRASE_ENV,
  restartMediaKey,
} from "../media-cache.js";

const group = "ab".repeat(32);
const hash = "cd".repeat(32);
const plaintext = new TextEncoder().encode("hello marmot");
const entry = {
  groupId: group,
  hash,
  plaintextSha256: "ef".repeat(32),
  kind: "attachment" as const,
  size: plaintext.length,
  storedAt: 1,
};

describe("media key source", () => {
  it("reads a passphrase and removes it from the environment", () => {
    const env = { [PASSPHRASE_ENV]: "pass phrase" };
    expect(mediaKeySource(undefined, env)).toEqual({
      kind: "passphrase",
      passphrase: "pass phrase",
    });
    expect(PASSPHRASE_ENV in env).toBe(false);
  });

  it("takes a key file from the option or the environment", () => {
    expect(mediaKeySource("/k", {})).toEqual({ kind: "key-file", path: "/k" });
    expect(mediaKeySource(undefined, { [KEY_FILE_ENV]: "/e" })).toEqual({
      kind: "key-file",
      path: "/e",
    });
    expect(mediaKeySource(undefined, {})).toEqual({ kind: "none" });
    expect(() => mediaKeySource(undefined, { [KEY_FILE_ENV]: "" })).toThrow(
      `not an empty ${KEY_FILE_ENV}`,
    );
  });

  it("checks a restart's key before the running daemon is stopped", () => {
    const plain = { encrypted: false, keyFile: null };
    const keyed = { encrypted: true, keyFile: "/run.key" };
    const passphrase = { encrypted: true, keyFile: null };
    expect(restartMediaKey(plain, undefined, {})).toBeUndefined();
    expect(restartMediaKey(undefined, undefined, {})).toBeUndefined();
    expect(restartMediaKey(keyed, undefined, {})).toBe("/run.key");
    expect(restartMediaKey(keyed, "/new.key", {})).toBe("/new.key");
    // The environment's key replaces the running one.
    expect(
      restartMediaKey(keyed, undefined, { [PASSPHRASE_ENV]: "p" }),
    ).toBeUndefined();
    expect(
      restartMediaKey(passphrase, undefined, { [PASSPHRASE_ENV]: "p" }),
    ).toBeUndefined();
    expect(() => restartMediaKey(passphrase, undefined, {})).toThrow(
      `Set ${PASSPHRASE_ENV} to restart it`,
    );
    expect(() =>
      restartMediaKey(plain, "/k", { [PASSPHRASE_ENV]: "p" }),
    ).toThrow("not both");
    expect(() =>
      restartMediaKey(plain, undefined, {
        [PASSPHRASE_ENV]: "p",
        [KEY_FILE_ENV]: "/k",
      }),
    ).toThrow("not both");
    expect(() =>
      restartMediaKey(plain, undefined, { [KEY_FILE_ENV]: "" }),
    ).toThrow(`${KEY_FILE_ENV} is empty`);
  });

  it("refuses an empty passphrase or two key sources, naming no secret", () => {
    expect(() => mediaKeySource(undefined, { [PASSPHRASE_ENV]: "" })).toThrow(
      `${PASSPHRASE_ENV} is empty`,
    );
    const both = () =>
      mediaKeySource("/k", { [PASSPHRASE_ENV]: "do-not-print" });
    expect(both).toThrow("not both");
    try {
      both();
    } catch (error) {
      expect(String(error)).not.toContain("do-not-print");
    }
  });
});

describe("profile media cache", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
  });
  function profile() {
    const dir = mkdtempSync(join(tmpdir(), "marmots-cache-"));
    dirs.push(dir);
    return dir;
  }
  function keyFile(dir: string, content: string | Uint8Array, mode = 0o600) {
    const path = join(dir, "media.key");
    writeFileSync(path, content);
    chmodSync(path, mode);
    return path;
  }
  /** Every stored file of the group, read raw. */
  function storedBodies(dir: string) {
    const groupDir = join(dir, "media", group);
    return readdirSync(groupDir)
      .filter((name) => /^[0-9a-f]{64}$/.test(name))
      .map((name) => readFileSync(join(groupDir, name)));
  }

  it("stores plaintext under media/ without a key", async () => {
    const dir = profile();
    const media = await openMediaCache(dir, { kind: "none" });
    expect(media).toMatchObject({
      directory: join(dir, "media"),
      encrypted: false,
      keyFile: null,
    });
    await media.cache.put(entry, plaintext);
    expect(storedBodies(dir)).toEqual([Buffer.from(plaintext)]);
    await media.close();
  });

  it("encrypts with a hex key file and reopens with the same key", async () => {
    const dir = profile();
    const path = keyFile(dir, "11".repeat(32) + "\n");
    const media = await openMediaCache(dir, { kind: "key-file", path });
    expect(media).toMatchObject({ encrypted: true, keyFile: path });
    await media.cache.put(entry, plaintext);
    const [stored] = storedBodies(dir);
    expect(new TextDecoder().decode(stored!.subarray(0, 8))).toBe("marmotmc");
    expect(stored!.includes(Buffer.from("hello"))).toBe(false);
    await media.close();
    await expect(media.cache.get(group, hash)).rejects.toThrow();

    const again = await openMediaCache(dir, { kind: "key-file", path });
    expect(await again.cache.get(group, hash)).toEqual(plaintext);
    await again.close();
  });

  it("refuses an unencrypted or differently keyed daemon over an encrypted cache", async () => {
    const dir = profile();
    const raw = new Uint8Array(32).fill(7);
    const path = keyFile(dir, raw);
    await (await openMediaCache(dir, { kind: "key-file", path })).close();
    await expect(openMediaCache(dir, { kind: "none" })).rejects.toThrow(
      "media cache is encrypted",
    );
    const other = keyFile(dir, "22".repeat(32));
    await expect(
      openMediaCache(dir, { kind: "key-file", path: other }),
    ).rejects.toThrow("does not match");
    writeFileSync(join(dir, "media", ".encrypted"), "");
    await expect(
      openMediaCache(dir, { kind: "key-file", path: other }),
    ).rejects.toThrow("marker");
    expect(
      readdirSync(join(dir, "media")).filter((n) => n.endsWith(".tmp")),
    ).toEqual([]);
  });

  it("deletes plaintext cached before encryption was turned on", async () => {
    const dir = profile();
    const plain = await openMediaCache(dir, { kind: "none" });
    await plain.cache.put(entry, plaintext);
    const path = keyFile(dir, "33".repeat(32));
    const media = await openMediaCache(dir, { kind: "key-file", path });
    expect(await media.cache.list()).toEqual([]);
    expect(existsSync(join(dir, "media", group, hash))).toBe(false);
    await media.close();
  });

  it("rejects unreadable, public or malformed key files without echoing them", async () => {
    const dir = profile();
    await expect(
      openMediaCache(dir, { kind: "key-file", path: join(dir, "missing") }),
    ).rejects.toThrow("Cannot read the media key file");
    const shared = keyFile(dir, "44".repeat(32), 0o644);
    await expect(
      openMediaCache(dir, { kind: "key-file", path: shared }),
    ).rejects.toThrow("must be private");
    const secret = "not-a-key-" + "x".repeat(20);
    const bad = keyFile(dir, secret);
    const error = await openMediaCache(dir, {
      kind: "key-file",
      path: bad,
    }).catch((e: Error) => e);
    expect(String(error)).toContain("32 raw bytes or 64 hex characters");
    expect(String(error)).not.toContain(secret);
  });

  it("derives a key from a passphrase with a persisted salt", async () => {
    const dir = profile();
    const media = await openMediaCache(dir, {
      kind: "passphrase",
      passphrase: "correct horse",
    });
    expect(media).toMatchObject({ encrypted: true, keyFile: null });
    const salt = readFileSync(join(dir, "media", ".key-salt"));
    expect(salt.length).toBe(16);
    await media.cache.put(entry, plaintext);
    await media.close();

    const again = await openMediaCache(dir, {
      kind: "passphrase",
      passphrase: "correct horse",
    });
    expect(readFileSync(join(dir, "media", ".key-salt"))).toEqual(salt);
    expect(await again.cache.get(group, hash)).toEqual(plaintext);
    await again.close();
    await expect(
      openMediaCache(dir, { kind: "passphrase", passphrase: "wrong horse" }),
    ).rejects.toThrow("does not match");
    // Neither the passphrase nor key material reaches the marker.
    const marker = readFileSync(join(dir, "media", ".encrypted"), "utf8");
    expect(marker).not.toContain("horse");
    expect(Object.keys(JSON.parse(marker))).toEqual(["v", "check"]);
  }, 20000);
});
