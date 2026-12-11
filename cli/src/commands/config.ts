import { relayArguments } from "../arguments.js";
import { family, type CommandContext } from "../context.js";

/** `marmots config …`: profile settings. */
export function configCommand(context: CommandContext) {
  const config = family("config", "Read or change the profile's relays.");
  config
    .command("get")
    .description("Print the settings")
    .action((_options, command) =>
      context.request(command, { command: "config.get", params: {} }),
    );
  config
    .command("set-relays")
    .description("Replace the relay list")
    .argument("<urls...>", "ws:// or wss:// relay URLs")
    .action((urls, _options, command) =>
      context.request(command, {
        command: "config.set-relays",
        params: { relays: relayArguments(urls) },
      }),
    );
  return config.addHelpText(
    "after",
    "\nset-relays persists the relay URLs and restarts the daemon when the relay set changes.",
  );
}
