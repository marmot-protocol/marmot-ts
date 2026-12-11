import { existsSync, mkdirSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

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

/** Where the TUI keeps its profiles: `$MARMOTS_TUI_HOME/profiles`. */
export function profilesDirectory(env: NodeJS.ProcessEnv = process.env) {
  const home =
    env.MARMOTS_TUI_HOME || join(userDataDirectory(env), "marmots-tui");
  return join(home, "profiles");
}

/** The directory releases before 0.10 kept a named profile in. */
export function legacyProfileDirectory(name: string, home: string = homedir()) {
  return join(home, ".marmot-opentui", name);
}

/**
 * Moves a profile from its pre-0.10 location the first time it is opened, so
 * an upgrade keeps its identity and groups. Returns the old path when it moved.
 */
export function migrateLegacyProfile(
  legacy: string,
  target: string,
): string | undefined {
  if (existsSync(target) || !existsSync(legacy)) return undefined;
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  try {
    renameSync(legacy, target);
  } catch (error) {
    throw new Error(
      `Could not move the profile in ${legacy} to ${target}: ${(error as Error).message}. Move it yourself, or open it with -d ${legacy}`,
    );
  }
  return legacy;
}
