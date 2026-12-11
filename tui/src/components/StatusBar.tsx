import { useEffect, useState } from "react";

import { useChat } from "../hooks/use-marmot.js";
import { useNavigation } from "../hooks/use-navigation.js";
import { KeyHint, theme } from "./primitives.js";

/** How long a status message stays in the bar before the hints return. */
const NOTICE_MS = 6000;
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/**
 * The bottom line. It shows the latest notice from the app (sent, joined,
 * errors) for a few seconds, otherwise the handful of keys that matter right
 * now.
 */
export function StatusBar() {
  const { status, busy } = useChat();
  const latest = status.at(-1);
  const [now, setNow] = useState(Date.now());
  const [frame, setFrame] = useState(0);

  // Re-render when the latest notice expires.
  useEffect(() => {
    if (!latest) return;
    const remaining = latest.at + NOTICE_MS - Date.now();
    if (remaining <= 0) return;
    const timer = setTimeout(() => setNow(Date.now()), remaining + 10);
    return () => clearTimeout(timer);
  }, [latest]);

  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(
      () => setFrame((f) => (f + 1) % SPINNER.length),
      80,
    );
    return () => clearInterval(timer);
  }, [busy]);

  const notice =
    latest && now - latest.at < NOTICE_MS && Date.now() - latest.at < NOTICE_MS
      ? latest
      : undefined;
  const noticeColor =
    notice?.level === "error"
      ? theme.error
      : notice?.level === "warn"
        ? theme.warn
        : theme.success;

  return (
    <box
      height={1}
      flexShrink={0}
      paddingX={1}
      flexDirection="row"
      backgroundColor={theme.sidebarBg}
    >
      {busy ? <text fg={theme.accent}>{`${SPINNER[frame]} `}</text> : null}
      {notice ? (
        <text fg={noticeColor} flexGrow={1}>
          {notice.text}
        </text>
      ) : (
        <Hints />
      )}
    </box>
  );
}

function Hints() {
  const nav = useNavigation();
  let hints: [string, string][];
  if (nav.focus === "sidebar") {
    hints = [
      ["↑↓", "choose"],
      ["enter", "open"],
      ["n", "new chat"],
      ["ctrl+k", "menu"],
      ["?", "help"],
      ["q", "quit"],
    ];
  } else if (nav.selecting) {
    hints = [
      ["↑↓", "choose message"],
      ["enter", "reply"],
      ["1-6", "react"],
      ["c", "copy"],
      ["esc", "back"],
    ];
  } else {
    hints = [
      ["enter", "send"],
      ["↑", "select a message"],
      ["/", "commands"],
      ["ctrl+o", "send file"],
      ["tab", "chats"],
      ["ctrl+k", "menu"],
    ];
  }
  return (
    <text flexGrow={1}>
      {hints.map(([keys, label], index) => (
        <span key={keys}>
          {index > 0 ? <span fg={theme.dim}>{"   "}</span> : null}
          <KeyHint keys={keys} label={label} />
        </span>
      ))}
    </text>
  );
}
