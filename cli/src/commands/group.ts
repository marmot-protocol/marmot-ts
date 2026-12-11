import { Option } from "@commander-js/extra-typings";
import {
  blossomUrls,
  groupId,
  nonEmptyName,
  parseRetention,
  pubkey,
  relayArguments,
  UsageError,
} from "../arguments.js";
import type { Method } from "../contract.js";
import { family, repeatable, type CommandContext } from "../context.js";

/** Group commands that take only GROUP. */
type GroupMethod = Extract<
  Method,
  | "group.info"
  | "group.members"
  | "group.history"
  | "group.admins"
  | "group.relays"
  | "group.leave"
  | "group.self-update"
  | "group.enable-disbanding"
  | "group.disband-status"
>;

/** Group commands that take GROUP and PUBKEY. */
type MemberMethod = Extract<
  Method,
  "group.promote" | "group.demote" | "group.remove"
>;

/** `marmots group …`: groups you belong to. */
export function groupCommand(context: CommandContext) {
  const group = family(
    "group",
    "Create groups and manage their members, admins and metadata.",
  );
  const byGroup = (name: string, description: string, method: GroupMethod) =>
    group
      .command(name)
      .description(description)
      .argument("<group>", "Hex MLS group ID", groupId)
      .action((id, _options, command) =>
        context.request(command, { command: method, params: { groupId: id } }),
      );
  const byMember = (name: string, description: string, method: MemberMethod) =>
    group
      .command(name)
      .description(description)
      .argument("<group>", "Hex MLS group ID", groupId)
      .argument("<pubkey>", "64-character hex public key", pubkey)
      .action((id, key, _options, command) =>
        context.request(command, {
          command: method,
          params: { groupId: id, pubkey: key },
        }),
      );

  group
    .command("create")
    .description("Create a group with you as its admin")
    .argument("<name>", "Group name", (name) =>
      nonEmptyName(name, "Group name"),
    )
    .addOption(
      repeatable(
        new Option(
          "--blossom <url>",
          "Blossom server for encrypted media (repeatable)",
        ),
      ),
    )
    .action((name, { blossom }, command) =>
      context.request(command, {
        command: "group.create",
        params: {
          name,
          ...(blossom ? { mediaEndpoints: blossomUrls(blossom) } : {}),
        },
      }),
    );
  byGroup("info", "Print a group's state", "group.info");
  group
    .command("list")
    .description("List your groups")
    .action((_options, command) =>
      context.request(command, { command: "group.list", params: {} }),
    );
  byGroup("members", "List a group's members", "group.members");
  byGroup("history", "List the group's retained epochs", "group.history");
  byGroup("admins", "List a group's admins", "group.admins");
  byGroup("relays", "List a group's relays", "group.relays");
  byMember("promote", "Make a member an admin", "group.promote");
  byMember("demote", "Remove a member's admin rights", "group.demote");
  byMember("remove", "Remove a member from the group", "group.remove");
  byGroup("leave", "Leave a group", "group.leave");
  group
    .command("update")
    .description("Change a group's metadata")
    .argument("<group>", "Hex MLS group ID", groupId)
    .option("--name <name>", "Group name", (name) =>
      nonEmptyName(name, "Group name"),
    )
    .option("--description <text>", 'Description ("" clears it)')
    .option("--avatar-url <url>", "Avatar image URL")
    .option(
      "--retention <duration>",
      "Message retention, such as 3600, 12h or 30d (0 keeps forever)",
      parseRetention,
    )
    .action((id, options, command) => {
      const { name, description, avatarUrl, retention } = options;
      if (Object.values(options).every((value) => value === undefined))
        throw new UsageError(
          "Supply at least one group metadata field: --name, --description, --avatar-url or --retention",
        );
      return context.request(command, {
        command: "group.update",
        params: { groupId: id, name, description, avatarUrl, retention },
      });
    });
  group
    .command("set-relays")
    .description("Replace a group's relays")
    .argument("<group>", "Hex MLS group ID", groupId)
    .argument("<urls...>", "ws:// or wss:// relay URLs")
    .action((id, urls, _options, command) =>
      context.request(command, {
        command: "group.set-relays",
        params: { groupId: id, relays: relayArguments(urls) },
      }),
    );
  byGroup("self-update", "Rotate your MLS leaf", "group.self-update");
  byGroup(
    "enable-disbanding",
    "Allow admins to disband the group",
    "group.enable-disbanding",
  );
  group
    .command("disband")
    .description("Disband the group permanently")
    .argument("<group>", "Hex MLS group ID", groupId)
    .option("--confirm", "Confirm disbanding permanently")
    .action((id, { confirm }, command) => {
      if (!confirm)
        throw new UsageError("Pass --confirm to disband permanently");
      return context.request(command, {
        command: "group.disband",
        params: { groupId: id, confirm: true },
      });
    });
  byGroup(
    "disband-status",
    "Show the group's disbanding state",
    "group.disband-status",
  );
  return group.addHelpText(
    "after",
    `
GROUP is the hex MLS group ID. PUBKEY is a 64-character hex public key.
nostrGroupId in group output is the h tag of the group's kind-445 events on relays.
--retention takes seconds (3600) or a duration such as 30s, 15m, 12h or 30d; 0 retains indefinitely.
--description "" clears the description.
create enables encrypted media only with --blossom servers (repeatable);
there is no default server. mediaEndpoints in group output lists them.
history lists each retained epoch, oldest first, with its committer and changes;
changes is absent for the oldest epoch when earlier history was pruned.`,
  );
}
