import { useKeyboard } from "@opentui/react";

import { useListSelection } from "../hooks/use-list-selection.js";
import type { Command, CommandSection } from "../hooks/use-commands.js";
import { ModalOverlay, theme } from "./primitives.js";

const SECTION_TITLES: Record<CommandSection, string> = {
  chat: "This chat",
  account: "You",
  advanced: "Advanced",
};
const SECTION_ORDER: CommandSection[] = ["chat", "account", "advanced"];

/**
 * The Ctrl+K menu: every available command, grouped, with its slash name
 * shown so people learn the shortcut. ↑/↓ choose, Enter runs, Esc closes.
 */
export function MenuModal(props: {
  commands: Command[];
  onRun: (command: Command) => void;
  onClose: () => void;
}) {
  const items = SECTION_ORDER.flatMap((section) =>
    props.commands.filter((c) => c.available && c.section === section),
  );
  const { index, move } = useListSelection(items.length);

  useKeyboard((key) => {
    if (key.name === "escape" || (key.ctrl && key.name === "k"))
      return props.onClose();
    if (
      key.name === "down" ||
      key.name === "j" ||
      (key.name === "tab" && !key.shift)
    )
      return move(1);
    if (
      key.name === "up" ||
      key.name === "k" ||
      (key.name === "tab" && key.shift)
    )
      return move(-1);
    if (key.name === "return" || key.name === "enter") {
      const command = items[index];
      if (command) props.onRun(command);
    }
  });

  const selected = items[index];

  return (
    <ModalOverlay
      title="Menu"
      width={58}
      footer="↑↓ choose · enter select · esc close"
    >
      {SECTION_ORDER.map((section) => {
        const sectionItems = items.filter((c) => c.section === section);
        if (sectionItems.length === 0) return null;
        return (
          <box key={section} flexDirection="column" marginBottom={1}>
            <text fg={theme.dim}>{SECTION_TITLES[section]}</text>
            {sectionItems.map((command) => {
              const active = command === selected;
              return (
                <box
                  key={command.name}
                  flexDirection="row"
                  backgroundColor={active ? theme.selectionBg : undefined}
                  paddingX={1}
                  onMouseDown={() => props.onRun(command)}
                >
                  <text flexGrow={1} fg={active ? theme.text : theme.muted}>
                    {active ? <b>{command.label}</b> : command.label}
                  </text>
                  <text fg={theme.dim}>{`/${command.name}`}</text>
                </box>
              );
            })}
          </box>
        );
      })}
      <text fg={theme.muted}>{selected?.description ?? ""}</text>
    </ModalOverlay>
  );
}
