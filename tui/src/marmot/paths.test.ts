import { describe, expect, it } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  migrateLegacyProfile,
  profilesDirectory,
  userDataDirectory,
} from "./paths.js";

describe("userDataDirectory", () => {
  it("uses each platform's data directory", () => {
    expect(userDataDirectory({}, "linux", "/home/a")).toBe(
      "/home/a/.local/share",
    );
    expect(userDataDirectory({}, "darwin", "/Users/a")).toBe(
      "/Users/a/Library/Application Support",
    );
    expect(
      userDataDirectory(
        { LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local" },
        "win32",
        "C:\\Users\\a",
      ),
    ).toBe("C:\\Users\\a\\AppData\\Local");
  });

  it("honours XDG_DATA_HOME and MARMOTS_TUI_HOME", () => {
    expect(
      userDataDirectory({ XDG_DATA_HOME: "/data" }, "darwin", "/Users/a"),
    ).toBe("/data");
    expect(profilesDirectory({ XDG_DATA_HOME: "/data" })).toBe(
      "/data/marmots-tui/profiles",
    );
    expect(profilesDirectory({ MARMOTS_TUI_HOME: "/tui" })).toBe(
      "/tui/profiles",
    );
  });
});

describe("migrateLegacyProfile", () => {
  it("moves an old profile once and leaves an existing one alone", () => {
    const dir = mkdtempSync(join(tmpdir(), "marmots-tui-"));
    try {
      const legacy = join(dir, ".marmot-opentui", "bob");
      const target = join(dir, "data", "profiles", "bob");
      mkdirSync(legacy, { recursive: true });
      writeFileSync(join(legacy, "device-id"), "abc");
      expect(migrateLegacyProfile(legacy, target)).toBe(legacy);
      expect(readFileSync(join(target, "device-id"), "utf8")).toBe("abc");
      expect(existsSync(legacy)).toBe(false);

      mkdirSync(legacy, { recursive: true });
      expect(migrateLegacyProfile(legacy, target)).toBeUndefined();
      expect(existsSync(legacy)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
