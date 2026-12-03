#!/usr/bin/env node
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { rpc, runDaemon, startDaemon, unavailable } from "./daemon.js";
import { profileDirectory } from "./profile.js";

const commands = [
  "signer.generate",
  "signer.status",
  "group.list",
  "invite.list",
  "key-package.list",
] as const;
const help = `Usage: marmots [-d <directory> | --profile <name>] [--json] [--no-autostart] <command>

daemon start | status | stop | restart | run
signer generate | status
group list
invite list
key-package list

Lists show locally stored records. MARMOTS_HOME selects the profiles root's parent.
`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      directory: { type: "string", short: "d" },
      profile: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      "no-autostart": { type: "boolean" },
    },
  });
  if (values.help || !positionals.length) {
    process.stdout.write(help);
    return;
  }
  const dir = profileDirectory(values.directory, values.profile);
  const command = positionals.join(".");
  if (positionals.length !== 2)
    throw new Error("Expected a noun and verb. See --help");
  if (command === "daemon.run") return runDaemon(dir);
  const method = commands.find((value) => value === command);
  if (
    !method &&
    ![
      "daemon.status",
      "daemon.start",
      "daemon.stop",
      "daemon.restart",
    ].includes(command)
  )
    throw new Error("Unknown command. See --help");
  let status;
  try {
    status = await rpc(dir, "daemon.status");
  } catch (error) {
    if (!unavailable(error)) throw error;
  }
  let result;
  if (command === "daemon.status")
    result = status ?? { running: false, directory: dir };
  else {
    if (status && (command === "daemon.stop" || command === "daemon.restart")) {
      await rpc(dir, "daemon.stop");
      for (let i = 0; i < 100; i++) {
        try {
          await rpc(dir, "daemon.status");
        } catch (error) {
          if (unavailable(error)) {
            status = undefined;
            break;
          }
          throw error;
        }
        await delay(50);
      }
      if (status) throw new Error("Daemon shutdown timed out");
    }
    if (command === "daemon.stop") result = { running: false, directory: dir };
    else {
      if (!status) {
        if (values["no-autostart"] && method)
          throw new Error("Daemon unavailable");
        status = await startDaemon(dir);
      }
      result = method ? await rpc(dir, method) : status;
    }
  }
  console.log(JSON.stringify(result, null, values.json ? undefined : 2));
}

main().catch((error) => {
  console.error("marmots: " + error.message);
  process.exitCode = 1;
});
