import { createServer, type Socket } from "node:net";
import {
  openSync,
  closeSync,
  existsSync,
  readFileSync,
  renameSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { openConnection, openSession } from "./session.js";
import { mediaKeySource, openMediaCache } from "./media-cache.js";
import { prepareDirectory } from "./profile.js";
import { keyPackageRef, relayUrls } from "./arguments.js";
import { methods, type Method, type Params } from "./contract.js";
import {
  frames,
  rpc,
  RpcError,
  socketPath,
  unavailable,
  writeFrame,
} from "./rpc.js";
import type { WatchOptions } from "./watch.js";
import type { MediaSendFileParam } from "./protocol-session.js";

const entry = fileURLToPath(new URL("./marmotsd.js", import.meta.url));
/**
 * True inside a single-file executable (e.g. `bun build --compile`), where the
 * CLI's own `.js` files are not on disk: the daemon is then started by running
 * the executable itself with `daemon run`, and the build fingerprint comes from
 * the executable file.
 */
const standalone = !existsSync(entry);
function fingerprint() {
  const hash = createHash("sha256");
  if (standalone) {
    const { size, mtimeMs } = statSync(process.execPath);
    return hash
      .update(`${process.execPath}\0${size}\0${mtimeMs}`)
      .digest("hex");
  }
  // Both the command handlers and the installed library affect a running daemon.
  const libraryEntry = import.meta.resolve("@internet-privacy/marmot-ts");
  for (const dist of [dirname(entry), dirname(fileURLToPath(libraryEntry))]) {
    const files = readdirSync(dist, { recursive: true, encoding: "utf8" })
      .filter((path) => path.endsWith(".js"))
      .sort();
    for (const file of files)
      hash
        .update(file)
        .update("\0")
        .update(readFileSync(join(dist, file)));
  }
  return hash.digest("hex");
}

function stringParam(params: Params, key: string, allowEmpty = false): string {
  const value = params[key];
  if (typeof value !== "string" || (!allowEmpty && !value.length))
    throw new RpcError("BAD_REQUEST", "Expected " + key);
  return value;
}

/** Optional relay hints: an array of relay URLs, normalized like the config's. */
function relayHints(value: unknown): string[] {
  if (Array.isArray(value) && !value.length) return [];
  try {
    return relayUrls(value);
  } catch (error) {
    throw new RpcError("BAD_REQUEST", (error as Error).message);
  }
}

function stringList(params: Params, key: string): string[] {
  const value = params[key];
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.some((item) => typeof item !== "string")
  )
    throw new RpcError("BAD_REQUEST", "Expected " + key);
  return value as string[];
}

function watchOptions(value: unknown): WatchOptions {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new RpcError("BAD_REQUEST", "Expected watch options");
  const options = value as WatchOptions;
  if (
    options.cursor !== undefined &&
    (typeof options.cursor !== "string" || !options.cursor.trim())
  )
    throw new RpcError("BAD_REQUEST", "Expected a cursor name");
  if (options.once !== undefined && typeof options.once !== "boolean")
    throw new RpcError("BAD_REQUEST", "Expected a boolean once flag");
  if (
    options.includeOwn !== undefined &&
    typeof options.includeOwn !== "boolean"
  )
    throw new RpcError("BAD_REQUEST", "Expected a boolean includeOwn flag");
  if (
    options.timeoutMs !== undefined &&
    (!Number.isSafeInteger(options.timeoutMs) ||
      options.timeoutMs < 1 ||
      options.timeoutMs > 2147483647)
  )
    throw new RpcError("BAD_REQUEST", "Invalid timeout");
  return options;
}

/** Reports the daemon that holds a profile's lock, by its pid when its socket answers. */
async function alreadyRunning(dir: string): Promise<RpcError> {
  let pid: unknown;
  try {
    ({ pid } = await rpc(dir, { command: "daemon.status", params: {} }));
  } catch {
    // The other daemon may still be starting, or be busy, before its socket answers.
  }
  return new RpcError(
    "DAEMON_RUNNING",
    "A daemon is already running for this profile" +
      (typeof pid === "number" ? ` (pid ${pid})` : ""),
  );
}

function isLocked(error: unknown) {
  const { code, message } = (error ?? {}) as {
    code?: unknown;
    message?: unknown;
  };
  return (
    code === "SQLITE_BUSY" ||
    code === "SQLITE_LOCKED" ||
    /database is locked|SQLITE_BUSY/i.test(String(message))
  );
}

