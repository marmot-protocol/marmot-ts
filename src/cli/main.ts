#!/usr/bin/env node
import { setTimeout as delay } from "node:timers/promises";
import { text } from "node:stream/consumers";
import { runDaemon, startDaemon } from "./daemon.js";
import { rpc, RpcError, unavailable } from "./rpc.js";
import { profileDirectory } from "./profile.js";
import { args, help, parseCommand } from "./commands.js";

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

async function main() {
  const parsed = args(process.argv.slice(2));
  const { values, positionals } = parsed;
  if (values.help || !positionals.length) {
    process.stdout.write(help);
    return;
  }
  const dir = profileDirectory(values.directory, values.profile);
  const input = await parseCommand(parsed, () => text(process.stdin));
  const { command } = input;
  if (command === "daemon.run") return runDaemon(dir);
  let status;
  try {
    status = await rpc(dir, {
      command: "daemon.status",
      params: { checkBuild: command === "daemon.status" },
    });
  } catch (error) {
    if (!unavailable(error)) throw error;
  }
  const stopped = { running: false, directory: dir };
  let result;
  if (command === "daemon.status") result = status ?? stopped;
  else {
    if (status && (command === "daemon.restart" || command === "daemon.stop")) {
      await stopDaemon(dir);
      status = undefined;
    }
    if (command === "daemon.stop") result = stopped;
    else {
      if (!status) {
        if (
          values["no-autostart"] &&
          command !== "daemon.start" &&
          command !== "daemon.restart"
        )
          throw new RpcError("DAEMON_UNAVAILABLE", "Daemon unavailable");
        status = await startDaemon(dir);
      }
      if (command === "daemon.start" || command === "daemon.restart")
        result = status;
      else if (command === "watch") {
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
      } else {
        result = await rpc(dir, input);
        if (command === "config.set-relays") {
          await stopDaemon(dir);
          await startDaemon(dir);
        }
      }
    }
  }
  console.log(JSON.stringify(result, null, values.json ? undefined : 2));
}

process.stdout.on("error", (error) => {
  if (error.code === "EPIPE") process.exit(1);
  throw error;
});
main().catch((error) => {
  console.error(
    "marmots: " +
      (error instanceof RpcError ? error.code + " " : "") +
      error.message,
  );
  process.exitCode = error.code === "TIMEOUT" ? 2 : 1;
});
