import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test as baseTest } from "vitest";
import {
  changelogSection,
  checkLockstep,
  compatibleMajor,
  resolveTag,
} from "../app-release.mjs";

// The command-line test spawns the Node executable, which Bun and Deno cannot
// stand in for.
const nodeTest = baseTest.skipIf(
  Boolean(process.versions.bun || process.versions.deno),
);

const script = path.resolve("scripts/app-release.mjs");

baseTest("compatible major is the 0.x minor before 1.0", () => {
  assert.equal(compatibleMajor("0.10.3"), "0.10");
  assert.equal(compatibleMajor("0.9.0"), "0.9");
  assert.equal(compatibleMajor("1.4.2"), "1");
  assert.equal(compatibleMajor("2.0.0-rc.1"), "2");
  assert.throws(() => compatibleMajor("next"));
});

baseTest("apps must share the core's major", () => {
  checkLockstep({ core: "0.10.0", cli: "0.10.2", tui: "0.10.0" });
  checkLockstep({ core: "1.2.0", cli: "1.0.5", tui: "1.7.0" });
  assert.throws(
    () => checkLockstep({ core: "0.10.0", cli: "0.10.1", tui: "0.1.0" }),
    /tui is 0\.1\.0/,
  );
  assert.throws(
    () => checkLockstep({ core: "1.0.0", cli: "0.10.0", tui: "1.0.0" }),
    /cli is 0\.10\.0/,
  );
});

baseTest("tags name the core or one app and must match its version", () => {
  const versions = { core: "0.10.0", cli: "0.10.2", tui: "0.10.1" };
  assert.deepEqual(resolveTag("", versions), {
    kind: "none",
    apps: ["cli", "tui"],
  });
  assert.deepEqual(resolveTag("v0.10.0", versions), {
    kind: "core",
    apps: ["cli", "tui"],
  });
  assert.deepEqual(resolveTag("marmots-cli-v0.10.2", versions), {
    kind: "cli",
    apps: ["cli"],
  });
  assert.deepEqual(resolveTag("marmots-tui-v0.10.1", versions), {
    kind: "tui",
    apps: ["tui"],
  });
  assert.throws(() => resolveTag("v0.10.1", versions), /core version/);
  assert.throws(() => resolveTag("marmots-tui-v0.10.0", versions), /tui/);
  assert.throws(
    () => resolveTag("@internet-privacy/marmot-ts@0.5.0", versions),
    /Unknown release tag/,
  );
});

baseTest("changelog sections are found by exact version", () => {
  const changelog =
    "# app\n\n## Unreleased\n\n- next\n\n## 0.10.1\n\n### Fixed\n\n- b\n\n## 0.10.0\n\n- a\n";
  assert.equal(changelogSection(changelog, "0.10.1"), "### Fixed\n\n- b");
  assert.equal(changelogSection(changelog, "0.10.0"), "- a");
  assert.equal(changelogSection(changelog, "0.1.0"), undefined);
});

nodeTest("command line checks versions and writes outputs", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "app-release-test-"));
  try {
    const write = (dir, version) => {
      fs.mkdirSync(path.join(root, dir), { recursive: true });
      fs.writeFileSync(
        path.join(root, dir, "package.json"),
        JSON.stringify({ version }),
      );
    };
    write(".", "0.10.0");
    write("cli", "0.10.2");
    write("tui", "0.10.0");
    fs.writeFileSync(
      path.join(root, "cli/CHANGELOG.md"),
      "# cli\n\n## 0.10.2\n\n### Fixed\n\n- A fix.\n",
    );
    const output = path.join(root, "github-output");
    const notes = path.join(root, "notes.md");
    const run = (...args) =>
      spawnSync(process.execPath, [script, "--root", root, ...args], {
        encoding: "utf8",
        env: { ...process.env, GITHUB_OUTPUT: output },
      });

    let result = run("--tag", "marmots-cli-v0.10.2", "--notes", notes);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "kind=cli\napps=cli\n");
    assert.equal(fs.readFileSync(output, "utf8"), "kind=cli\napps=cli\n");
    assert.equal(fs.readFileSync(notes, "utf8"), "### Fixed\n\n- A fix.\n");

    result = run("--tag", "marmots-tui-v0.10.0", "--notes", notes);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Missing ## 0\.10\.0 notes/);

    fs.writeFileSync(
      path.join(root, "CHANGELOG.md"),
      "# core\n\n## Unreleased\n\n## 0.10.0\n\n- Core notes, see [docs](docs/a.md#b) and [x](https://x.test/).\n",
    );
    result = run("--tag", "v0.10.0", "--notes", notes);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      fs.readFileSync(notes, "utf8"),
      "- Core notes, see [docs](https://github.com/marmot-protocol/marmot-ts/blob/v0.10.0/docs/a.md#b) and [x](https://x.test/).\n",
    );

    write("tui", "0.1.0");
    result = run("--tag", "v0.10.0");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /tui is 0\.1\.0/);
    result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "kind=none\napps=cli,tui\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
