/**
 * Smoke test the standalone executables written by compile-binaries.ts, so a
 * broken bundle fails CI before it reaches a release:
 *
 *   bun run scripts/smoke-binaries.ts [--dir release-binaries] [--version-suffix SUFFIX]
 *
 * Every binary must print `--help`; `marmots --version` and
 * `marmots-tui --version` must print their package's version, followed by the
 * suffix the binaries were compiled with. `marmots-tui` must also start its
 * renderer, which loads
 * OpenTUI's embedded native library (`--help` alone never touches it): it runs
 * with a scratch profile and must still be running a few seconds later. That
 * check is skipped on Windows, where a renderer without a console is untested.
 */
import { spawn } from "bun";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const dirIndex = process.argv.indexOf("--dir");
const dir = resolve(
  root,
  (dirIndex !== -1 && process.argv[dirIndex + 1]) || "release-binaries",
);
const suffixIndex = process.argv.indexOf("--version-suffix");
const suffix = (suffixIndex !== -1 && process.argv[suffixIndex + 1]) || "";
const versionOf = (app: string): string =>
  JSON.parse(readFileSync(join(root, app, "package.json"), "utf8")).version +
  suffix;
const expectedVersions: Record<string, string> = {
  marmots: versionOf("cli"),
  "marmots-tui": versionOf("tui"),
};

async function run(cmd: string[], env?: Record<string, string>) {
  const proc = spawn(cmd, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

function fail(binary: string, message: string, output = ""): never {
  console.error(`FAIL ${binary}: ${message}\n${output}`);
  process.exit(1);
}

/** Starts the TUI against a scratch profile; it must survive a few seconds. */
async function rendererStarts(binary: string) {
  const home = mkdtempSync(join(tmpdir(), "marmots-tui-smoke-"));
  try {
    const proc = spawn([binary, "--profile", "smoke"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, MARMOTS_TUI_HOME: home },
    });
    const stdout = new Response(proc.stdout).text();
    const stderr = new Response(proc.stderr).text();
    const exited = await Promise.race([
      proc.exited,
      Bun.sleep(5000).then(() => undefined),
    ]);
    proc.kill();
    await proc.exited;
    const output = (await stdout) + (await stderr);
    if (exited !== undefined)
      fail(binary, `renderer exited early with code ${exited}`, output);
    if (!(await stdout).length) fail(binary, "renderer drew nothing", output);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const binaries = readdirSync(dir)
  .filter((name) => /^marmots(d|-tui)?-[a-z]+-[a-z0-9]+(\.exe)?$/.test(name))
  .sort();
if (!binaries.length) fail(dir, "no binaries found");

for (const name of binaries) {
  const binary = join(dir, name);
  const help = await run([binary, "--help"]);
  const command = name.replace(/-[a-z]+-[a-z0-9]+(\.exe)?$/, "");
  if (help.code !== 0 || !help.stdout.includes(`Usage: ${command}`))
    fail(name, `--help exited with ${help.code}`, help.stdout + help.stderr);

  const expected = expectedVersions[command];
  if (expected !== undefined) {
    const version = await run([binary, "--version"]);
    if (version.stdout.trim() !== expected)
      fail(name, `--version printed ${JSON.stringify(version.stdout)}`);
  }
  if (command === "marmots-tui" && process.platform !== "win32")
    await rendererStarts(binary);
  console.log(`ok ${name}`);
}
