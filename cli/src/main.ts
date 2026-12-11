#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { text } from "node:stream/consumers";
import { CommanderError } from "@commander-js/extra-typings";
import { UsageError } from "./arguments.js";
import { createProgram } from "./program.js";
import { RpcError } from "./rpc.js";
import { run } from "./run.js";

/** Set by `bun build --define` for single-file executables. */
declare const MARMOTS_VERSION: string | undefined;

/** The package version, or "unknown" when package.json is not beside the build. */
function packageVersion() {
  if (typeof MARMOTS_VERSION === "string") return MARMOTS_VERSION;
  try {
    const pkg = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
}

/** `--json` before any `--`, found without trusting the parser (which may have failed). */
function jsonRequested(argv: string[]) {
  const end = argv.indexOf("--");
  return (end < 0 ? argv : argv.slice(0, end)).includes("--json");
}

process.stdout.on("error", (error) => {
  if (error.code === "EPIPE") process.exit(1);
  throw error;
});

const argv = process.argv.slice(2);
const program = createProgram({
  run,
  readStdin: () => text(process.stdin),
  version: packageVersion(),
});

program.parseAsync(argv, { from: "user" }).catch((error) => {
  // Help and --version have already been printed.
  if (error instanceof CommanderError && error.exitCode === 0) return;
  if (jsonRequested(argv)) {
    const code =
      error instanceof RpcError || error instanceof UsageError
        ? error.code
        : typeof error?.code === "string"
          ? error.code
          : "ERROR";
    console.error(
      JSON.stringify({ error: { code, message: String(error?.message) } }),
    );
  } else
    console.error(
      "marmots: " +
        (error instanceof RpcError ? error.code + " " : "") +
        error.message,
    );
  process.exitCode = error.code === "TIMEOUT" ? 2 : 1;
});
