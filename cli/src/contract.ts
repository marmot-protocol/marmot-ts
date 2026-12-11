import type { openSession } from "./session.js";
import type { WatchOptions } from "./watch.js";

/** The daemon's RPC methods. */
export const methods = [
  "signer.generate",
  "signer.status",
  "key-package.ensure",
  "key-package.list",
  "key-package.rotate",
  "key-package.purge",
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
  "group.history",
  "group.promote",
  "group.set-relays",
  "group.list",
  "invite.send",
  "invite.list",
  "invite.preview",
  "invite.accept",
  "message.send",
  "message.reply",
  "message.react",
  "message.reactions",
  "message.list",
  "media.send",
  "media.list",
  "media.download",
  "media.set-endpoints",
  "media.cache.usage",
  "media.cache.rm",
  "media.cache.clear",
  "media.cache.evict",
  "media.cache.sweep",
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
  mediaCache: {
    directory: string;
    encrypted: boolean;
    /** Key file path of an encrypted cache, for restarts; never the key. */
    keyFile: string | null;
  };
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

/** Daemon lifecycle commands the CLI runs itself rather than sending to the daemon. */
export type LifecycleCommand = "daemon.start" | "daemon.run" | "daemon.restart";

/** Every command the CLI can run: an RPC method or a lifecycle command. */
export type CommandName = Method | LifecycleCommand;

/** A parsed command line: what to run, with its validated parameters. */
export type Input<C extends CommandName = CommandName> = {
  [K in C]: {
    command: K;
    params: K extends Method
      ? RpcMethods[K]["params"]
      : { mediaKeyFile?: string };
  };
}[C];

export type Params = Record<string, unknown>;
