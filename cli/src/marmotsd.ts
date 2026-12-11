#!/usr/bin/env node
import { resolve } from "node:path";
import { Command, CommanderError, Option } from "@commander-js/extra-typings";
import { runDaemon } from "./daemon.js";
import { profileDirectory } from "./profile.js";

const program = new Command("marmotsd")
  .description("Run the profile daemon in the foreground.")
  .addOption(
    new Option("-d, --directory <dir>", "Use exactly this profile directory"),
  )
  .addOption(
    new Option(
      "--profile <name>",
      "Use the named profile under $MARMOTS_HOME/profiles",
    ).conflicts("directory"),
  )
  .addOption(
    new Option(
      "--media-key-file <path>",
      "Encrypt the media cache with the key in PATH",
    ).argParser((path) => resolve(path)),
  )
  .addHelpText(
    "after",
    `
--media-key-file encrypts the media cache with the key in PATH (32 raw bytes or
64 hex characters, mode 600); MARMOTS_MEDIA_KEY_FILE names it too. Or set
MARMOTS_MEDIA_PASSPHRASE to derive the key from a passphrase.`,
  )
  .helpOption("-h, --help", "Show help")
  .exitOverride()
  .action(({ directory, profile, mediaKeyFile }) =>
    runDaemon(profileDirectory(directory, profile), { mediaKeyFile }),
  );

process.stdout.on("error", (error) => {
  if (error.code === "EPIPE") process.exit(1);
  throw error;
});

program.parseAsync(process.argv.slice(2), { from: "user" }).catch((error) => {
  if (error instanceof CommanderError) {
    process.exitCode = error.exitCode;
    return;
  }
  console.error("marmotsd: " + error.message);
  process.exitCode = 1;
});
