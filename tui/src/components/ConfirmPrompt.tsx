import { useKeyboard } from "@opentui/react";

import { ModalOverlay, theme } from "./primitives.js";

/** A yes/no question. Enter or y confirms; Esc or n cancels. */
export function ConfirmPrompt(props: {
  title: string;
  message: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  useKeyboard((key) => {
    if (key.name === "escape" || key.name === "n") props.onCancel();
    else if (key.name === "return" || key.name === "enter" || key.name === "y")
      props.onConfirm();
  });

  return (
    <ModalOverlay title={props.title} width={56}>
      <text fg={theme.text}>{props.message}</text>
      <box flexDirection="row" marginTop={1} gap={2}>
        <text
          fg={theme.bg}
          bg={props.danger ? theme.error : theme.accent}
          onMouseDown={props.onConfirm}
        >
          {` ${props.confirmLabel} (enter) `}
        </text>
        <text fg={theme.muted} onMouseDown={props.onCancel}>
          {" Cancel (esc) "}
        </text>
      </box>
    </ModalOverlay>
  );
}
