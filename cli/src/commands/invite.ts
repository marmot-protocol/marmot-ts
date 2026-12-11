import { groupId, inviteId, recipient, type Recipient } from "../arguments.js";
import { family, type CommandContext } from "../context.js";

/** `marmots invite …`: Welcomes sent and received. */
export function inviteCommand(context: CommandContext) {
  const invite = family("invite", "Invite members and join groups.");
  invite
    .command("send")
    .description("Add a member to a group and send them a Welcome")
    .argument("<group>", "Hex MLS group ID", groupId)
    .argument("<pubkey>", "Hex public key, npub or nprofile", recipient)
    .action((group, { pubkey, relays }: Recipient, _options, command) =>
      context.request(command, {
        command: "invite.send",
        params: {
          groupId: group,
          pubkey,
          ...(relays.length ? { relays } : {}),
        },
      }),
    );
  invite
    .command("list")
    .description("List pending invites")
    .action((_options, command) =>
      context.request(command, { command: "invite.list", params: {} }),
    );
  invite
    .command("preview")
    .description("Show the group an invite joins")
    .argument("<invite>", "inviteId from invite list", inviteId)
    .action((id, _options, command) =>
      context.request(command, {
        command: "invite.preview",
        params: { inviteId: id },
      }),
    );
  invite
    .command("accept")
    .description("Join the group of an invite")
    .argument("<invite>", "inviteId from invite list", inviteId)
    .action((id, _options, command) =>
      context.request(command, {
        command: "invite.accept",
        params: { inviteId: id },
      }),
    );
  return invite.addHelpText(
    "after",
    `
GROUP is the hex MLS group ID. PUBKEY is a 64-character hex public key, an npub or an
nprofile. An nprofile's relays are also searched for key packages, which finds people who
publish no relay list, and receive the Welcome when they publish no inbox list (kind 10050).
INVITE is the 64-character hex inviteId shown by invite list.
accept reports the key package it consumed and its replacement as keyPackage.consumed and
keyPackage.replacement; when replacement is null, run key-package ensure.
invite send prints the group and, under welcome, the relays that took the Welcome.
invite preview's welcomeEpoch and invite accept's output reflect the Welcome, which
may be older than the group; run group info for the current state.`,
  );
}
