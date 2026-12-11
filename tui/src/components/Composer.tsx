import { useMemo } from "react";

import { formatBytes, type ChatMessage } from "../marmot/controller.js";
import { trailingMention } from "../helpers/profile-search.js";
import { npubShort } from "../marmot/format.js";
import {
  parseSlash,
  suggestCommands,
  type Command,
} from "../hooks/use-commands.js";
import { useChat, useController } from "../hooks/use-marmot.js";
import { useNavigation } from "../hooks/use-navigation.js";
import { useDisplayName } from "../hooks/use-profile.js";
import { useContentPreview } from "./MessageBody.js";
import { REACTION_EMOJIS } from "./reactions.js";
import { theme } from "./primitives.js";

/**
 * The message box at the bottom of the conversation. Enter sends; text
 * starting with `/` runs a command (with suggestions shown as you type).
 * Above it sit the reply banner and, while picking a message, the actions you
 * can take on it.
 */
export function Composer(props: { commands: Command[]; modalOpen: boolean }) {
  const controller = useController();
  const nav = useNavigation();
  const focused = nav.focus === "chat" && !nav.selecting && !props.modalOpen;
  // The input is uncontrolled (so the cursor stays put while typing); it only
  // takes the draft as its starting value when it is remounted.
  const initial = useMemo(() => nav.draft, [nav.composerKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const suggestions = suggestCommands(props.commands, nav.draft);
  // Tab after an @name opens the picker for people to mention.
  const mentioning =
    focused &&
    nav.activeGroup?.status !== "disbanded" &&
    trailingMention(nav.draft) !== undefined;

  const submit = (value: string) => {
    const text = value.trim();
    nav.resetComposer();
    if (!text) return;

    // "//text" sends a message that starts with a slash.
    const slash = text.startsWith("//") ? null : parseSlash(text);
    if (slash) {
      const command = props.commands.find(
        (c) => c.name === slash.name || c.aliases?.includes(slash.name),
      );
      if (!command) {
        controller.log(
          `Unknown command /${slash.name} — type / to see them all`,
          "warn",
        );
      } else if (!command.available) {
        controller.log(`/${command.name} isn't available here`, "warn");
      } else {
        command.run(slash.arg);
      }
      return;
    }

    const replyTo = nav.replyTarget;
    nav.setReplyTarget(undefined);
    void controller
      .sendText(text.startsWith("//") ? text.slice(1) : text, replyTo)
      .catch((err) => controller.logError(err));
  };

  return (
    <box flexDirection="column" flexShrink={0} paddingX={1} paddingBottom={1}>
      {nav.selecting ? <MessageActions /> : null}
      {suggestions.length > 0 ? <Suggestions commands={suggestions} /> : null}
      {mentioning ? (
        <text paddingX={1}>
          <span fg={theme.accent}>tab</span>
          <span fg={theme.muted}> mention someone</span>
        </text>
      ) : null}
      <Uploads />
      {nav.replyTarget ? <ReplyBanner target={nav.replyTarget} /> : null}
      <box
        height={3}
        border
        borderStyle="rounded"
        borderColor={focused ? theme.accent : theme.border}
        paddingX={1}
        onMouseDown={() => nav.setFocus("chat")}
      >
        <input
          key={nav.composerKey}
          value={initial}
          focused={focused}
          placeholder={
            focused
              ? "Message… (/ for commands)"
              : "Press tab or click here to type"
          }
          onInput={(value: string) => nav.setDraft(value)}
          // OpenTUI's <input> type intersects the renderable onSubmit(event)
          // with the React onSubmit(value: string); at runtime we get a string.
          onSubmit={submit as any}
        />
      </box>
    </box>
  );
}

function Suggestions(props: { commands: Command[] }) {
  return (
    <box
      flexDirection="column"
      paddingX={1}
      border={["left"]}
      borderColor={theme.border}
    >
      {props.commands.slice(0, 6).map((command, index) => (
        <text key={command.name}>
          <span fg={index === 0 ? theme.accent : theme.text}>
            {`/${command.name}`}
          </span>
          <span fg={theme.dim}>{command.arg ? ` <${command.arg}>` : ""}</span>
          <span fg={theme.muted}>{`  ${command.description}`}</span>
        </text>
      ))}
      <text fg={theme.dim}>tab to complete</text>
    </box>
  );
}

/** Files of this chat still uploading; they appear as a message once sent. */
function Uploads() {
  const { uploads } = useChat();
  const group = useNavigation().activeGroup;
  const list = group ? uploads[group.idStr] : undefined;
  if (!list?.length) return null;
  return (
    <box flexDirection="column" paddingX={1}>
      {list.map((upload, index) => (
        <text key={index}>
          <span fg={theme.accent}>⇡ Uploading </span>
          <span fg={theme.text}>{upload.filenames.join(", ")}</span>
          <span fg={theme.muted}>{` (${formatBytes(upload.bytes)})…`}</span>
        </text>
      ))}
    </box>
  );
}

function ReplyBanner(props: { target: ChatMessage }) {
  const { target } = props;
  const name = useDisplayName(
    target.authorPubkey,
    npubShort(target.authorPubkey),
  );
  // People in the message read as @name, as they do in the timeline.
  const preview = useContentPreview(target.content, 50);
  return (
    <text paddingX={1}>
      <span fg={theme.accent}>↳ Replying to </span>
      <b fg={theme.text}>{target.mine ? "yourself" : name}</b>
      <span fg={theme.muted}>{`: ${preview}`}</span>
      <span fg={theme.dim}>{"  esc to cancel"}</span>
    </text>
  );
}

/** What you can do with the message picked in the timeline. */
function MessageActions() {
  const nav = useNavigation();
  const hasFiles = (nav.selectedMessage?.attachments?.length ?? 0) > 0;
  return (
    <text paddingX={1}>
      <span fg={theme.accent}>enter</span>
      <span fg={theme.muted}> reply · react </span>
      {REACTION_EMOJIS.map((emoji, index) => (
        <span key={emoji}>
          <span fg={theme.accent}>{index + 1}</span>
          <span fg={theme.text}>{`${emoji} `}</span>
        </span>
      ))}
      <span fg={theme.muted}>· </span>
      <span fg={theme.accent}>c</span>
      <span fg={theme.muted}> copy </span>
      {hasFiles ? (
        <>
          <span fg={theme.muted}>· </span>
          <span fg={theme.accent}>s</span>
          <span fg={theme.muted}> save file </span>
        </>
      ) : null}
      <span fg={theme.muted}>· </span>
      <span fg={theme.accent}>esc</span>
      <span fg={theme.muted}> back</span>
    </text>
  );
}
