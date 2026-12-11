import { useKeyboard } from "@opentui/react";

import type { Command } from "../hooks/use-commands.js";
import { ModalOverlay, theme } from "./primitives.js";

const SHORTCUTS: [string, string][] = [
  ["tab", "switch between the chat list and the message box"],
  ["@name + tab", "mention someone, even outside this chat"],
  ["↑ / ↓", "move through chats (or messages)"],
  ["enter", "open a chat · send a message"],
  ["↑ in empty box", "select a message to reply, react to, copy or save"],
  ["c", "copy the selected message as it was written"],
  ["ctrl+o", "send files, with a caption"],
  ["tab after /attach", "complete a file path"],
  ["page up / down", "scroll the conversation"],
  ["ctrl+n", "new chat"],
  ["ctrl+k", "menu"],
  ["esc", "cancel / go back"],
  ["ctrl+c", "quit"],
];

/** Every shortcut and slash command on one screen. */
export function HelpOverlay(props: {
  commands: Command[];
  onClose: () => void;
}) {
  useKeyboard(() => props.onClose());

  return (
    <ModalOverlay
      title="Keyboard shortcuts"
      width={76}
      footer="press any key to close"
    >
      {SHORTCUTS.map(([keys, label]) => (
        <text key={keys}>
          <span fg={theme.accent}>{keys.padEnd(18)}</span>
          <span fg={theme.text}>{label}</span>
        </text>
      ))}
      <text fg={theme.dim} marginTop={1}>
        Commands — type them in the message box
      </text>
      {props.commands
        .filter((command) => command.section !== "advanced")
        .map((command) => (
          <text key={command.name}>
            <span fg={theme.accent}>{`/${command.name}`.padEnd(18)}</span>
            <span fg={theme.text}>{command.description}</span>
          </text>
        ))}
    </ModalOverlay>
  );
}
