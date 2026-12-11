/**
 * Compile standalone executables for the host platform: every `bin` entry in
 * cli/package.json (`marmots`, `marmotsd`, …) plus the OpenTUI chat client as
 * `marmots-tui`. Run under Bun after `pnpm build:cli`:
 *
 *   bun run scripts/compile-binaries.ts [--outdir release-binaries] [--apps cli,tui] [--version-suffix SUFFIX]
 *
 * `--apps` limits the build to the CLI (`cli`) or the terminal chat (`tui`);
 * by default both are built. `--version-suffix` is appended to each package
 * version the binaries report, e.g. `-dev+abc1234` for a build that is
 * not a release.
 *
 * Files are named `<bin>-<os>-<arch>[.exe]` (os: linux, darwin, windows), so
 * release assets have stable, version-free names.
 */
import { spawn } from "bun";
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

const outdir = resolve(root, option("--outdir") || "release-binaries");
const apps = (option("--apps") || "cli,tui").split(",").filter(Boolean);
for (const app of apps)
  if (app !== "cli" && app !== "tui")
    throw new Error(`unknown app ${app}: expected cli or tui`);
const suffix = option("--version-suffix") || "";
mkdirSync(outdir, { recursive: true });

const os = process.platform === "win32" ? "windows" : process.platform;
const ext = process.platform === "win32" ? ".exe" : "";
const assetName = (bin: string) => `${bin}-${os}-${process.arch}${ext}`;

async function run(
  cmd: string[],
  cwd = root,
  env: Record<string, string> = {},
): Promise<void> {
  const proc = spawn(cmd, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["inherit", "inherit", "inherit"],
  });
  const code = await proc.exited;
  if (code !== 0) throw new Error(`${cmd.join(" ")} exited with ${code}`);
}

if (apps.includes("cli")) {
  const { bin, version } = JSON.parse(
    readFileSync(join(root, "cli/package.json"), "utf8"),
  );
  for (const [name, path] of Object.entries(bin as Record<string, string>)) {
    await run([
      "bun",
      "build",
      "--compile",
      `--define=MARMOTS_VERSION=${JSON.stringify(version + suffix)}`,
      join(root, "cli", path),
      "--outfile",
      join(outdir, assetName(name)),
    ]);
  }
}

// The TUI has its own compile script to handle OpenTUI's native renderer.
if (apps.includes("tui")) {
  const { version } = JSON.parse(
    readFileSync(join(root, "tui/package.json"), "utf8"),
  );
  await run(
    [
      "bun",
      "run",
      "scripts/compile.ts",
      "--outfile",
      join(outdir, assetName("marmots-tui")),
    ],
    join(root, "tui"),
    suffix ? { MARMOTS_TUI_VERSION: version + suffix } : {},
  );
}

console.log(`\nBinaries written to ${outdir}`);
