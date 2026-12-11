import type { ReactNode } from "react";

/** The app's colour palette: a calm dark theme with one blue accent. */
export const theme = {
  bg: "#0f1117",
  sidebarBg: "#13151d",
  panelBg: "#171a24",
  selectionBg: "#262c42",
  border: "#2a2f3d",
  accent: "#7aa2f7",
  highlight: "#e0af68",
  text: "#c8d0e8",
  muted: "#7a809c",
  dim: "#4c5168",
  success: "#9ece6a",
  warn: "#e0af68",
  error: "#f7768e",
  // Legacy aliases kept for the advanced (debug) modals.
  label: "#7a809c",
  labelActive: "#9aa0bc",
  value: "#c8d0e8",
  borderDim: "#3a3f4d",
} as const;

/** Distinct, readable name colours; a member keeps the same one everywhere. */
const NAME_COLORS = [
  "#7dcfff",
  "#bb9af7",
  "#9ece6a",
  "#ff9e64",
  "#f7768e",
  "#2ac3de",
  "#e0af68",
  "#73daca",
];

/** A stable colour for a pubkey, so each person is easy to pick out. */
export function nameColor(pubkey: string): string {
  let hash = 0;
  for (let i = 0; i < pubkey.length; i++) {
    hash = (hash * 31 + pubkey.charCodeAt(i)) >>> 0;
  }
  return NAME_COLORS[hash % NAME_COLORS.length];
}

/** Cut `text` to one line of at most `max` characters, adding an ellipsis. */
export function truncate(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (max <= 1) return oneLine.slice(0, Math.max(0, max));
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

/** A `label: value` line, used by the detail modals. */
export function Row(props: {
  label: string;
  value: string | number | boolean;
}) {
  return (
    <text>
      <span fg={theme.muted}>{props.label}: </span>
      <span fg={theme.text}>{String(props.value)}</span>
    </text>
  );
}

/** A key + description pair, used in footers and the help screen. */
export function KeyHint(props: { keys: string; label: string }) {
  return (
    <>
      <span fg={theme.accent}>{props.keys}</span>
      <span fg={theme.muted}> {props.label}</span>
    </>
  );
}

/**
 * The centered overlay shared by every dialog: a full-screen click-through
 * layer with a bordered, titled card in the middle. An optional `footer`
 * renders the dim hint line at the bottom of the card.
 */
export function ModalOverlay(props: {
  title: string;
  width: number;
  height?: number | `${number}%`;
  footer?: ReactNode;
  children: ReactNode;
}) {
  return (
    <box
      position="absolute"
      top={0}
      left={0}
      width="100%"
      height="100%"
      zIndex={100}
      shouldFill={false}
      justifyContent="center"
      alignItems="center"
    >
      <box
        border
        borderStyle="rounded"
        borderColor={theme.accent}
        backgroundColor={theme.panelBg}
        paddingX={2}
        paddingY={1}
        width={props.width}
        height={props.height}
        flexDirection="column"
        title={` ${props.title} `}
      >
        {props.children}
        {props.footer !== undefined ? (
          <text fg={theme.dim} marginTop={1}>
            {props.footer}
          </text>
        ) : null}
      </box>
    </box>
  );
}
