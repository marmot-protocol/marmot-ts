import { useKeyboard } from "@opentui/react";

import { ModalOverlay, theme } from "./primitives.js";

/**
 * A dialog that asks for a single line of text (a chat name, who to invite, a
 * file path). Enter submits, Esc cancels.
 */
export function TextPrompt(props: {
  title: string;
  label?: string;
  placeholder?: string;
  onSubmit: (value: string) => void;
  onCancel: () => void;
}) {
  useKeyboard((key) => {
    if (key.name === "escape") props.onCancel();
  });

  return (
    <ModalOverlay
      title={props.title}
      width={60}
      footer="enter confirm · esc cancel"
    >
      {props.label ? <text fg={theme.text}>{props.label}</text> : null}
      <box
        border
        borderStyle="rounded"
        borderColor={theme.accent}
        paddingX={1}
        height={3}
        marginTop={props.label ? 1 : 0}
      >
        <input
          focused
          placeholder={props.placeholder}
          onSubmit={((value: string) => props.onSubmit(value)) as any}
        />
      </box>
    </ModalOverlay>
  );
}
