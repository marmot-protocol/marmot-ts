import { parseArgs } from "node:util";
import type { openSession } from "./session.js";
import type { WatchOptions } from "./watch.js";

export const help = `Usage: marmots [-d DIRECTORY | --profile NAME] [--json] [--no-autostart] COMMAND

daemon start | run | restart | stop | status
config get | set-relays URL...
signer generate | status
profile set --name NAME | get [PUBKEY]
key-package ensure | list
group create NAME | info GROUP | list | members GROUP | admins GROUP | relays GROUP
group promote GROUP PUBKEY | demote GROUP PUBKEY | remove GROUP PUBKEY | leave GROUP
group update GROUP [--name NAME] [--description TEXT] [--avatar-url URL] [--retention SECONDS] | set-relays GROUP URL...
group self-update GROUP | enable-disbanding GROUP | disband GROUP --confirm | disband-status GROUP
invite send GROUP PUBKEY | list | preview INVITE | accept INVITE
message send GROUP TEXT | send GROUP --stdin | list GROUP [--limit N]
watch GROUP [--cursor NAME] [--once] [--timeout 30s]

Set relays separately for each participant. IDs and public keys are full hex.
A named watch starts at the current local position, then resumes on subsequent runs.
Watch emits one JSON record per line. A timeout exits with code 2.
`;

export const methods = [
  "signer.generate",
  "signer.status",
  "key-package.ensure",
  "key-package.list",
  "profile.get",
  "profile.set",
  "group.create",
  "group.info",
  "group.leave",
  "group.update",
  "group.remove",
  "group.demote",
  "group.relays",
  "group.admins",
  "group.self-update",
  "group.enable-disbanding",
  "group.disband",
  "group.disband-status",
  "group.members",
  "group.promote",
  "group.set-relays",
  "group.list",
  "invite.send",
  "invite.list",
  "invite.preview",
  "invite.accept",
  "message.send",
  "message.list",
  "config.get",
  "config.set-relays",
  "daemon.status",
  "daemon.stop",
  "watch",
] as const;
type Session = ReturnType<typeof openSession>;
type SessionMethod = Exclude<keyof Session, "start" | "close" | "watch">;
type Empty = Record<string, never>;
type Config = { relays: string[] };
export type DaemonStatus = {
  running: true;
  pid: number;
  runtime: string;
  version: string;
  executable: string;
  entry: string;
  directory: string;
  build: string;
  stale?: boolean;
};

/** Shared command contract. Session methods take their types from the implementation. */
export type RpcMethods = {
  [M in SessionMethod]: {
    params: Parameters<Session[M]> extends []
      ? Empty
      : NonNullable<Parameters<Session[M]>[0]>;
    result: Awaited<ReturnType<Session[M]>>;
  };
} & {
  "daemon.status": { params: { checkBuild?: boolean }; result: DaemonStatus };
  "daemon.stop": { params: Empty; result: { stopping: true } };
  "config.get": { params: Empty; result: Config };
  "config.set-relays": { params: Config; result: Config };
  watch: { params: { groupId: string; options: WatchOptions }; result: null };
};
export type Method = keyof RpcMethods;
export type Command = Method | "daemon.start" | "daemon.run" | "daemon.restart";
export type Input<C extends Command = Command> = {
  [K in C]: {
    command: K;
    params: K extends Method ? RpcMethods[K]["params"] : Empty;
  };
}[C];
export type Params = Record<string, unknown>;

export function args(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      directory: { type: "string", short: "d" },
      profile: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      "no-autostart": { type: "boolean" },
      name: { type: "string" },
      "avatar-url": { type: "string" },
      retention: { type: "string" },
      description: { type: "string" },
      stdin: { type: "boolean" },
      limit: { type: "string" },
      cursor: { type: "string" },
      confirm: { type: "boolean" },
      once: { type: "boolean" },
      timeout: { type: "string" },
    },
  });
}

export function parseDuration(value: string) {
  const match = /^(\d+)(ms|s|m)$/.exec(value);
  if (!match) throw new Error("Use a timeout such as 500ms, 30s, or 1m");
  const ms = Number(match[1]) * ({ ms: 1, s: 1000, m: 60000 }[match[2]!] ?? 1);
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2147483647)
    throw new Error("Timeout is out of range");
  return ms;
}

