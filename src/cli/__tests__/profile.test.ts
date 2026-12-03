import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { profileDirectory } from "../profile.js";
import { openConnection, openSession } from "../session.js";

afterEach(() => vi.unstubAllEnvs());

it("isolates named profiles and accepts an exact disposable directory", () => {
  vi.stubEnv("MARMOTS_HOME", "/tmp/example");
  expect(profileDirectory(undefined, "bob")).toBe("/tmp/example/profiles/bob");
  expect(profileDirectory("/tmp/exact")).toBe("/tmp/exact");
  expect(() => profileDirectory(undefined, "../alice")).toThrow();
  expect(() => profileDirectory("/tmp/exact", "bob")).toThrow();
});

it.skipIf(Number(process.versions.node.split(".")[0]) < 22)(
  "binds the database to one signer and rejects a substituted identity",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "marmots-"));
    const db = await openConnection(join(dir, "marmot.sqlite"));
    try {
      const session = openSession(dir, db);
      const signer = session["signer.generate"]();
      expect(signer.pubkey).toMatch(/^[a-f0-9]{64}$/);
      expect(() => session["signer.generate"]()).toThrow("already exists");
      expect(openSession(dir, db)["signer.status"]()).toEqual(signer);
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
