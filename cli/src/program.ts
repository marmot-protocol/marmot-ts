import {
  Command,
  CommanderError,
  Option,
  type CommandUnknownOpts,
  type OutputConfiguration,
} from "@commander-js/extra-typings";
import { UsageError } from "./arguments.js";
import {
  commandPath,
  globals,
  repeatableOptions,
  type CommandContext,
  type Runner,
} from "./context.js";
import { configCommand } from "./commands/config.js";
import { daemonCommand } from "./commands/daemon.js";
import { groupCommand } from "./commands/group.js";
import { inviteCommand } from "./commands/invite.js";
import { keyPackageCommand } from "./commands/key-package.js";
import { mediaCommand } from "./commands/media.js";
import { messageCommand } from "./commands/message.js";
import { profileCommand } from "./commands/profile.js";
import { signerCommand } from "./commands/signer.js";
import { watchCommand } from "./commands/watch.js";

/**
 * Rejects an option of `command` given twice, which commander would silently
 * overwrite; options marked {@link repeatable} collect every value instead.
 */
function rejectRepeatedOptions(command: CommandUnknownOpts) {
  for (const option of command.options as readonly Option[]) {
    if (repeatableOptions.has(option)) continue;
    let seen = false;
    command.on(`option:${option.name()}`, () => {
      if (seen)
        throw new UsageError(
          `${option.flags.replace(/ [<[].*$/, "").replace(", ", "/")} was given more than once. Pass it once`,
        );
      seen = true;
    });
  }
}

/** Turns commander's own errors into usage errors that name the command's help. */
function configure(command: CommandUnknownOpts, output: OutputConfiguration) {
  command
    .configureOutput({ ...output, outputError: () => {} })
    .configureHelp({ showGlobalOptions: true })
    .helpOption("-h, --help", "Show help")
    .exitOverride((error: CommanderError) => {
      // Help and --version end the program successfully.
      if (error.exitCode === 0) throw error;
      const message = error.message.replace(/^error: /, "").replace(/\.$/, "");
      const hint =
        error.code === "commander.unknownOption"
          ? " To pass an argument starting with '-', put it after '--'."
          : "";
      throw new UsageError(
        `${message[0]!.toUpperCase()}${message.slice(1)}.${hint} See ${commandPath(command)} --help`,
      );
    });
  rejectRepeatedOptions(command);
  // Families accept a stray word to name it in their error; commands do not.
  if (!command.commands.length) command.allowExcessArguments(false);
  for (const sub of command.commands) configure(sub, output);
}

export interface ProgramOptions {
  /** Runs each parsed command. */
  run: Runner;
  /** Reads all of standard input, for `--stdin`. */
  readStdin: () => Promise<string>;
  /** The version `--version` prints. */
  version?: string;
  /** Where help and version text go; standard output by default. */
  output?: OutputConfiguration;
}

/** The `marmots` command line. Parse it with `parseAsync(args, { from: "user" })`. */
export function createProgram({
  run,
  readStdin,
  version = "unknown",
  output = {},
}: ProgramOptions) {
  const context: CommandContext = {
    request: (command, input) => run(input, globals(command)),
    readStdin,
  };
  const program = new Command("marmots")
    .description("Marmot (MLS over Nostr) groups from the command line.")
    .version(version, "--version", "Print the marmots version")
    .addOption(
      new Option("-d, --directory <dir>", "Use exactly this profile directory"),
    )
    .addOption(
      new Option(
        "--profile <name>",
        "Use the named profile under $MARMOTS_HOME/profiles",
      ).conflicts("directory"),
    )
    .option(
      "--json",
      'Print output as compact one-line JSON, and errors as {"error":{"code":"...","message":"..."}} on stderr',
    )
    .option("--no-autostart", "Fail instead of starting the profile daemon")
    .allowExcessArguments()
    .action(function () {
      if (this.args.length)
        throw new UsageError(
          `Unknown command '${this.args[0]}'. Commands: ${this.commands.map((c) => c.name()).join(", ")}. See marmots --help`,
        );
      this.outputHelp();
    })
    .addHelpText(
      "after",
      `
Output is JSON (indented unless --json). Set relays separately for each participant.
Group IDs are hex. Invite IDs and public keys are 64 hex characters.
A timeout exits with code 2; other errors with 1.
Run marmots COMMAND --help (for example marmots group --help) for details.`,
    )
    .addCommand(daemonCommand(context))
    .addCommand(configCommand(context))
    .addCommand(signerCommand(context))
    .addCommand(profileCommand(context))
    .addCommand(keyPackageCommand(context))
    .addCommand(groupCommand(context))
    .addCommand(inviteCommand(context))
    .addCommand(messageCommand(context))
    .addCommand(mediaCommand(context))
    .addCommand(watchCommand(context));
  configure(program, output);
  return program;
}
