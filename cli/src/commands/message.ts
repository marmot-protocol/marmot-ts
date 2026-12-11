import { groupId, messageId, messageLimit, UsageError } from "../arguments.js";
import { family, type CommandContext } from "../context.js";

/** `marmots message …`: chat messages. */
export function messageCommand(context: CommandContext) {
  const message = family("message", "Send and list chat messages.");
  for (const action of ["reply", "react"] as const) {
    message
      .command(action)
      .description(
        action === "reply"
          ? "Reply to a retained chat"
          : "React to a retained chat",
      )
      .argument("<group>", "Hex MLS group ID", groupId)
      .argument("<message>", "Target chat rumor ID", messageId)
      .argument("[text]", "Reply text or reaction")
      .option("--stdin", "Read content from standard input")
      .action(async (groupId, messageId, text, { stdin }, command) => {
        if (Boolean(stdin) === (text !== undefined))
          throw new UsageError("Pass text or --stdin");
        const content = stdin ? await context.readStdin() : text!;
        await context.request(command, {
          command: `message.${action}`,
          params: { groupId, messageId, content },
        });
      });
  }
  message
    .command("reactions")
    .description("List retained reactions to one chat")
    .argument("<group>", "Hex MLS group ID", groupId)
    .argument("<message>", "Target chat rumor ID", messageId)
    .action((groupId, messageId, _options, command) =>
      context.request(command, {
        command: "message.reactions",
        params: { groupId, messageId },
      }),
    );
  message
    .command("send")
    .description("Send a chat message")
    .argument("<group>", "Hex MLS group ID", groupId)
    .argument("[text]", "Message text, as one argument")
    .option("--stdin", "Read the message text from standard input")
    .action(async (id, text, { stdin }, command) => {
      if (stdin && text !== undefined)
        throw new UsageError(
          "Pass the message text or --stdin, not both. See marmots message send --help",
        );
      if (!stdin && text === undefined)
        throw new UsageError(
          "Missing TEXT. Pass the message text as one argument, or --stdin. See marmots message send --help",
        );
      const content = stdin ? await context.readStdin() : text!;
      if (!content.trim()) throw new UsageError("Message must not be empty");
      await context.request(command, {
        command: "message.send",
        params: { groupId: id, content },
      });
    });
  message
    .command("list")
    .description("Print the latest messages")
    .argument("<group>", "Hex MLS group ID", groupId)
    .option("--limit <n>", "How many messages (1-1000)", messageLimit, 50)
    .action((id, { limit }, command) =>
      context.request(command, {
        command: "message.list",
        params: { groupId: id, limit },
      }),
    );
  return message.addHelpText(
    "after",
    `
Put text starting with '-' after '--': marmots message send GROUP -- -text
--stdin sends standard input exactly as read, including any trailing newline.
Use printf '%s' TEXT | marmots message send GROUP --stdin to omit it.`,
  );
}
