import {
  Command,
  type CommandUnknownOpts,
  type Option,
} from "@commander-js/extra-typings";
import { UsageError } from "./arguments.js";
import type { Input } from "./contract.js";

/** Options every command inherits from the root command. */
export interface GlobalOptions {
  directory?: string;
  profile?: string;
  json: boolean;
  autostart: boolean;
}

/** Runs a parsed command line: the real CLI talks to the daemon, tests record it. */
export type Runner = (input: Input, globals: GlobalOptions) => Promise<void>;

/** What command actions are given. */
export interface CommandContext {
  /** Runs `input` with the global options of `command`. */
  request(command: CommandUnknownOpts, input: Input): Promise<void>;
  /** Reads all of standard input, for `--stdin`. */
  readStdin(): Promise<string>;
}

/** Reads the root command's global options from any command. */
export function globals(command: CommandUnknownOpts): GlobalOptions {
  const o = command.optsWithGlobals() as Record<string, unknown>;
  return {
    directory: typeof o.directory === "string" ? o.directory : undefined,
    profile: typeof o.profile === "string" ? o.profile : undefined,
    json: o.json === true,
    autostart: o.autostart !== false,
  };
}

/** The command's full spelling, such as `marmots group create`. */
export function commandPath(command: CommandUnknownOpts) {
  const names = [];
  for (let c: CommandUnknownOpts | null = command; c; c = c.parent)
    names.unshift(c.name());
  return names.join(" ");
}

/**
 * A command that only groups subcommands, such as `group`. Run alone or with an
 * unknown subcommand it fails with the list of its subcommands.
 */
export function family(name: string, description: string) {
  return new Command(name)
    .description(description)
    .allowExcessArguments()
    .action(function () {
      throw subcommandError(this);
    });
}

function subcommandError(command: CommandUnknownOpts) {
  const path = commandPath(command);
  const label = path.split(" ").slice(1).join(" ");
  const valid = command.commands.map((c) => c.name()).join(", ");
  const unknown = command.args[0];
  return new UsageError(
    unknown === undefined
      ? `Missing ${label} subcommand. Choose one of: ${valid}. See ${path} --help`
      : `Unknown command '${label} ${unknown}'. ${label} subcommands: ${valid}. See ${path} --help`,
  );
}

/** Options that may be given more than once; every other option may not. */
export const repeatableOptions = new WeakSet<Option>();

/** Marks `option` as repeatable, collecting every value into an array. */
export function repeatable<Usage extends string>(option: Option<Usage>) {
  repeatableOptions.add(option as Option);
  return option.argParser((value: string, previous: string[] | undefined) => [
    ...(previous ?? []),
    value,
  ]);
}
