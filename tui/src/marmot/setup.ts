import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { basename, join, resolve } from "node:path";
import manifest from "../../package.json";
import {
  legacyProfileDirectory,
  migrateLegacyProfile,
  profilesDirectory,
} from "./paths.js";

import { PrivateKeyAccount } from "applesauce-accounts/accounts";
import { EventStore } from "applesauce-core/event-store";
import { relaySet } from "applesauce-core/helpers/relays";
import { createEventLoaderForStore } from "applesauce-loaders/loaders";
import { RelayPool as AsRelayPool } from "applesauce-relay/pool";

import { MarmotClient, memoryDatabase } from "@internet-privacy/marmot-ts";
import { sqliteDatabase } from "@internet-privacy/marmot-ts/databases/sqlite";
import { fileSystemMediaCache } from "@internet-privacy/marmot-ts/databases/filesystem";
import {
  AuditEmitter,
  deriveAccountRef,
  deriveEngineId,
  type AuditContextOptions,
} from "@internet-privacy/marmot-ts/audit";
import { NodeJsonlAuditRecorder } from "@internet-privacy/marmot-ts/extra/audit/node";

import { Directory, LOOKUP_RELAYS } from "../helpers/discovery.js";
import { ProfileSearch } from "../helpers/profile-search.js";
import { RelayPool } from "../helpers/relay-pool.js";
import {
  MarmotController,
  type AuditUploadConfig,
  type StatusLine,
} from "./controller.js";
import { DEFAULT_RELAYS } from "./relay-lists.js";

/** Set by scripts/compile.ts for builds that are not a release. */
declare const MARMOTS_TUI_VERSION: string | undefined;

/** This build's version, printed by `--version`. */
export const VERSION =
  typeof MARMOTS_TUI_VERSION === "string"
    ? MARMOTS_TUI_VERSION
    : manifest.version;

/** Reported as the audit `app_version` and the `X-Goggles-App-Version` header. */
const APP_VERSION = `marmot-opentui/${VERSION}`;

/**
 * The IPF/Marmot Goggles tracker. Used as the audit upload target when
 * `--audit-upload` is given as a bare flag (no explicit URL) and no
 * `$MARMOT_AUDIT_LOG_TRACKER_ENDPOINT` is set.
 */
const DEFAULT_GOGGLES_ENDPOINT = "https://goggles.ipf.dev/";

export const HELP_TEXT = `Usage: marmots-tui [-d DIRECTORY | --profile NAME] [options]

Options:
  --profile <name> Profile to use (default: default). Profiles live in the
                   user data directory: ~/.local/share/marmots-tui/profiles
                   on Linux, ~/Library/Application Support/marmots-tui/profiles
                   on macOS, %LOCALAPPDATA%\\marmots-tui\\profiles on Windows.
                   $XDG_DATA_HOME or $MARMOTS_TUI_HOME override it.
  -d, --directory <path>
                   Use this data directory instead of a named profile.
  --sec <hex>      Use a specific 32-byte hex Nostr secret key.
  --ephemeral      Keep app state in memory (audit can still write when enabled).
  --audit          Enable forensic audit JSONL recording.
  --audit-path <path>
                   Write audit JSONL to this path (implies --audit).
  --audit-upload [url]
                   Upload the audit JSONL to a Goggles tracker on quit and on
                   demand (/audit); implies --audit. A bare flag uses
                   https://goggles.ipf.dev/; falls back to
                   $MARMOT_AUDIT_LOG_TRACKER_ENDPOINT.
  --audit-token <token>
                   Bearer token for the tracker, required for non-loopback
                   endpoints. Falls back to $MARMOT_AUDIT_LOG_TRACKER_TOKEN.
  --debug          Include full stack traces and cause chains in status errors.
  --logs <path>    Enable debug logging and append status/debug lines to this file.
  --version, -V    Print the version and exit.
  --help, -h       Print this help and exit.
`;

export function wantsHelp(argv: string[]): boolean {
  return argv.includes("--help") || argv.includes("-h");
}

