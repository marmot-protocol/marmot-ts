import { setTimeout as delay } from "node:timers/promises";
import { UsageError } from "./arguments.js";
import type { Input } from "./contract.js";
import type { GlobalOptions } from "./context.js";
import { runDaemon, startDaemon } from "./daemon.js";
import { restartMediaKey } from "./media-cache.js";
import { profileDirectory } from "./profile.js";
import { rpc, RpcError, unavailable } from "./rpc.js";

async function stopDaemon(dir: string) {
  await rpc(dir, { command: "daemon.stop", params: {} });
  for (let attempt = 0; attempt < 160; attempt++) {
    try {
      await rpc(dir, { command: "daemon.status", params: {} });
    } catch (error) {
      if (unavailable(error)) return;
      throw error;
    }
    await delay(50);
  }
  throw new Error("Daemon shutdown timed out");
}

function sameRelays(a: string[], b: string[]) {
  const set = new Set(a);
  return a.length === b.length && b.every((relay) => set.has(relay));
}

function print(result: unknown, globals: GlobalOptions) {
  console.log(JSON.stringify(result, null, globals.json ? undefined : 2));
}

/**
 * Runs a parsed command against the profile daemon: starts it when needed
 * (unless --no-autostart), warns when it is stale, handles the daemon
 * lifecycle commands, and prints the result as JSON.
 */
export async function run(input: Input, globals: GlobalOptions) {
  let dir: string;
  try {
    dir = profileDirectory(globals.directory, globals.profile);
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const { command } = input;
  const mediaKeyFile =
    input.command === "daemon.start" ||
    input.command === "daemon.run" ||
    input.command === "daemon.restart"
      ? input.params.mediaKeyFile
      : undefined;
  if (command === "daemon.run") return runDaemon(dir, { mediaKeyFile });
  let status;
  try {
    status = await rpc(dir, {
      command: "daemon.status",
      params: { checkBuild: true },
    });
  } catch (error) {
    if (!unavailable(error)) throw error;
  }
  // daemon status/start/restart report `stale` themselves; stop removes the daemon.
  if (status?.stale && !command.startsWith("daemon.")) {
    const message =
      "The running daemon is from an older build and may lack newer commands. Run 'marmots daemon restart' to load this build";
    console.error(
      globals.json
        ? JSON.stringify({ warning: { code: "DAEMON_STALE", message } })
        : "marmots: warning: " + message,
    );
  }
  const stopped = { running: false, directory: dir };
  if (command === "daemon.start" && status && mediaKeyFile !== undefined)
    throw new RpcError(
      "DAEMON_RUNNING",
      "The daemon is already running and keeps its media key. Run 'marmots daemon restart --media-key-file PATH' to change it",
    );
  // A restart keeps the running daemon's media key file unless given another
  // key; checked before the running daemon is stopped.
  const running = status?.mediaCache as
    { encrypted: boolean; keyFile: string | null } | undefined;
  const restartKeyFile = () => restartMediaKey(running, mediaKeyFile);
  if (command === "daemon.status") return print(status ?? stopped, globals);
  if (status && (command === "daemon.restart" || command === "daemon.stop")) {
    if (command === "daemon.restart") restartKeyFile();
    await stopDaemon(dir);
    status = undefined;
  }
  if (command === "daemon.stop") return print(stopped, globals);
  if (!status) {
    if (
      !globals.autostart &&
      command !== "daemon.start" &&
      command !== "daemon.restart"
    )
      throw new RpcError(
        "DAEMON_UNAVAILABLE",
        "Daemon is not running. Run 'marmots daemon start', or drop --no-autostart",
      );
    status = await startDaemon(
      dir,
      command === "daemon.start" || command === "daemon.restart"
        ? restartKeyFile()
        : undefined,
    );
  }
  if (command === "daemon.start" || command === "daemon.restart")
    return print(
      await rpc(dir, {
        command: "daemon.status",
        params: { checkBuild: true },
      }),
      globals,
    );
  if (input.command === "watch") {
    await rpc(
      dir,
      input,
      (record) =>
        new Promise<void>((resolve, reject) => {
          process.stdout.write(JSON.stringify(record) + "\n", (error) =>
            error ? reject(error) : resolve(),
          );
        }),
    );
    return;
  }
  if (input.command === "config.set-relays") {
    const before = await rpc(dir, { command: "config.get", params: {} });
    // Refuse before saving relays that would need a restart we cannot do.
    const keyFile = sameRelays(before.relays, input.params.relays)
      ? undefined
      : restartKeyFile();
    const result = await rpc(dir, input);
    if (!sameRelays(before.relays, result.relays)) {
      await stopDaemon(dir);
      await startDaemon(dir, keyFile ?? restartKeyFile());
    }
    return print(result, globals);
  }
  print(await rpc(dir, input), globals);
}
