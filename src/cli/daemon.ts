import { createServer, type Socket } from "node:net";
import {
  openSync,
  closeSync,
  readFileSync,
  renameSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { openConnection, openSession } from "./session.js";
import { prepareDirectory } from "./profile.js";
import { methods, relayUrls, type Method, type Params } from "./commands.js";
import {
  frames,
  rpc,
  RpcError,
  socketPath,
  unavailable,
  writeFrame,
} from "./rpc.js";
import type { WatchOptions } from "./watch.js";

const entry = fileURLToPath(new URL("./marmotsd.js", import.meta.url));
const dist = dirname(dirname(entry));
function fingerprint() {
  const hash = createHash("sha256");
  const files = readdirSync(dist, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".js"))
    .sort();
  for (const file of files)
    hash
      .update(file)
      .update("\0")
      .update(readFileSync(join(dist, file)));
  return hash.digest("hex");
}

function stringParam(params: Params, key: string, allowEmpty = false): string {
  const value = params[key];
  if (typeof value !== "string" || (!allowEmpty && !value.length))
    throw new RpcError("BAD_REQUEST", "Expected " + key);
  return value;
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
    options.timeoutMs !== undefined &&
    (!Number.isSafeInteger(options.timeoutMs) ||
      options.timeoutMs < 1 ||
      options.timeoutMs > 2147483647)
  )
    throw new RpcError("BAD_REQUEST", "Invalid timeout");
  return options;
}

export async function runDaemon(dir: string) {
  process.title = "marmotsd";
  prepareDirectory(dir);
  const path = socketPath(dir);
  const lock = await openConnection(join(dir, "daemon", "daemon.lock"));
  try {
    lock.exec("PRAGMA busy_timeout=1000");
    lock.exec("BEGIN EXCLUSIVE");
    const db = await openConnection(join(dir, "marmot.sqlite"));
    try {
      const session = openSession(dir, db);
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
            const method = request.method as Method;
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
                result = await session[method]({
                  name: stringParam(p, "name"),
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
                    p.name === undefined ? undefined : stringParam(p, "name"),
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
                  name: stringParam(p, "name"),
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
    }
  } finally {
    lock.close();
  }
}

export async function startDaemon(dir: string) {
  prepareDirectory(dir);
  socketPath(dir);
  const log = join(dir, "daemon", "daemon.log");
  const fd = openSync(log, "a", 0o600);
  try {
    const child = spawn(process.execPath, [entry, "-d", dir], {
      detached: true,
      stdio: ["ignore", fd, fd],
    });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    child.unref();
  } finally {
    closeSync(fd);
  }
  for (let attempt = 0; attempt < 160; attempt++) {
    try {
      return await rpc(dir, { command: "daemon.status", params: {} });
    } catch (error) {
      if (!unavailable(error)) throw error;
    }
    await delay(50);
  }
  throw new Error("Daemon startup failed. See " + log);
}