export function wantsVersion(argv: string[]): boolean {
  return argv.includes("--version") || argv.includes("-V");
}

/** Options that take a value, and the flags that take none. */
const VALUE_OPTIONS = new Set([
  "--profile",
  "-d",
  "--directory",
  "--sec",
  "--audit-path",
  "--audit-token",
  "--logs",
]);
const FLAGS = new Set(["--ephemeral", "--audit", "--debug", "--audit-upload"]);

/** Rejects unknown options and stray arguments, so a typo never starts the app. */
function assertKnownArgs(argv: string[]): void {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (VALUE_OPTIONS.has(arg)) {
      i++;
      continue;
    }
    if (FLAGS.has(arg)) {
      // `--audit-upload` takes an optional URL.
      if (
        arg === "--audit-upload" &&
        argv[i + 1] &&
        !argv[i + 1]!.startsWith("-")
      )
        i++;
      continue;
    }
    throw new Error(
      arg.startsWith("-")
        ? `Unknown option ${arg} (see --help)`
        : `Unexpected argument ${arg} (see --help)`,
    );
  }
}

export interface CliOptions {
  /** Profile name, or the data directory's name with `-d`. */
  label: string;
  /** Where this profile's identity and state live. */
  dataDir: string;
  ephemeral: boolean;
  debug: boolean;
  logsPath: string;
  audit: boolean;
  auditPath: string;
  /** Goggles tracker endpoint for audit uploads; empty disables uploading. */
  auditUploadEndpoint: string;
  /** Bearer token for the tracker (required for non-loopback endpoints). */
  auditUploadToken: string;
  secOverride: string;
}

/**
 * Resolve the data directory the same way as the `marmots` CLI: either a named
 * `--profile` or an explicit `-d` directory, never both.
 */
function profileLocation(
  directory: string | undefined,
  profile: string | undefined,
): { label: string; dataDir: string } {
  if (directory !== undefined && profile !== undefined)
    throw new Error("Choose either -d or --profile");
  if (directory !== undefined) {
    if (!directory) throw new Error("Expected a data directory");
    const dataDir = resolve(directory);
    return { label: basename(dataDir), dataDir };
  }
  const label = profile ?? "default";
  if (!/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(label))
    throw new Error("Invalid profile name");
  const dataDir = join(profilesDirectory(), label);
  const moved = migrateLegacyProfile(legacyProfileDirectory(label), dataDir);
  if (moved)
    console.error(`Moved profile ${label} from ${moved} to ${dataDir}`);
  return { label, dataDir };
}

export function parseArgs(argv: string[]): CliOptions {
  const flag = (name: string) => argv.includes(name);
  const option = (name: string, fallback: string) => {
    const i = argv.indexOf(name);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
  };
  /** An option's value, `""` when given without one, undefined when absent. */
  const optional = (...names: string[]) => {
    const i = argv.findIndex((arg) => names.includes(arg));
    if (i === -1) return undefined;
    const value = argv[i + 1];
    return value && !value.startsWith("-") ? value : "";
  };
  if (flag("--name")) throw new Error("--name is now --profile");
  assertKnownArgs(argv);
  const { label, dataDir } = profileLocation(
    optional("-d", "--directory"),
    optional("--profile"),
  );
  // `--audit-upload <url>` overrides; a bare `--audit-upload` falls back to the
  // default Goggles endpoint; otherwise the env var (empty disables uploading).
  // The leading-`--` guard keeps a bare flag from swallowing the next option as
  // its URL (e.g. `--audit-upload --debug`).
  const auditUploadArg = option("--audit-upload", "");
  const auditUploadEndpoint =
    auditUploadArg && !auditUploadArg.startsWith("--")
      ? auditUploadArg
      : flag("--audit-upload")
        ? DEFAULT_GOGGLES_ENDPOINT
        : (process.env["MARMOT_AUDIT_LOG_TRACKER_ENDPOINT"] ?? "");
  return {
    label,
    dataDir,
    ephemeral: flag("--ephemeral"),
    logsPath: option("--logs", ""),
    // An upload target needs something to upload, so --audit-upload (like
    // --audit-path) turns recording on.
    audit:
      flag("--audit") ||
      Boolean(option("--audit-path", "")) ||
      Boolean(auditUploadEndpoint),
    auditPath: option("--audit-path", ""),
    auditUploadEndpoint,
    auditUploadToken: option(
      "--audit-token",
      process.env["MARMOT_AUDIT_LOG_TRACKER_TOKEN"] ?? "",
    ),
    debug: flag("--debug") || Boolean(option("--logs", "")),
    secOverride: option("--sec", ""),
  };
}

