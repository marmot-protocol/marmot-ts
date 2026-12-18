import {
  mkdtemp,
  rm,
  readFile,
  readdir,
  stat,
  symlink,
  utimes,
  writeFile,
  mkdir,
} from "node:fs/promises";
import * as fsPromises from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { runMediaCacheConformance } from "../../../client/media/__tests__/media-cache-conformance.js";
import { encryptedMediaCache } from "../../../client/media/encrypted-media-cache.js";
import type { MediaCacheEntry } from "../../../client/media/media-cache.js";
import { fileSystemMediaCache } from "../index.js";

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, rename: vi.fn(actual.rename) };
});

const roots: string[] = [];
async function directory() {
  const root = await mkdtemp(join(tmpdir(), "marmot-media-"));
  roots.push(root);
  return join(root, "media");
}
afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

runMediaCacheConformance("filesystem", async () =>
  fileSystemMediaCache({ directory: await directory() }),
);
runMediaCacheConformance("encrypted filesystem", async () =>
  encryptedMediaCache(fileSystemMediaCache({ directory: await directory() }), {
    key: new Uint8Array(32).fill(5),
  }),
);

const G = "ab".repeat(32);
const H = "cd".repeat(32);
const H2 = "ef".repeat(32);
const posix = process.platform !== "win32";

function entry(hash = H, size = 3): Omit<MediaCacheEntry, "lastAccessedAt"> {
  return {
    groupId: G,
    hash,
    plaintextSha256: "11".repeat(32),
    kind: "attachment",
    size,
    storedAt: 1234,
  };
}

const old = async (path: string) => {
  const twoHoursAgo = (Date.now() - 2 * 60 * 60 * 1000) / 1000;
  await utimes(path, twoHoursAgo, twoHoursAgo);
};

