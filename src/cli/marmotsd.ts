#!/usr/bin/env node
import { parseArgs } from "node:util";
import { runDaemon } from "./daemon.js";
import { profileDirectory } from "./profile.js";

async function main() {
  const { values } = parseArgs({
    options: {
      directory: { type: "string", short: "d" },
      profile: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(
      "Usage: marmotsd [-d DIRECTORY | --profile NAME]\nRun the profile daemon in the foreground.",
    );
    return;
  }
  await runDaemon(profileDirectory(values.directory, values.profile));
}

main().catch((error) => {
  console.error("marmotsd: " + error.message);
  process.exitCode = 1;
});