function loadOrCreateSecret(keyPath: string, override: string): string {
  if (override) {
    writeFileSync(keyPath, override);
    return override;
  }
  if (existsSync(keyPath)) return readFileSync(keyPath, "utf8").trim();
  const account = PrivateKeyAccount.generateNew();
  const hex = Buffer.from(account.signer.key).toString("hex");
  writeFileSync(keyPath, hex);
  return hex;
}

function loadOrCreateDeviceId(path: string, ephemeral: boolean): string {
  if (ephemeral) return randomBytes(16).toString("hex");
  if (existsSync(path)) return readFileSync(path, "utf8").trim();
  const id = randomBytes(16).toString("hex");
  writeFileSync(path, id);
  return id;
}

/** Publication slots are random 32-byte lowercase hex, persisted across restarts. */
function loadOrCreateKeyPackageSlot(path: string, ephemeral: boolean): string {
  if (!ephemeral && existsSync(path)) {
    const slot = readFileSync(path, "utf8").trim();
    if (/^[0-9a-f]{64}$/.test(slot)) return slot;
  }
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const slot = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  if (!ephemeral) writeFileSync(path, slot);
  return slot;
}

/**
 * Open the shared per-account SQLite database. WAL mode + `synchronous=NORMAL`
 * gives fast, crash-safe single-process writes for a local demo store.
 */
function openDatabase(path: string): Database {
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  return db;
}

