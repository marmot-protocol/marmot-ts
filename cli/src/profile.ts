import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { mkdirSync, statSync } from "node:fs";

/** Rejects a profile path that exists but cannot be a directory. */
function requireDirectory(path: string) {
  let stats;
  try {
    stats = statSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return path;
    if (code !== "ENOTDIR") throw error;
  }
  if (!stats?.isDirectory())
    throw new Error(
      `Profile directory ${path} is not a directory. Pass -d a directory path, or a new path for marmots to create`,
    );
  return path;
}

export function profileDirectory(directory?: string, name?: string): string {
  if (directory !== undefined && name !== undefined)
    throw new Error("Choose either -d or --profile");
  if (directory !== undefined) {
    if (!directory) throw new Error("Expected a data directory");
    return requireDirectory(resolve(directory));
  }
  const profile = name ?? "default";
  if (!/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(profile))
    throw new Error("Invalid profile name");
  const home = process.env.MARMOTS_HOME || join(userDataDirectory(), "marmots");
  const path = resolve(home, "profiles", profile);
  return requireDirectory(path);
}

/**
 * The platform's per-user data directory: `$XDG_DATA_HOME` when set, else
 * `~/Library/Application Support` on macOS, `%LOCALAPPDATA%` on Windows and
 * `~/.local/share` elsewhere.
 */
export function userDataDirectory(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  if (env.XDG_DATA_HOME) return env.XDG_DATA_HOME;
  if (platform === "darwin")
    return join(home, "Library", "Application Support");
  if (platform === "win32")
    return env.LOCALAPPDATA || join(home, "AppData", "Local");
  return join(home, ".local", "share");
}

export function prepareDirectory(directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (statSync(directory).mode & 0o077)
    throw new Error(
      `The profile directory ${directory} must be private. Run 'chmod 700 ${directory}', or remove it and let marmots create it`,
    );
  mkdirSync(join(directory, "daemon"), { recursive: true, mode: 0o700 });
}
