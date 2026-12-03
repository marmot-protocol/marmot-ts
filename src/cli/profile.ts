import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { mkdirSync, statSync } from "node:fs";

export function profileDirectory(directory?: string, name?: string): string {
  if (directory !== undefined && name !== undefined)
    throw new Error("Choose either -d or --profile");
  if (directory !== undefined) {
    if (!directory) throw new Error("Expected a data directory");
    return resolve(directory);
  }
  const profile = name ?? "default";
  if (!/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(profile))
    throw new Error("Invalid profile name");
  const home =
    process.env.MARMOTS_HOME ||
    join(
      process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"),
      "marmots",
    );
  return resolve(home, "profiles", profile);
}

export function prepareDirectory(directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (statSync(directory).mode & 0o077)
    throw new Error("The profile directory must be private (chmod 700)");
  mkdirSync(join(directory, "daemon"), { recursive: true, mode: 0o700 });
}