export async function createController(
  opts: CliOptions,
  onStatus: (line: StatusLine) => void,
): Promise<MarmotController> {
  // The account only needs somewhere to bootstrap *discovery* from: it connects
  // to the defaults to read its own advertised NIP-65 outbox + kind-10050 inbox
  // relays, then publishes everything (KeyPackages, profile, relay lists) to
  // those — never back to the defaults the user never configured (see
  // MarmotController). These bootstrap relays are read-only: they are NOT a
  // publish target, and NOT where invites are watched — that follows the
  // kind-10050 inbox list.
  const bootstrapRelays = relaySet(DEFAULT_RELAYS);

  const { dataDir } = opts;
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  // A stable per-device identifier, persisted alongside the identity so the
  // same machine reuses it across restarts. Used as the
  // audit `engine_id` input. Publication uses its own conformant slot below.
  // Ephemeral mode generates a
  // fresh one each run since nothing is persisted.
  const deviceId = loadOrCreateDeviceId(
    join(dataDir, "device-id"),
    opts.ephemeral,
  );
  const clientId = loadOrCreateKeyPackageSlot(
    join(dataDir, "key-package-slot"),
    opts.ephemeral,
  );

  // One SQLite connection holds this account's group databases (state, fork
  // history, messages) and account database. Null in ephemeral mode, where
  // everything stays in memory.
  const db = opts.ephemeral ? null : openDatabase(join(dataDir, "state.db"));

  const keyPath = join(dataDir, "identity.key");
  const secretHex = loadOrCreateSecret(keyPath, opts.secOverride);
  const account = PrivateKeyAccount.fromKey(secretHex);
  const pubkey = await account.signer.getPublicKey();

  let audit: NodeJsonlAuditRecorder | undefined;
  let auditContext: AuditContextOptions | undefined;
  let auditLogPath: string | undefined;
  let auditUpload: AuditUploadConfig | undefined;
  if (opts.audit) {
    const engineId = deriveEngineId(pubkey, deviceId);
    auditLogPath = opts.auditPath || join(dataDir, `audit-${engineId}.jsonl`);
    audit = new NodeJsonlAuditRecorder(auditLogPath);
    auditContext = {
      engineId,
      accountRef: deriveAccountRef(pubkey),
      recorderSessionId: randomUUID(),
      dataMode: "obfuscated_sensitive_data",
      source: {
        account_label: opts.label,
        device_id: deviceId,
        device_name: opts.label,
        platform: process.platform,
        app_version: APP_VERSION,
        upload_trigger: "opentui_cli",
      },
    };
    const emitter = new AuditEmitter({ ...auditContext, sink: audit });
    emitter.emit({ type: "recorder_started", recorder: "marmot-opentui" });
    emitter.emit({ type: "source_context", source: auditContext.source! });

    // Only the non-identifying client labels become upload headers; the account
    // label stays in the JSONL rows (account_ref + the source_context row above).
    if (opts.auditUploadEndpoint) {
      auditUpload = {
        endpoint: opts.auditUploadEndpoint,
        bearerToken: opts.auditUploadToken || undefined,
        source: {
          deviceLabel: opts.label,
          platform: process.platform,
          appVersion: APP_VERSION,
        },
      };
    }
  }

  // keepAlive: 0 so a relay's health-watcher pipeline tears down immediately
  // once nothing subscribes to it, instead of arming a 30s timer that would
  // hold the event loop open after we close the pool on quit. The app keeps
  // long-lived subscriptions (groups/invites/history) open the whole time it
  // runs, so the relay refcount only reaches zero at shutdown — this never
  // causes connection churn during normal use, only a clean exit.
  const nostr = new AsRelayPool({ keepAlive: 0 });

  // One in-memory EventStore powers both the reactive UI (via `castUser().*$`
  // and `use$`) and the imperative {@link Directory} lookups. Attaching a
  // loader makes any subscription to a missing event fetch it from the
  // bootstrap relays (always) and the public {@link LOOKUP_RELAYS} (fallback),
  // batching + de-duplicating along the way.
  const eventStore = new EventStore();
  // Kept so the controller can ask it for members' profiles again later.
  const profileLoader = createEventLoaderForStore(eventStore, nostr, {
    lookupRelays: LOOKUP_RELAYS,
    extraRelays: bootstrapRelays,
  });

  const directory = new Directory(eventStore);
  // Relays that refuse a REQ/EVENT with auth-required get a NIP-42 AUTH
  // signed by the account (relay.ditto.pub gates the kind-1059 inbox this
  // way). Authentication is scoped to the refused operation.
  const pool = new RelayPool(nostr, bootstrapRelays, directory, {
    authSigner: account.signer,
  });

  const client = new MarmotClient({
    signer: account.signer,
    network: pool,
    audit,
    auditContext,
    // Every group's state, fork history and messages, plus KeyPackages,
    // invites and the group list.
    database: db
      ? sqliteDatabase({
          execute: (sql, params = []) =>
            db
              .query(sql)
              .all(
                ...(params as (string | number | null | Uint8Array)[]),
              ) as Record<string, unknown>[],
        })
      : memoryDatabase(),
    // Downloaded and sent files, one folder per chat under media/, deleted
    // with their message. Ephemeral sessions keep the library's in-memory cache.
    ...(opts.ephemeral
      ? {}
      : {
          mediaCache: fileSystemMediaCache({
            directory: join(dataDir, "media"),
          }),
        }),
    clientId,
  });

  return new MarmotController({
    // Closing the SQLite connection on stop() flushes the WAL for the next run.
    dispose: () => {
      void audit?.close();
      db?.close();
    },
    client,
    pool,
    directory,
    eventStore,
    profileLoader,
    // The service's address and ranking method are saved with the profile.
    // Ephemeral sessions keep nothing, so they start with ranked search off.
    profileSearch: new ProfileSearch({
      directory: opts.ephemeral ? undefined : dataDir,
      pubkey,
    }),
    signer: account.signer,
    pubkey,
    relays: bootstrapRelays,
    clientId,
    debug: opts.debug,
    auditLogPath,
    auditUpload,
    statusLog: onStatus,
  });
}