export async function runDaemon(
  dir: string,
  options: {
    /** File holding the media cache key; see {@link mediaKeySource}. */
    mediaKeyFile?: string;
  } = {},
) {
  process.title = "marmotsd";
  // Read (and drop from the environment) before anything else can fail.
  let keySource: ReturnType<typeof mediaKeySource> | undefined = mediaKeySource(
    options.mediaKeyFile,
  );
  prepareDirectory(dir);
  const path = socketPath(dir);
  const lock = await openConnection(join(dir, "daemon", "daemon.lock"));
  try {
    lock.exec("PRAGMA busy_timeout=1000");
    try {
      lock.exec("BEGIN EXCLUSIVE");
    } catch (error) {
      if (isLocked(error)) throw await alreadyRunning(dir);
      throw error;
    }
    const media = await openMediaCache(dir, keySource);
    // Let a passphrase string be collected; the cache keeps only its key.
    keySource = undefined;
    const db = await openConnection(join(dir, "marmot.sqlite")).catch(
      async (error) => {
        await media.close();
        throw error;
      },
    );
    try {
      const session = openSession(dir, db, { mediaCache: media.cache });
      try {
        await session.start();
        const build = fingerprint();
        const configFile = join(dir, "config.json");
        const readConfig = () => JSON.parse(readFileSync(configFile, "utf8"));
        const shuttingDown = new AbortController();
        const handlers = new Set<Promise<void>>();
        const server = createServer((socket) => {
          const task = handle(socket)
            .catch((error) => console.error("RPC connection:", error.message))
            .finally(() => handlers.delete(task));
          handlers.add(task);
        });
        const stop = () => {
          if (shuttingDown.signal.aborted) return;
          shuttingDown.abort();
          console.error(`marmotsd: stopping (pid ${process.pid})`);
          server.close();
        };

        async function handle(socket: Socket) {
          const disconnected = new AbortController();
          socket.on("error", () => disconnected.abort());
          socket.once("end", () => disconnected.abort());
          socket.once("close", () => disconnected.abort());
          socket.setTimeout(60000, () => socket.destroy());
          const signal = AbortSignal.any([
            disconnected.signal,
            shuttingDown.signal,
          ]);
          const input = frames(socket);
          let id: unknown = null;
          let method: Method | undefined;
          try {
            const first = await input.next();
            if (first.done) return;
            const request = first.value;
            id = request.id;
            if (
              request.jsonrpc !== "2.0" ||
              typeof id !== "number" ||
              !(methods as readonly unknown[]).includes(request.method)
            )
              throw new RpcError(
                "BAD_REQUEST",
                "Invalid RPC request or unknown method",
              );
            if (
              !request.params ||
              typeof request.params !== "object" ||
              Array.isArray(request.params)
            )
              throw new RpcError("BAD_REQUEST", "Expected params object");
            const p = request.params as Params;
            method = request.method as Method;
            let result: unknown;
            switch (method) {
              case "daemon.status":
                result = {
                  running: true,
                  pid: process.pid,
                  runtime: process.versions.bun ? "bun" : "node",
                  version: process.versions.bun ?? process.versions.node,
                  executable: process.execPath,
                  entry: process.argv[1],
                  directory: dir,
                  build,
                  mediaCache: {
                    directory: media.directory,
                    encrypted: media.encrypted,
                    keyFile: media.keyFile,
                  },
                  ...(p.checkBuild ? { stale: build !== fingerprint() } : {}),
                };
                break;
              case "daemon.stop":
                stop();
                result = { stopping: true };
                break;
              case "config.get":
                result = readConfig();
                break;
              case "config.set-relays": {
                const config = { ...readConfig(), relays: relayUrls(p.relays) };
                const tmp = configFile + "." + randomUUID();
                try {
                  writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n", {
                    mode: 0o600,
                    flag: "wx",
                  });
                  renameSync(tmp, configFile);
                } finally {
                  rmSync(tmp, { force: true });
                }
                result = config;
                break;
              }
              case "group.create":
                // The session rejects empty and blank names with one message.
                result = await session[method]({
                  name: stringParam(p, "name", true),
                  mediaEndpoints:
                    p.mediaEndpoints === undefined
                      ? undefined
                      : stringList(p, "mediaEndpoints"),
                });
                break;
              case "media.set-endpoints":
                result = await session[method]({
                  groupId: stringParam(p, "groupId"),
                  urls: stringList(p, "urls"),
                });
                break;
              case "media.list":
                result = await session[method]({
                  groupId: stringParam(p, "groupId"),
                });
                break;
              case "media.send": {
                if (
                  !Array.isArray(p.files) ||
                  !p.files.length ||
                  p.files.some(
                    (f: unknown) =>
                      !f ||
                      typeof f !== "object" ||
                      !isAbsolute(stringParam(f as Params, "path")) ||
                      !stringParam(f as Params, "filename") ||
                      !stringParam(f as Params, "type"),
                  )
                )
                  throw new RpcError("BAD_REQUEST", "Expected files");
                // A transfer can outlast the idle timeout; a disconnect cancels it.
                socket.setTimeout(0);
                result = await session[method](
                  {
                    groupId: stringParam(p, "groupId"),
                    files: p.files as MediaSendFileParam[],
                    caption:
                      p.caption === undefined
                        ? undefined
                        : stringParam(p, "caption", true),
                  },
                  signal,
                );
                break;
              }
              case "media.download": {
                const directory = stringParam(p, "directory");
                const output =
                  p.output === undefined ? undefined : stringParam(p, "output");
                if (
                  !isAbsolute(directory) ||
                  (output !== undefined && !isAbsolute(output))
                )
                  throw new RpcError("BAD_REQUEST", "Expected absolute paths");
                if (p.index !== undefined && typeof p.index !== "number")
                  throw new RpcError("BAD_REQUEST", "Expected index");
                socket.setTimeout(0);
                result = await session[method](
                  {
                    groupId: stringParam(p, "groupId"),
                    messageId: stringParam(p, "messageId"),
                    index: p.index,
                    output,
                    directory,
                  },
                  signal,
                );
                break;
              }
              case "media.cache.usage":
              case "media.cache.clear":
              case "media.cache.sweep":
                result = await session[method](
                  p.groupId === undefined
                    ? {}
                    : { groupId: stringParam(p, "groupId") },
                );
                break;
              case "media.cache.rm":
                if (p.index !== undefined && typeof p.index !== "number")
                  throw new RpcError("BAD_REQUEST", "Expected index");
                result = await session[method]({
                  groupId: stringParam(p, "groupId"),
                  messageId: stringParam(p, "messageId"),
                  index: p.index,
                });
                break;
              case "media.cache.evict":
                if (
                  (p.maxBytes !== undefined &&
                    typeof p.maxBytes !== "number") ||
                  (p.olderThanMs !== undefined &&
                    typeof p.olderThanMs !== "number")
                )
                  throw new RpcError("BAD_REQUEST", "Expected numbers");
                result = await session[method]({
                  maxBytes: p.maxBytes,
                  olderThanMs: p.olderThanMs,
                });
                break;
              case "group.update":
                if (
                  p.description !== undefined &&
                  typeof p.description !== "string"
                )
                  throw new RpcError("BAD_REQUEST", "Expected description");
                result = await session[method]({
                  groupId: stringParam(p, "groupId"),
                  name:
                    p.name === undefined
                      ? undefined
                      : stringParam(p, "name", true),
                  description: p.description,
                  avatarUrl:
                    p.avatarUrl === undefined
                      ? undefined
                      : stringParam(p, "avatarUrl", true),
                  retention:
                    p.retention === undefined
                      ? undefined
                      : stringParam(p, "retention"),
                });
                break;
              case "group.disband":
                result = await session[method]({
                  groupId: stringParam(p, "groupId"),
                  confirm: p.confirm === true,
                });
                break;
              case "group.disband-status":
              case "group.enable-disbanding":
              case "group.self-update":
              case "group.members":
              case "group.history":
              case "group.admins":
              case "group.relays":
              case "group.leave":
              case "group.info":
                result = await session[method]({
                  groupId: stringParam(p, "groupId"),
                });
                break;
              case "group.set-relays":
                result = await session[method]({
                  groupId: stringParam(p, "groupId"),
                  relays: relayUrls(p.relays),
                });
                break;
              case "group.demote":
              case "group.remove":
              case "group.promote":
              case "invite.send":
                result = await session[method]({
                  groupId: stringParam(p, "groupId"),
                  pubkey: stringParam(p, "pubkey"),
                  relays: p.relays === undefined ? [] : relayHints(p.relays),
                });
                break;
              case "key-package.rotate":
                result = await session[method]({
                  ref: keyPackageRef(stringParam(p, "ref")),
                });
                break;
              case "key-package.purge":
                if (!Array.isArray(p.refs) || !p.refs.length)
                  throw new RpcError("BAD_REQUEST", "Expected refs");
                result = await session[method]({
                  refs: p.refs.map((ref) => keyPackageRef(String(ref))),
                });
                break;
              case "invite.preview":
              case "invite.accept":
                result = await session[method]({
                  inviteId: stringParam(p, "inviteId"),
                });
                break;
              case "message.send":
                result = await session[method]({
                  groupId: stringParam(p, "groupId"),
                  content: stringParam(p, "content"),
                });
                break;
              case "message.reply":
              case "message.react":
                result = await session[method]({
                  groupId: stringParam(p, "groupId"),
                  messageId: stringParam(p, "messageId"),
                  content: stringParam(p, "content"),
                });
                break;
              case "message.reactions":
                result = await session[method]({
                  groupId: stringParam(p, "groupId"),
                  messageId: stringParam(p, "messageId"),
                });
                break;
              case "message.list": {
                const limit = p.limit ?? 50;
                if (
                  typeof limit !== "number" ||
                  !Number.isSafeInteger(limit) ||
                  limit < 1
                )
                  throw new RpcError("BAD_REQUEST", "Invalid message limit");
                result = await session[method]({
                  groupId: stringParam(p, "groupId"),
                  limit,
                });
                break;
              }
              case "profile.get":
                result = await session[method](
                  p.pubkey === undefined
                    ? {}
                    : { pubkey: stringParam(p, "pubkey") },
                );
                break;
              case "profile.set":
                result = await session[method]({
                  name: stringParam(p, "name", true),
                });
                break;
              case "watch": {
                socket.setTimeout(0);
                await session.watch(
                  stringParam(p, "groupId"),
                  watchOptions(p.options),
                  signal,
                  async (record) => {
                    signal.throwIfAborted();
                    await writeFrame(socket, {
                      jsonrpc: "2.0",
                      method: "stream",
                      params: { id, data: record },
                    });
                    // Limit how long an attached consumer can hold an unacknowledged record.
                    socket.setTimeout(60000);
                    const ack = await input.next();
                    socket.setTimeout(0);
                    const params = ack.value?.params as Params | undefined;
                    if (
                      ack.done ||
                      ack.value?.jsonrpc !== "2.0" ||
                      ack.value?.method !== "ack" ||
                      params?.id !== id ||
                      params?.position !== record.position
                    )
                      throw new RpcError(
                        "BAD_REQUEST",
                        "Missing acknowledgement for watch record",
                      );
                  },
                );
                result = null;
                break;
              }
              default:
                result = await session[method]();
            }
            await writeFrame(socket, { jsonrpc: "2.0", id, result });
          } catch (error) {
            if (!socket.destroyed && !disconnected.signal.aborted) {
              const message =
                error instanceof Error ? error.message : String(error);
              const code =
                (error as { code?: string })?.code ?? "REQUEST_FAILED";
              console.error(
                `marmotsd: ${method ?? "request"} failed: ${code} ${message}`,
              );
              await writeFrame(socket, {
                jsonrpc: "2.0",
                id,
                error: { code: -32000, message, data: { code } },
              });
            }
          } finally {
            socket.end();
          }
        }

        rmSync(path, { force: true });
        process.once("SIGTERM", stop);
        process.once("SIGINT", stop);
        try {
          await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.once("close", resolve);
            // stderr only: stdout stays clean, and a started daemon logs this to daemon.log.
            server.once("listening", () =>
              console.error(
                `marmotsd: serving profile ${dir} (pid ${process.pid})`,
              ),
            );
            server.listen(path);
          });
          await Promise.allSettled(handlers);
        } finally {
          process.off("SIGTERM", stop);
          process.off("SIGINT", stop);
        }
      } finally {
        await session.close();
      }
    } finally {
      db.close();
      // Wipes the media key.
      await media.close();
    }
  } finally {
    lock.close();
  }
}

