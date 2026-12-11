import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { runDaemon } from "../daemon.js";
import { rpc } from "../rpc.js";

const sqlite = await import("node:sqlite").catch(() => undefined);
let dir: string | undefined;

afterEach(() => {
  vi.restoreAllMocks();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

it.skipIf(!sqlite)(
  "announces itself on stderr and refuses a second daemon for the same profile",
  async () => {
    dir = mkdtempSync(join(tmpdir(), "msd-"));
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const stdout = vi.spyOn(console, "log");
    const first = runDaemon(dir);
    let status;
    for (let attempt = 0; attempt < 100 && !status; attempt++) {
      status = await rpc(dir, { command: "daemon.status", params: {} }).catch(
        () => undefined,
      );
      if (!status) await delay(50);
    }
    try {
      expect(status).toMatchObject({ running: true, pid: process.pid });
      expect(stderr).toHaveBeenCalledWith(
        `marmotsd: serving profile ${dir} (pid ${process.pid})`,
      );
      expect(stdout).not.toHaveBeenCalled();
      await expect(runDaemon(dir)).rejects.toMatchObject({
        code: "DAEMON_RUNNING",
        message: `A daemon is already running for this profile (pid ${process.pid})`,
      });
    } finally {
      await rpc(dir, { command: "daemon.stop", params: {} });
      await first;
    }
    expect(stderr).toHaveBeenCalledWith(
      `marmotsd: stopping (pid ${process.pid})`,
    );
  },
);

it.skipIf(!sqlite)(
  "rejects blank and empty group names with the same code and logs each failure",
  async () => {
    dir = mkdtempSync(join(tmpdir(), "msd-"));
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const daemon = runDaemon(dir);
    for (let attempt = 0; attempt < 100; attempt++) {
      if (
        await rpc(dir, { command: "daemon.status", params: {} }).then(
          () => true,
          () => false,
        )
      )
        break;
      await delay(50);
    }
    try {
      for (const name of ["", "   "])
        await expect(
          rpc(dir, { command: "group.create", params: { name } }),
        ).rejects.toMatchObject({
          code: "BAD_REQUEST",
          message: "Expected a group name",
        });
      expect(stderr).toHaveBeenCalledWith(
        "marmotsd: group.create failed: BAD_REQUEST Expected a group name",
      );
    } finally {
      await rpc(dir, { command: "daemon.stop", params: {} });
      await daemon;
    }
  },
);