describe("fileSystemMediaCache", () => {
  it("writes the flat layout with private modes, sidecar before body", async () => {
    const root = await directory();
    const cache = fileSystemMediaCache({ directory: root });
    const rename = vi.mocked(fsPromises.rename);
    rename.mockClear();
    await cache.put(entry(), Uint8Array.of(1, 2, 3));
    expect((await readdir(root)).sort()).toEqual([G]);
    expect((await readdir(join(root, G))).sort()).toEqual([H, `${H}.json`]);
    expect(new Uint8Array(await readFile(join(root, G, H)))).toEqual(
      Uint8Array.of(1, 2, 3),
    );
    expect(
      JSON.parse(await readFile(join(root, G, `${H}.json`), "utf8")),
    ).toEqual({
      v: 1,
      kind: "attachment",
      plaintextSha256: "11".repeat(32),
      size: 3,
      storedAt: 1234,
    });
    // Each file lands by renaming a private temporary file; sidecar first.
    expect(
      rename.mock.calls.map(([from, to]) => [String(from), String(to)]),
    ).toEqual([
      [
        expect.stringMatching(
          new RegExp(`/\\.${H}\\.json\\.[0-9a-f]{16}\\.tmp$`),
        ),
        join(root, G, `${H}.json`),
      ],
      [
        expect.stringMatching(new RegExp(`/\\.${H}\\.[0-9a-f]{16}\\.tmp$`)),
        join(root, G, H),
      ],
    ]);
    if (posix) {
      expect((await stat(root)).mode & 0o777).toBe(0o700);
      expect((await stat(join(root, G))).mode & 0o777).toBe(0o700);
      expect((await stat(join(root, G, H))).mode & 0o777).toBe(0o600);
      expect((await stat(join(root, G, `${H}.json`))).mode & 0o777).toBe(0o600);
    }
    expect(cache.path(G, H)).toBe(join(root, G, H));
    expect(() => cache.path(G, "../x")).toThrow(/lowercase hex/);
  });

  it("reports the sidecar's plaintext size and the body's mtime", async () => {
    const root = await directory();
    const cache = fileSystemMediaCache({ directory: root });
    await cache.put(entry(H, 2), Uint8Array.of(1, 2, 3, 4, 5));
    const later = Date.now() + 60_000;
    await cache.touch!(G, H, later);
    // Never backwards.
    await cache.touch!(G, H, 5_000_000);
    expect(await cache.list(G)).toEqual([
      { ...entry(H, 2), lastAccessedAt: later },
    ]);
  });

  it("keeps a body's old sidecar and body when a write fails", async () => {
    const root = await directory();
    const cache = fileSystemMediaCache({ directory: root });
    await cache.put(entry(), Uint8Array.of(1));
    const rename = vi.mocked(fsPromises.rename);
    rename.mockRejectedValueOnce(
      Object.assign(new Error("full"), { code: "ENOSPC" }),
    );
    await expect(cache.put(entry(), Uint8Array.of(2, 2))).rejects.toThrow(
      /full/,
    );
    expect(await cache.get(G, H)).toEqual(Uint8Array.of(1));
    // The failed temporary file is gone.
    expect((await readdir(join(root, G))).sort()).toEqual([H, `${H}.json`]);
  });

  it("ignores foreign names, symlinks and non-hex directories, and keeps the root's own files", async () => {
    const root = await directory();
    const cache = fileSystemMediaCache({ directory: root });
    await cache.put(entry(), Uint8Array.of(1));
    const outside = join(root, "..", "secret");
    await writeFile(outside, "secret");
    await writeFile(join(root, ".key-salt"), "salt");
    await writeFile(join(root, G, "notes.txt"), "x");
    await mkdir(join(root, "not-a-group"));
    // Uppercase hex is not a valid entry name. Keep it distinct from H2 even
    // when compared case-insensitively, as on macOS (APFS) and Windows.
    await mkdir(join(root, G, "0F".repeat(32)));
    if (posix) {
      await symlink(outside, join(root, G, H2));
      await writeFile(
        join(root, G, `${H2}.json`),
        JSON.stringify({
          v: 1,
          kind: "attachment",
          plaintextSha256: "11".repeat(32),
          size: 6,
          storedAt: 1,
        }),
      );
      const linkedGroup = "12".repeat(32);
      await mkdir(join(root, "..", "elsewhere"));
      await symlink(join(root, "..", "elsewhere"), join(root, linkedGroup));
      expect(await cache.get(G, H2)).toBeUndefined();
      expect(await cache.getStream!(G, H2)).toBeUndefined();
      expect(await cache.get(linkedGroup, H)).toBeUndefined();
      await expect(
        cache.put({ ...entry(), groupId: linkedGroup }, Uint8Array.of(1)),
      ).rejects.toThrow(/not a directory/);
      expect(await readdir(join(root, "..", "elsewhere"))).toEqual([]);
    }
    expect((await cache.list()).map((e) => e.hash)).toEqual([H]);
    expect(await cache.groups()).toEqual([G]);
    expect(await cache.sweep()).toEqual({ removed: 0 });
    await cache.clear();
    expect(await readFile(join(root, ".key-salt"), "utf8")).toBe("salt");
    expect(await readFile(outside, "utf8")).toBe("secret");
    expect(await cache.list()).toEqual([]);
  });

  it.runIf(posix)(
    "never opens FIFOs or follows symlinks when reading, touching or sweeping",
    async () => {
      const root = await directory();
      const cache = fileSystemMediaCache({ directory: root });
      await cache.put(entry(), Uint8Array.of(1));
      const dir = join(root, G);
      execFileSync("mkfifo", [join(dir, H2)]);
      execFileSync("mkfifo", [join(dir, `${H}.json.fifo`)]);
      const fifoSidecarBody = "34".repeat(32);
      await writeFile(join(dir, fifoSidecarBody), "x");
      execFileSync("mkfifo", [join(dir, `${fifoSidecarBody}.json`)]);
      expect(await cache.get(G, H2)).toBeUndefined();
      expect(await cache.getStream!(G, H2)).toBeUndefined();
      expect((await cache.list(G)).map((e) => e.hash)).toEqual([H]);
      // The body whose sidecar is a FIFO has no readable metadata.
      expect(await cache.sweep(G)).toEqual({ removed: 1 });

      const outside = join(root, "..", "touched");
      await writeFile(outside, "x");
      const before = (await stat(outside)).mtimeMs;
      const linked = "56".repeat(32);
      await symlink(outside, join(dir, linked));
      await cache.touch!(G, linked, Date.now() + 3_600_000);
      expect((await stat(outside)).mtimeMs).toBe(before);
    },
  );

  it("sweeps orphan sidecars, corrupt bodies and stale temporary files", async () => {
    const root = await directory();
    const cache = fileSystemMediaCache({ directory: root });
    await cache.put(entry(), Uint8Array.of(1));
    const dir = join(root, G);
    const orphan = join(dir, `${H2}.json`);
    const youngOrphan = join(dir, `${"34".repeat(32)}.json`);
    const corrupt = join(dir, "56".repeat(32));
    const badSidecarBody = join(dir, "78".repeat(32));
    const staleTmp = join(dir, `.${H}.0123456789abcdef.tmp`);
    const youngTmp = join(dir, `.${H}.json.fedcba9876543210.tmp`);
    for (const path of [
      orphan,
      youngOrphan,
      corrupt,
      badSidecarBody,
      staleTmp,
      youngTmp,
    ])
      await writeFile(path, "{}");
    await writeFile(`${badSidecarBody}.json`, "not json");
    await old(orphan);
    await old(staleTmp);
    // Debris is invisible to list().
    expect((await cache.list(G)).map((e) => e.hash)).toEqual([H]);
    expect(await cache.sweep(G)).toEqual({ removed: 4 });
    expect((await readdir(dir)).sort()).toEqual(
      [
        H,
        `${H}.json`,
        `${"34".repeat(32)}.json`,
        `${"78".repeat(32)}.json`,
        `.${H}.json.fedcba9876543210.tmp`,
      ].sort(),
    );
    expect(await cache.get(G, H)).toEqual(Uint8Array.of(1));
  });

  it("clears one group's directory", async () => {
    const root = await directory();
    const cache = fileSystemMediaCache({ directory: root });
    await cache.put(entry(), Uint8Array.of(1));
    await cache.put({ ...entry(), groupId: "cc".repeat(32) }, Uint8Array.of(2));
    await cache.clear(G);
    expect(await readdir(root)).toEqual(["cc".repeat(32)]);
  });

  it("streams large bodies in pieces", async () => {
    const cache = fileSystemMediaCache({ directory: await directory() });
    const body = Uint8Array.from({ length: 200_000 }, (_, i) => i & 0xff);
    await cache.put(entry(H, body.length), body);
    const reader = (await cache.getStream!(G, H))!.getReader();
    const pieces: Uint8Array[] = [];
    for (let r = await reader.read(); !r.done; r = await reader.read())
      pieces.push(r.value);
    expect(pieces.length).toBeGreaterThan(1);
    expect(new Uint8Array(pieces.flatMap((p) => [...p]))).toEqual(body);
  });

  it("requires a directory", () => {
    expect(() => fileSystemMediaCache({ directory: "" })).toThrow(/directory/);
  });
});