export async function startDaemon(dir: string, mediaKeyFile?: string) {
  prepareDirectory(dir);
  socketPath(dir);
  const log = join(dir, "daemon", "daemon.log");
  const fd = openSync(log, "a", 0o600);
  let exited = false;
  try {
    const argv = [
      ...(standalone ? ["-d", dir, "daemon", "run"] : [entry, "-d", dir]),
      // A path, not the key. A passphrase reaches the daemon only through its environment.
      ...(mediaKeyFile !== undefined ? ["--media-key-file", mediaKeyFile] : []),
    ];
    const child = spawn(process.execPath, argv, {
      detached: true,
      stdio: ["ignore", fd, fd],
    });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    child.once("exit", () => (exited = true));
    child.unref();
  } finally {
    closeSync(fd);
  }
  for (let attempt = 0; attempt < 160; attempt++) {
    // Checked before the status call, which may still reach a daemon that
    // started concurrently.
    const gone = exited;
    try {
      return await rpc(dir, { command: "daemon.status", params: {} });
    } catch (error) {
      if (!unavailable(error)) throw error;
    }
    if (gone) {
      // The daemon's own last words, such as a missing media key.
      const reason = readFileSync(log, "utf8")
        .trimEnd()
        .split("\n")
        .at(-1)
        ?.replace(/^marmotsd: /, "");
      throw new Error(
        `Daemon startup failed${reason ? ": " + reason : ""}. See ${log}`,
      );
    }
    await delay(50);
  }
  throw new Error("Daemon startup failed. See " + log);
}
