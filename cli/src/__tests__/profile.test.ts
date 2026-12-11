import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  prepareDirectory,
  profileDirectory,
  userDataDirectory,
} from "../profile.js";
import { openConnection, openSession } from "../session.js";

afterEach(() => vi.unstubAllEnvs());

it("isolates named profiles and accepts an exact disposable directory", () => {
  vi.stubEnv("MARMOTS_HOME", "/tmp/example");
  expect(profileDirectory(undefined, "bob")).toBe("/tmp/example/profiles/bob");
  expect(profileDirectory("/tmp/exact")).toBe("/tmp/exact");
  expect(() => profileDirectory(undefined, "../alice")).toThrow();
  expect(() => profileDirectory("/tmp/exact", "bob")).toThrow();
});

it("defaults to each platform's data directory", () => {
  expect(userDataDirectory({}, "linux", "/home/a")).toBe(
    "/home/a/.local/share",
  );
  expect(userDataDirectory({}, "darwin", "/Users/a")).toBe(
    "/Users/a/Library/Application Support",
  );
  expect(userDataDirectory({ LOCALAPPDATA: "L" }, "win32", "/h")).toBe("L");
  expect(userDataDirectory({ XDG_DATA_HOME: "/x" }, "darwin", "/h")).toBe("/x");
});

it("explains how to fix an unusable profile directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "marmots-"));
  try {
    const file = join(dir, "file");
    writeFileSync(file, "");
    expect(() => profileDirectory(file)).toThrow(
      `Profile directory ${file} is not a directory`,
    );
    expect(() => profileDirectory(join(file, "child"))).toThrow(
      "is not a directory",
    );
    const open = join(dir, "open");
    mkdirSync(open, { mode: 0o755 });
    chmodSync(open, 0o755);
    expect(() => prepareDirectory(open)).toThrow(
      `Run 'chmod 700 ${open}', or remove it and let marmots create it`,
    );
    expect(statSync(open).mode & 0o777).toBe(0o755);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.skipIf(Number(process.versions.node.split(".")[0]) < 22)(
  "binds the database to one signer and rejects a substituted identity",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "marmots-"));
    const db = await openConnection(join(dir, "marmot.sqlite"));
    try {
      const session = openSession(dir, db);
      expect(() => session["signer.status"]()).toThrow(
        expect.objectContaining({ code: "NO_SIGNER" }),
      );
      const { pubkey } = session["signer.generate"]();
      expect(pubkey).toMatch(/^[a-f0-9]{64}$/);
      expect(session["signer.generate"]()).toEqual({ pubkey, created: false });
      expect(openSession(dir, db)["signer.status"]()).toEqual({ pubkey });
      expect(await session["group.list"]()).toEqual([]);
      expect(await session["invite.list"]()).toEqual([]);
      expect(await session["key-package.list"]()).toEqual([]);
      const path = join(dir, "signer.json");
      expect(statSync(path).mode & 0o777).toBe(0o600);
      const saved = JSON.parse(readFileSync(path, "utf8"));
      writeFileSync(
        path,
        JSON.stringify({ ...saved, secretKey: "01".repeat(32) }),
      );
      expect(() => openSession(dir, db)).toThrow("identities differ");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
