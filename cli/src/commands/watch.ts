import { Command, Option } from "@commander-js/extra-typings";
import { groupId, parseDuration, watchPosition } from "../arguments.js";
import type { CommandContext } from "../context.js";
import type { WatchOptions } from "../watch.js";

/** `marmots watch GROUP`: stream new messages as JSON lines. */
export function watchCommand(context: CommandContext) {
  return new Command("watch")
    .description("Stream a group's messages and changes as JSON lines")
    .argument("<group>", "Hex MLS group ID", groupId)
    .option("--cursor <name>", "Resume a named watch after its last delivery")
    .addOption(
      new Option(
        "--after <position>",
        "Replay retained messages after POSITION (0 replays all)",
      )
        .argParser(watchPosition)
        .conflicts("cursor"),
    )
    .option("--include-own", "Include your own messages")
    .option("--once", "Exit after the first message")
    .option(
      "--timeout <duration>",
      "Give up after 500ms, 30s, 1m…",
      parseDuration,
    )
    .action((id, options, command) => {
      const { cursor, after, includeOwn, once, timeout } = options;
      const watch: WatchOptions = {};
      if (cursor !== undefined) watch.cursor = cursor;
      if (after !== undefined) watch.after = after;
      if (includeOwn) watch.includeOwn = true;
      if (once) watch.once = true;
      if (timeout !== undefined) watch.timeoutMs = timeout;
      return context.request(command, {
        command: "watch",
        params: { groupId: id, options: watch },
      });
    })
    .addHelpText(
      "after",
      `
Watch emits one JSON record per line: ready, then message and group records.
Messages come in the order they were stored locally, not by createdAtMs.
Your own messages are skipped unless you pass --include-own.
A watch starts at the current local position, so it skips earlier messages.
--after POSITION first replays retained messages after that position; 0 replays all.
A named watch (--cursor) resumes after its last delivered position on subsequent runs.
A group record prints the group like group info after each new epoch (membership,
admin, metadata or relay change) or status change; it is never replayed.
--once exits after the first message. A timeout exits with code 2.
Watch fails with "Group is disbanded" when the group is or becomes disbanded.`,
    );
}
