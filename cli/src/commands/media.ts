import { basename, resolve } from "node:path";
import {
  attachmentIndex,
  blossomUrls,
  groupId,
  messageId,
  mimeType,
  parseAge,
  parseSize,
  UsageError,
} from "../arguments.js";
import type { Method } from "../contract.js";
import { family, type CommandContext } from "../context.js";
import { guessMediaType } from "../media.js";

/** Cache commands that take an optional GROUP. */
type CacheMethod = Extract<
  Method,
  "media.cache.usage" | "media.cache.clear" | "media.cache.sweep"
>;

/** `marmots media …`: encrypted attachments and the media cache. */
export function mediaCommand(context: CommandContext) {
  const media = family(
    "media",
    "Send, list and download encrypted attachments, and manage the media cache.",
  );
  media
    .command("send")
    .description("Send files in one message")
    .argument("<group>", "Hex MLS group ID", groupId)
    .argument("<files...>", "Files to encrypt and upload")
    .option("--message <text>", "Message text sent with the files")
    .option("--type <mime>", "MIME type of every file", mimeType)
    .action((id, paths, { message, type }, command) => {
      const files = paths.map((file) => {
        const filename = basename(file).trim();
        if (!filename || filename === "." || filename === "..")
          throw new UsageError(`Invalid FILE '${file}': expected a file path`);
        return {
          // The daemon runs elsewhere: hand it an absolute path.
          path: resolve(file),
          filename,
          type: type ?? guessMediaType(filename),
        };
      });
      return context.request(command, {
        command: "media.send",
        params: {
          groupId: id,
          files,
          ...(message !== undefined ? { caption: message } : {}),
        },
      });
    });
  media
    .command("list")
    .description("List every attachment in a group")
    .argument("<group>", "Hex MLS group ID", groupId)
    .action((id, _options, command) =>
      context.request(command, {
        command: "media.list",
        params: { groupId: id },
      }),
    );
  media
    .command("download")
    .description("Write an attachment to a file")
    .argument("<group>", "Hex MLS group ID", groupId)
    .argument("<message>", "64-character hex message ID", messageId)
    .argument("[index]", "Attachment index", attachmentIndex, 0)
    .option("--output <path>", "File or directory to write to")
    .action((id, message, index, { output }, command) =>
      context.request(command, {
        command: "media.download",
        params: {
          groupId: id,
          messageId: message,
          index,
          ...(output !== undefined ? { output: resolve(output) } : {}),
          directory: process.cwd(),
        },
      }),
    );
  media
    .command("set-endpoints")
    .description("Replace the group's Blossom servers (admins only)")
    .argument("<group>", "Hex MLS group ID", groupId)
    .argument("<urls...>", "https:// Blossom server URLs")
    .action((id, urls, _options, command) =>
      context.request(command, {
        command: "media.set-endpoints",
        params: { groupId: id, urls: blossomUrls(urls) },
      }),
    );

  const cache = family("cache", "Inspect and trim the media cache");
  media.addCommand(cache);
  const byOptionalGroup = (
    name: string,
    description: string,
    method: CacheMethod,
  ) =>
    cache
      .command(name)
      .description(description)
      .argument("[group]", "Hex MLS group ID; every group by default", groupId)
      .action((id, _options, command) =>
        context.request(command, {
          command: method,
          params: id === undefined ? {} : { groupId: id },
        }),
      );
  byOptionalGroup(
    "usage",
    "Print cached entries and bytes",
    "media.cache.usage",
  );
  cache
    .command("rm")
    .description("Drop one cached attachment")
    .argument("<group>", "Hex MLS group ID", groupId)
    .argument("<message>", "64-character hex message ID", messageId)
    .argument("[index]", "Attachment index", attachmentIndex, 0)
    .action((id, message, index, _options, command) =>
      context.request(command, {
        command: "media.cache.rm",
        params: { groupId: id, messageId: message, index },
      }),
    );
  byOptionalGroup("clear", "Drop cached media", "media.cache.clear");
  cache
    .command("evict")
    .description("Drop old or least recently read attachments")
    .option("--max-bytes <size>", "Keep at most SIZE, such as 500M", parseSize)
    .option(
      "--older-than <duration>",
      "Drop entries unread for 30m, 12h, 30d…",
      parseAge,
    )
    .action(({ maxBytes, olderThan }, command) => {
      if (maxBytes === undefined && olderThan === undefined)
        throw new UsageError(
          "Pass --max-bytes, --older-than or both. See marmots media cache evict --help",
        );
      return context.request(command, {
        command: "media.cache.evict",
        params: {
          ...(maxBytes !== undefined ? { maxBytes } : {}),
          ...(olderThan !== undefined ? { olderThanMs: olderThan } : {}),
        },
      });
    });
  byOptionalGroup(
    "sweep",
    "Delete cached media no message needs",
    "media.cache.sweep",
  );
  return media.addHelpText(
    "after",
    `
GROUP is the hex MLS group ID. MESSAGE is the 64-character hex message ID.
send encrypts each FILE, uploads it to every Blossom server of the group, and sends
one message carrying them all, with --message as its text. --type sets the MIME
type of every file; otherwise it is guessed from the extension
(application/octet-stream when unknown). One message holds at most 512 MiB.
list prints every attachment, on messages of any kind, with its message ID and
INDEX (0 for the first); status is ok, invalid, or key-unavailable when the group
holds no key for it (messages stored before keys were kept). cached tells whether
the media cache holds it, and size its bytes when cached.
download writes attachment INDEX (default 0) of MESSAGE, readable only by you, to
--output PATH, into PATH if it is a directory, or to the attachment's file name in
the current directory, which it never overwrites. source is cache when the media
cache held it, else network.
set-endpoints replaces the group's Blossom servers or enables media (admins only);
new groups use group create --blossom.

The daemon keeps downloaded and sent media in the media/ folder of the profile
directory, unencrypted unless it was started with a media key (see marmots daemon
--help). Cached media is deleted with its message (expiry, deletion, leaving the
group); nothing is downloaded automatically.
cache usage prints entries and bytes, in total and by kind, for GROUP or every group.
cache rm drops one cached attachment; it can be downloaded again.
cache clear drops the cached media of GROUP, or of every group.
cache evict drops cached attachments not read for --older-than (such as 12h or
30d), then the least recently read until the remaining attachments hold at most
--max-bytes (such as 500M; K, M and G are powers of 1024). Group images are never
evicted and do not count toward --max-bytes.
cache sweep deletes cached media that no stored message or group image needs.
The daemon also sweeps when it starts.`,
  );
}
