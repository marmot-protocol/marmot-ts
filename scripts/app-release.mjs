/**
 * Version and tag rules for the standalone app binaries (`marmots`, `marmotsd`
 * and `marmots-tui`).
 *
 * The CLI and terminal chat app keep in lock step with the MAJOR version of
 * the core package; before 1.0 the 0.x minor counts as the major, so core
 * 0.10.x pairs with cli/tui 0.10.y. Each app has its own patch version (and its
 * own minor from 1.0 on).
 *
 * Release tags:
 * - `v<version>`: a core release (npm publish by release.yml). Binaries of both
 *   apps are attached to it; the tag must match the root package.json version.
 * - `marmots-cli-v<version>`: a CLI-only release; must match cli/package.json.
 * - `marmots-tui-v<version>`: a TUI-only release; must match tui/package.json.
 *
 *   node scripts/app-release.mjs [--tag TAG] [--notes FILE] [--root DIR]
 *
 * With a TAG, fails when an app's major differs from the core's or when TAG
 * does not match the version it names; without one (builds of master) it
 * only reports the apps to build. Prints `kind=` (core, cli, tui or none) and
 * `apps=` (comma-separated apps to build), and appends them to
 * $GITHUB_OUTPUT when set. --notes writes the tagged package's changelog
 * section for that version to FILE (the root CHANGELOG.md for a core tag).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const APPS = {
  cli: { dir: "cli", tagPrefix: "marmots-cli-v" },
  tui: { dir: "tui", tagPrefix: "marmots-tui-v" },
};

/** The semver part that must match: the major, or `0.<minor>` before 1.0. */
export function compatibleMajor(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version);
  if (!match) throw new Error(`Not a semver version: ${version}`);
  return match[1] === "0" ? `0.${match[2]}` : match[1];
}

/** Throws unless every app version shares the core's compatible major. */
export function checkLockstep(versions) {
  const core = compatibleMajor(versions.core);
  const mismatched = Object.keys(APPS).filter(
    (app) => compatibleMajor(versions[app]) !== core,
  );
  if (mismatched.length) {
    const list = mismatched
      .map((app) => `${app} is ${versions[app]}`)
      .join(", ");
    throw new Error(
      `App versions must share the core's major (${core}.x, core is ${versions.core}): ${list}`,
    );
  }
}

/** Which release a tag names and which apps to build for it. */
export function resolveTag(tag, versions) {
  if (!tag) return { kind: "none", apps: Object.keys(APPS) };
  if (/^v\d/.test(tag)) {
    if (tag !== `v${versions.core}`)
      throw new Error(
        `Tag ${tag} does not match core version ${versions.core}`,
      );
    return { kind: "core", apps: Object.keys(APPS) };
  }
  for (const [app, { tagPrefix }] of Object.entries(APPS)) {
    if (!tag.startsWith(tagPrefix)) continue;
    if (tag !== `${tagPrefix}${versions[app]}`)
      throw new Error(
        `Tag ${tag} does not match ${app} version ${versions[app]}`,
      );
    return { kind: app, apps: [app] };
  }
  throw new Error(
    `Unknown release tag ${tag}: expected v<version>, ${Object.values(APPS)
      .map(({ tagPrefix }) => `${tagPrefix}<version>`)
      .join(" or ")}`,
  );
}

/** The body of the `## <version>` section of a changelog, or undefined. */
export function changelogSection(changelog, version) {
  const section = changelog
    .split(/^## /m)
    .find((entry) => entry.split("\n")[0].trim() === version);
  return section?.slice(section.indexOf("\n") + 1).trim() || undefined;
}

const REPOSITORY = "https://github.com/marmot-protocol/marmot-ts";

/**
 * Rewrites the changelog's relative Markdown links (`docs/...`) to absolute
 * links at `tag`, so they resolve on the GitHub release page. `dir` is the
 * changelog's directory relative to the repository root.
 */
export function absoluteLinks(body, tag, dir) {
  return body.replace(/\]\(([^)\s]+)\)/g, (match, target) => {
    if (/^([a-z][a-z0-9+.-]*:|#|\/)/i.test(target)) return match;
    const file = path.posix.normalize(path.posix.join(dir, target));
    return `](${REPOSITORY}/blob/${tag}/${file})`;
  });
}

export function readVersions(root) {
  const version = (dir) =>
    JSON.parse(fs.readFileSync(path.join(root, dir, "package.json"), "utf8"))
      .version;
  return {
    core: version("."),
    ...Object.fromEntries(
      Object.entries(APPS).map(([app, { dir }]) => [app, version(dir)]),
    ),
  };
}

function main(argv) {
  const option = (name) => {
    const index = argv.indexOf(name);
    return index === -1 ? undefined : argv[index + 1];
  };
  const root = path.resolve(
    option("--root") ?? fileURLToPath(new URL("..", import.meta.url)),
  );
  const versions = readVersions(root);
  const { kind, apps } = resolveTag(option("--tag"), versions);
  // Builds that are not a release (pushes to master) skip the lock step.
  if (kind !== "none") checkLockstep(versions);

  const notes = option("--notes");
  if (notes) {
    if (kind === "none") throw new Error("--notes needs a release tag");
    const changelogPath =
      kind === "core" ? "CHANGELOG.md" : `${APPS[kind].dir}/CHANGELOG.md`;
    const file = path.join(root, changelogPath);
    const changelog = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    const body = changelogSection(changelog, versions[kind]);
    if (!body)
      throw new Error(`Missing ## ${versions[kind]} notes in ${changelogPath}`);
    const dir = path.posix.dirname(changelogPath);
    fs.writeFileSync(notes, absoluteLinks(body, option("--tag"), dir) + "\n");
  }

  const output = `kind=${kind}\napps=${apps.join(",")}\n`;
  process.stdout.write(output);
  if (process.env.GITHUB_OUTPUT)
    fs.appendFileSync(process.env.GITHUB_OUTPUT, output);
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`app-release: ${error.message}`);
    process.exit(1);
  }
}
