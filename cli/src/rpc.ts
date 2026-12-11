import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import type { Input, Method, RpcMethods } from "./contract.js";
import type { WatchRecord } from "./watch.js";

export class RpcError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function socketPath(directory: string) {
  const path = join(directory, "daemon", "rpc.sock");
  if (new TextEncoder().encode(path).length > 100)
    throw new Error("Socket path too long. Use a shorter -d path");
  return path;
}

export async function* frames(
  socket: Socket,
): AsyncGenerator<Record<string, unknown>> {
  socket.setEncoding("utf8");
  let pending = "";
  for await (const chunk of socket) {
    pending += chunk;
    let end;
    while ((end = pending.indexOf("\n")) >= 0) {
      if (end > 8 * 1024 * 1024) throw new Error("RPC frame too large");
      const frame: unknown = JSON.parse(pending.slice(0, end));
      pending = pending.slice(end + 1);
      if (!frame || typeof frame !== "object" || Array.isArray(frame))
        throw new Error("Invalid RPC frame");
      yield frame as Record<string, unknown>;
    }
    if (pending.length > 8 * 1024 * 1024)
      throw new Error("RPC frame too large");
  }
}

export function writeFrame(socket: Socket, frame: unknown) {
  return new Promise<void>((resolve, reject) => {
    socket.write(JSON.stringify(frame) + "\n", (error) =>
      error ? reject(error) : resolve(),
    );
  });
}

export async function rpc<M extends Method>(
  dir: string,
  { command: method, params }: Input<M>,
  deliver?: (record: WatchRecord) => Promise<void>,
): Promise<RpcMethods[M]["result"]> {
  const socket = createConnection(socketPath(dir));
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    // Watches and media transfers can be silent for longer than a minute.
    if (!["watch", "media.send", "media.download"].includes(method))
      socket.setTimeout(60000, () =>
        socket.destroy(new Error("Daemon request timed out")),
      );
    await writeFrame(socket, { jsonrpc: "2.0", id: 1, method, params });
    for await (const frame of frames(socket)) {
      if (frame.jsonrpc !== "2.0") throw new Error("Invalid daemon response");
      if (frame.method === "stream" && deliver) {
        const item = frame.params as { id: number; data: WatchRecord };
        if (item.id !== 1) throw new Error("Invalid stream ID");
        await deliver(item.data);
        await writeFrame(socket, {
          jsonrpc: "2.0",
          method: "ack",
          params: { id: 1, position: item.data.position },
        });
        continue;
      }
      if (frame.id !== 1) throw new Error("Unexpected daemon response");
      if (frame.error) {
        const error = frame.error as {
          message: string;
          data?: { code?: string };
        };
        throw new RpcError(error.data?.code ?? "INTERNAL", error.message);
      }
      return frame.result as RpcMethods[M]["result"];
    }
    throw new Error("Daemon closed the connection before replying");
  } finally {
    socket.destroy();
  }
}

export function unavailable(error: unknown) {
  return ["ENOENT", "ECONNREFUSED"].includes(
    (error as NodeJS.ErrnoException).code ?? "",
  );
}