export async function parseCommand(
  { values, positionals }: ReturnType<typeof args>,
  readInput: () => Promise<string>,
): Promise<Input> {
  const command = (
    positionals[0] === "watch" ? "watch" : positionals.slice(0, 2).join(".")
  ) as Command;
  if (
    !(
      [...methods, "daemon.run", "daemon.start", "daemon.restart"] as string[]
    ).includes(command)
  )
    throw new Error("Unknown command. See marmots --help");
  const operands = positionals.slice(command === "watch" ? 1 : 2);
  const switches: Record<string, Command[]> = {
    name: ["profile.set", "group.update"],
    description: ["group.update"],
    "avatar-url": ["group.update"],
    retention: ["group.update"],
    stdin: ["message.send"],
    limit: ["message.list"],
    cursor: ["watch"],
    confirm: ["group.disband"],
    once: ["watch"],
    timeout: ["watch"],
  };
  for (const [key, allowed] of Object.entries(switches)) {
    if (key in values && !allowed.includes(command))
      throw new Error("--" + key + " does not apply to " + command);
  }
  function arity(min: number, max = min) {
    if (operands.length < min || operands.length > max)
      throw new Error(
        "Invalid arguments for " + command + ". See marmots --help",
      );
  }
  switch (command) {
    case "config.set-relays":
      arity(1, Infinity);
      return { command, params: { relays: relayUrls(operands) } };
    case "group.set-relays":
      arity(2, Infinity);
      return {
        command,
        params: { groupId: operands[0], relays: relayUrls(operands.slice(1)) },
      };
    case "group.create":
      arity(1);
      return { command, params: { name: operands[0] } };
    case "group.update":
      arity(1);
      if (
        values.name === undefined &&
        values.description === undefined &&
        values["avatar-url"] === undefined &&
        values.retention === undefined
      )
        throw new Error("Supply at least one group metadata field");
      return {
        command,
        params: {
          groupId: operands[0],
          name: values.name,
          description: values.description,
          avatarUrl: values["avatar-url"],
          retention: values.retention,
        },
      };
    case "group.disband":
      arity(1);
      if (!values.confirm)
        throw new Error("Pass --confirm to disband permanently");
      return { command, params: { groupId: operands[0], confirm: true } };
    case "group.self-update":
    case "group.enable-disbanding":
    case "group.disband-status":
    case "group.members":
    case "group.admins":
    case "group.relays":
    case "group.leave":
    case "group.info":
      arity(1);
      return { command, params: { groupId: operands[0] } };
    case "group.remove":
    case "group.demote":
    case "group.promote":
    case "invite.send":
      arity(2);
      return { command, params: { groupId: operands[0], pubkey: operands[1] } };
    case "invite.accept":
    case "invite.preview":
      arity(1);
      return { command, params: { inviteId: operands[0] } };
    case "profile.set":
      arity(0);
      if (!values.name?.trim()) throw new Error("Pass --name NAME");
      return { command, params: { name: values.name } };
    case "profile.get":
      arity(0, 1);
      return { command, params: { pubkey: operands[0] } };
    case "message.send":
      arity(values.stdin ? 1 : 2);
      return {
        command,
        params: {
          groupId: operands[0],
          content: values.stdin ? await readInput() : operands[1],
        },
      };
    case "message.list": {
      arity(1);
      const limit = Number(values.limit ?? 50);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
        throw new Error("Expected a message limit between 1 and 1000");
      return { command, params: { groupId: operands[0], limit } };
    }
    case "watch": {
      arity(1);
      const options: WatchOptions = {};
      if (values.cursor !== undefined) options.cursor = values.cursor;
      if (values.once) options.once = true;
      if (values.timeout !== undefined)
        options.timeoutMs = parseDuration(values.timeout);
      return { command, params: { groupId: operands[0], options } };
    }
    default:
      arity(0);
      return { command, params: {} };
  }
}

export function relayUrls(values: unknown): string[] {
  if (!Array.isArray(values) || !values.length)
    throw new Error("Supply at least one relay URL");
  return [
    ...new Set(
      values.map((value) => {
        if (typeof value !== "string") throw new Error("Expected relay URL");
        const url = new URL(value);
        if (
          !["ws:", "wss:"].includes(url.protocol) ||
          url.username ||
          url.password ||
          url.hash
        )
          throw new Error("Expected ws:// or wss:// relay URL");
        return url.href;
      }),
    ),
  ];
}
