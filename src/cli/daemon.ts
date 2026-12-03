import { createConnection, createServer, type Socket } from "node:net";
import { openSync, closeSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { openConnection, openSession } from "./session.js";
import { prepareDirectory } from "./profile.js";

const entry = fileURLToPath(new URL("./main.js", import.meta.url));
const socketPath = (dir: string) => join(dir, "daemon", "rpc.sock");
type Method =
  keyof ReturnType<typeof openSession> | "daemon.status" | "daemon.stop";

function frame(socket: Socket, receive: (line: string) => void) {
  let pending = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    pending += chunk;
    const end = pending.indexOf("\n");
    if (pending.length > 8 * 1024 * 1024)
      socket.destroy(new Error("RPC frame too large"));
    else if (end >= 0) {
      socket.pause();
      receive(pending.slice(0, end));
    }
  });
}

export async function runDaemon(dir: string) {
  prepareDirectory(dir);
  const path = socketPath(dir);
  if (new TextEncoder().encode(path).length > 100)
    throw new Error("Socket path too long. Use a shorter -d path");
  // SQLite releases this OS lock even after SIGKILL. Keep its inode across restarts.
  const lock = await openConnection(join(dir, "daemon", "daemon.lock"));
  try {
    lock.exec("BEGIN EXCLUSIVE");
    const db = await openConnection(join(dir, "marmot.sqlite"));
    try {
      const methods = openSession(dir, db);
      const server = createServer((socket) => {
        socket.on("error", () => socket.destroy());
        socket.setTimeout(5000, () => socket.destroy());
        frame(socket, async (line) => {
          let id = null;
          try {
            const request = JSON.parse(line);
            id = request.id;
            const method: Method = request.method;
            if (request.jsonrpc !== "2.0" || typeof id !== "number")
              throw new Error("Invalid RPC request");
            let result;
            if (method === "daemon.status")
              result = {
                running: true,
                pid: process.pid,
                runtime: process.versions.bun ? "bun" : "node",
                version: process.versions.bun ?? process.versions.node,
                executable: process.execPath,
                entry,
                directory: dir,
              };
            else if (method === "daemon.stop") {
              result = { stopping: true };
              server.close();
            } else if (Object.hasOwn(methods, method))
              result = await methods[method]();
            else throw new Error("Unknown method");
            socket.end(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
          } catch (error) {
            socket.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                error: {
                  code: -32000,
                  message:
                    error instanceof Error ? error.message : String(error),
                },
              }) + "\n",
            );
          }
        });
      });
      rmSync(path, { force: true });
      const stop = () => server.close();
      process.once("SIGTERM", stop);
      process.once("SIGINT", stop);
      try {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.once("close", resolve);
          server.listen(path);
        });
      } finally {
        process.off("SIGTERM", stop);
        process.off("SIGINT", stop);
      }
    } finally {
      db.close();
    }
  } finally {
    lock.close();
  }
}

export function rpc(dir: string, method: Method): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath(dir));
    socket.on("error", reject);
    socket.on("close", () => reject(new Error("Daemon closed the connection")));
    socket.setTimeout(5000, () =>
      socket.destroy(new Error("Daemon timed out")),
    );
    socket.on("connect", () =>
      socket.write(
        JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} }) + "\n",
      ),
    );
    frame(socket, (line) => {
      socket.destroy();
      try {
        const reply = JSON.parse(line);
        if (reply.error) throw new Error(reply.error.message);
        resolve(reply.result);
      } catch (error) {
        reject(error);
      }
    });
  });
}

export function unavailable(error: unknown) {
  return ["ENOENT", "ECONNREFUSED"].includes(
    (error as NodeJS.ErrnoException).code ?? "",
  );
}

export async function startDaemon(dir: string) {
  prepareDirectory(dir);
  const log = join(dir, "daemon", "daemon.log");
  const fd = openSync(log, "a", 0o600);
  try {
    const child = spawn(process.execPath, [entry, "-d", dir, "daemon", "run"], {
      detached: true,
      stdio: ["ignore", fd, fd],
    });
    child.unref();
  } finally {
    closeSync(fd);
  }
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      return await rpc(dir, "daemon.status");
    } catch (error) {
      if (!unavailable(error)) throw error;
    }
    await delay(50);
  }
  throw new Error("Daemon startup failed. See " + log);
}
