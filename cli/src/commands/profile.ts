import { nonEmptyName, pubkey } from "../arguments.js";
import { family, type CommandContext } from "../context.js";

/** `marmots profile …`: Nostr profile metadata. */
export function profileCommand(context: CommandContext) {
  const profile = family("profile", "Read or set Nostr profile metadata.");
  profile
    .command("set")
    .description("Set your display name")
    .requiredOption("--name <name>", "Display name", (name) =>
      nonEmptyName(name, "Profile name"),
    )
    .action(({ name }, command) =>
      context.request(command, { command: "profile.set", params: { name } }),
    );
  profile
    .command("get")
    .description("Print a profile, yours by default")
    .argument("[pubkey]", "64-character hex public key", pubkey)
    .action((key, _options, command) =>
      context.request(command, {
        command: "profile.get",
        params: { pubkey: key },
      }),
    );
  return profile;
}
