import { useMemo, useState } from "react";

import { useKeyboard } from "@opentui/react";
import { qrcode } from "@libs/qrcode";

import { copyToClipboard } from "../helpers/clipboard.js";

const DARK = "#000000";
const LIGHT = "#ffffff";

/** One run of same-colored cells within a rendered QR line. */
type Run = { key: number; glyph: string; fg: string; bg: string };

/**
 * Render a QR matrix as terminal lines using the upper-half-block glyph (▀):
 * each character cell stacks two vertical modules — the glyph foreground paints
 * the top module, the cell background paints the bottom one — so the printed
 * code stays roughly square instead of twice as tall. Consecutive cells with
 * the same colors are merged into a single span to keep the element count down.
 */
function toLines(matrix: boolean[][]): Run[][] {
  const width = matrix[0]?.length ?? 0;
  const lines: Run[][] = [];
  for (let y = 0; y < matrix.length; y += 2) {
    const top = matrix[y];
    const bottom = matrix[y + 1]; // may be undefined on an odd final row
    const runs: Run[] = [];
    for (let x = 0; x < width; x++) {
      const fg = top[x] ? DARK : LIGHT;
      const bg = bottom?.[x] ? DARK : LIGHT;
      const last = runs[runs.length - 1];
      if (last && last.fg === fg && last.bg === bg) last.glyph += "▀";
      else runs.push({ key: x, glyph: "▀", fg, bg });
    }
    lines.push(runs);
  }
  return lines;
}

/**
 * A modal that renders the current user's npub as a scannable QR code so others
 * can scan it to invite this account, with the full npub printed below for
 * copy-paste. Any key (or a click) dismisses it.
 */
export function QrModal(props: {
  npub: string;
  onEditProfile: () => void;
  onClose: () => void;
}) {
  const lines = useMemo(() => toLines(qrcode(props.npub)), [props.npub]);
  const [copied, setCopied] = useState<"ok" | "fail" | null>(null);

  useKeyboard((key) => {
    if (key.name === "c" && !key.ctrl) {
      copyToClipboard(props.npub).then((ok) => setCopied(ok ? "ok" : "fail"));
      return;
    }
    if (key.name === "p" && !key.ctrl) return props.onEditProfile();
    props.onClose();
  });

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
      onMouseDown={() => props.onClose()}
    >
      <box
        border
        borderStyle="rounded"
        borderColor="#7aa2f7"
        backgroundColor="#171a24"
        padding={1}
        flexDirection="column"
        alignItems="center"
        title=" Your contact "
      >
        <box flexDirection="column" backgroundColor={LIGHT} paddingX={1}>
          {lines.map((runs, i) => (
            <text key={i}>
              {runs.map((run) => (
                <span key={run.key} fg={run.fg} bg={run.bg}>
                  {run.glyph}
                </span>
              ))}
            </text>
          ))}
        </box>

        <text fg="#c8d0e8" marginTop={1}>
          Share this so people can invite you to chats.
        </text>
        <text fg="#7aa2f7" selectable marginTop={1}>
          {props.npub}
        </text>
        {copied === "ok" ? (
          <text fg="#9ece6a">Copied to clipboard</text>
        ) : copied === "fail" ? (
          <text fg="#f7768e">Couldn't copy — no clipboard tool found</text>
        ) : null}
        <text fg="#4c5168" marginTop={1}>
          c copy · p edit profile · any other key closes
        </text>
      </box>
    </box>
  );
}
