import { keyPackageRef } from "../arguments.js";
import { family, type CommandContext } from "../context.js";

/** `marmots key-package …`: the key packages others invite you with. */
export function keyPackageCommand(context: CommandContext) {
  const keyPackage = family(
    "key-package",
    "Publish, list, rotate and delete your key packages.",
  );
  keyPackage
    .command("ensure")
    .description("Publish a key package unless an unused one is there")
    .action((_options, command) =>
      context.request(command, { command: "key-package.ensure", params: {} }),
    );
  keyPackage
    .command("list")
    .description("List your key packages")
    .action((_options, command) =>
      context.request(command, { command: "key-package.list", params: {} }),
    );
  keyPackage
    .command("rotate")
    .description("Replace a key package in its slot")
    .argument("<ref>", "Key package ref from key-package list", keyPackageRef)
    .action((ref, _options, command) =>
      context.request(command, {
        command: "key-package.rotate",
        params: { ref },
      }),
    );
  keyPackage
    .command("purge")
    .description("Delete key packages from relays and locally")
    .argument("<refs...>", "Key package refs from key-package list")
    .action((refs, _options, command) =>
      context.request(command, {
        command: "key-package.purge",
        params: { refs: refs.map(keyPackageRef) },
      }),
    );
  return keyPackage.addHelpText(
    "after",
    `
REF is the hex key package ref shown by key-package list.
ensure publishes a key package to the configured relays unless an unused one is already there.
Accepting an invite consumes your key package and publishes a replacement into its slot,
so list shows used packages next to their replacement under the same identifier.
eventId is the relay event that invite send and invite preview name.
nonCurrent marks old packages that lack a current account identity proof; purge them.
rotate replaces a package in its slot on the configured relays and deletes its private keys.
purge asks relays to delete the packages (NIP-09) and deletes them locally.
Rotating or purging a package breaks invites already sent to it.`,
  );
}
