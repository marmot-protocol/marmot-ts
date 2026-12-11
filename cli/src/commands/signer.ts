import { family, type CommandContext } from "../context.js";

/** `marmots signer …`: the profile's Nostr key. */
export function signerCommand(context: CommandContext) {
  const signer = family("signer", "Create or inspect the profile's signer.");
  signer
    .command("generate")
    .description("Generate a new key unless the profile already has one")
    .action((_options, command) =>
      context.request(command, { command: "signer.generate", params: {} }),
    );
  signer
    .command("status")
    .description("Print the signer's public key")
    .action((_options, command) =>
      context.request(command, { command: "signer.status", params: {} }),
    );
  return signer.addHelpText(
    "after",
    `
generate keeps an existing signer and reports it with "created": false.
status fails with NO_SIGNER until the profile has a signer.`,
  );
}
