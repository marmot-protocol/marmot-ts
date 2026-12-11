import { useEffect, useMemo, type RefObject } from "react";

import type { ScrollBoxRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { isHexKey } from "applesauce-core/helpers";

import { copyMessageText } from "../helpers/copy-message.js";
import type { ChatAttachment, ChatMessage } from "../marmot/controller.js";
import { formatBytes } from "../marmot/controller.js";
import { groupMemberCount, groupName, npubShort } from "../marmot/format.js";
import { useChat, useController } from "../hooks/use-marmot.js";
import { useNavigation } from "../hooks/use-navigation.js";
import { useDisplayName } from "../hooks/use-profile.js";
import type { Command } from "../hooks/use-commands.js";
import { Composer } from "./Composer.js";
import { ImagePreview } from "./ImagePreview.js";
import { matches, type Key } from "./keys.js";
import {
  MessageBody,
  ReaderContext,
  useContentPreview,
} from "./MessageBody.js";
import { nameColor, theme, truncate } from "./primitives.js";

/** Consecutive messages from one person within this window share a header. */
const GROUPING_WINDOW_SECONDS = 5 * 60;

function dayKey(seconds: number): string {
  return new Date(seconds * 1000).toDateString();
}

function dayLabel(seconds: number): string {
  const date = new Date(seconds * 1000);
  const today = new Date();
  const yesterday = new Date(today.getTime() - 86_400_000);
  if (date.toDateString() === today.toDateString()) return "Today";
  if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
  return date.toLocaleDateString(undefined, {
    weekday: "long",
    month: "short",
    day: "numeric",
  });
}

function clockTime(seconds: number): string {
  return new Date(seconds * 1000).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export const messageElementId = (id: string) => `msg-${id}`;

/**
 * The open conversation: a header with the chat's name, the message timeline,
 * and the composer. With no chat open it shows a short welcome instead.
 */
export function ChatView(props: {
  commands: Command[];
  modalOpen: boolean;
  scrollRef: RefObject<ScrollBoxRenderable | null>;
}) {
  const nav = useNavigation();
  const group = nav.activeGroup;

  return (
    <box
      flexGrow={1}
      flexDirection="column"
      backgroundColor={theme.bg}
      onMouseDown={() => group && nav.setFocus("chat")}
    >
      <CopyKey disabled={props.modalOpen} />
      {group ? (
        <>
          <ChatHeader />
          <Timeline scrollRef={props.scrollRef} />
          <Composer commands={props.commands} modalOpen={props.modalOpen} />
        </>
      ) : (
        <Welcome />
      )}
    </box>
  );
}

function ChatHeader() {
  const nav = useNavigation();
  const group = nav.activeGroup;
  if (!group) return null;
  const members = groupMemberCount(group);
  const description = group.groupData?.description;
  return (
    <box
      flexDirection="column"
      flexShrink={0}
      paddingX={2}
      paddingTop={1}
      border={["bottom"]}
      borderColor={theme.border}
    >
      <text>
        <b fg={theme.text}>{groupName(group)}</b>
        <span fg={theme.muted}>
          {`  ·  ${members} ${members === 1 ? "member" : "members"}`}
        </span>
        <span fg={theme.dim}>
          {nav.activeGroupIsAdmin ? "  ·  you're an admin" : ""}
        </span>
      </text>
      {description ? (
        <text fg={theme.muted}>{truncate(description, 120)}</text>
      ) : null}
    </box>
  );
}

function Welcome() {
  const { me } = useChat();
  const nav = useNavigation();
  const name = useDisplayName(me.pubkey, "");
  return (
    <box
      flexGrow={1}
      flexDirection="column"
      justifyContent="center"
      alignItems="center"
    >
      <text fg={theme.accent}>
        <b>{name ? `Welcome, ${name}` : "Welcome to Marmot"}</b>
      </text>
      <text fg={theme.muted} marginTop={1}>
        End-to-end encrypted group chat over Nostr.
      </text>
      <box flexDirection="column" marginTop={2}>
        <text>
          <span fg={theme.accent}>ctrl+n </span>
          <span fg={theme.text}> start a new chat</span>
        </text>
        <text>
          <span fg={theme.accent}>ctrl+k </span>
          <span fg={theme.text}> open the menu</span>
        </text>
        <text>
          <span fg={theme.accent}>/share </span>
          <span fg={theme.text}>
            {" "}
            show your contact so friends can invite you
          </span>
        </text>
      </box>
      {nav.invites.length > 0 ? (
        <text fg={theme.highlight} marginTop={2}>
          {`You have ${nav.invites.length} ${nav.invites.length === 1 ? "invite" : "invites"} waiting in the sidebar.`}
        </text>
      ) : null}
    </box>
  );
}

function Timeline(props: { scrollRef: RefObject<ScrollBoxRenderable | null> }) {
  const { me, pagination } = useChat();
  const nav = useNavigation();
  const group = nav.activeGroup;
  const list = nav.activeMessages;
  const pager = group ? pagination[group.idStr] : undefined;
  const byId = useMemo(
    () => new Map(list.map((message) => [message.id, message])),
    [list],
  );
  const selectedId = nav.selectedMessage?.id;

  // Keep the picked message on screen as the cursor moves.
  useEffect(() => {
    if (selectedId)
      props.scrollRef.current?.scrollChildIntoView(
        messageElementId(selectedId),
      );
  }, [selectedId, props.scrollRef]);

  return (
    <scrollbox
      ref={props.scrollRef}
      flexGrow={1}
      paddingX={1}
      stickyScroll
      stickyStart="bottom"
    >
      <ReaderContext.Provider value={me.pubkey}>
        {list.length === 0 ? (
          <box paddingX={1} paddingTop={1}>
            <text fg={theme.dim}>
              No messages yet — say hello! Type below and press enter.
            </text>
          </box>
        ) : (
          <>
            <text fg={theme.dim} paddingX={1} paddingTop={1}>
              {pager?.loadingOlder
                ? "Loading older messages…"
                : pager?.exhausted
                  ? "This is the beginning of the chat."
                  : "Page up for older messages"}
            </text>
            {list.map((message, index) => (
              <MessageItem
                key={message.id}
                message={message}
                previous={list[index - 1]}
                parent={
                  message.replyToId ? byId.get(message.replyToId) : undefined
                }
                selected={message.id === selectedId}
              />
            ))}
            <box height={1} />
          </>
        )}
      </ReaderContext.Provider>
    </scrollbox>
  );
}

/**
 * While a message is picked in the timeline, `c` copies it exactly as it was
 * written, so a mention is copied as the key it stands for. A dialog's keys
 * are its own, so nothing is copied while one is open.
 */
function CopyKey(props: { disabled: boolean }) {
  const controller = useController();
  const nav = useNavigation();
  useKeyboard((key: Key) => {
    const target = nav.selectedMessage;
    const plain = !key.ctrl && !key.meta && !key.option;
    // A message that is only a file has no text to copy.
    if (props.disabled || !target?.content || !plain || !matches(key, "c"))
      return;
    void copyMessageText(target).then((ok) =>
      controller.log(
        ok ? "Copied message" : "Couldn't copy — no clipboard tool found",
        ok ? "info" : "warn",
      ),
    );
    nav.stopSelecting();
  });
  return null;
}

function MessageItem(props: {
  message: ChatMessage;
  previous?: ChatMessage;
  parent?: ChatMessage;
  selected: boolean;
}) {
  const { message, previous, parent, selected } = props;
  const newDay =
    !previous || dayKey(previous.createdAt) !== dayKey(message.createdAt);
  const showHeader =
    newDay ||
    !previous ||
    previous.authorPubkey !== message.authorPubkey ||
    message.createdAt - previous.createdAt > GROUPING_WINDOW_SECONDS ||
    message.replyToId !== undefined;

  const quotePubkey = parent?.authorPubkey ?? message.replyToPubkey;

  return (
    <box flexDirection="column">
      {newDay ? <DaySeparator seconds={message.createdAt} /> : null}
      <box
        id={messageElementId(message.id)}
        flexDirection="column"
        paddingX={1}
        marginTop={showHeader && !newDay ? 1 : 0}
        backgroundColor={selected ? theme.selectionBg : undefined}
      >
        {showHeader ? <AuthorLine message={message} /> : null}
        {message.replyToId ? (
          <QuotedLine pubkey={quotePubkey} preview={parent?.content} />
        ) : null}
        {message.content ? <MessageBody content={message.content} /> : null}
        {message.attachments?.map((attachment) => (
          <AttachmentRow key={attachment.id} attachment={attachment} />
        ))}
        {message.reactions && message.reactions.length > 0 ? (
          <ReactionRow reactions={message.reactions} />
        ) : null}
      </box>
    </box>
  );
}

function DaySeparator(props: { seconds: number }) {
  return (
    <box flexDirection="row" marginTop={1} paddingX={1}>
      <text fg={theme.dim}>{`── ${dayLabel(props.seconds)} ──`}</text>
    </box>
  );
}

function AuthorLine(props: { message: ChatMessage }) {
  const { message } = props;
  const resolved = useDisplayName(
    message.authorPubkey,
    npubShort(message.authorPubkey),
  );
  const name = message.mine ? `${resolved} (you)` : resolved;
  return (
    <text>
      <b fg={message.mine ? theme.accent : nameColor(message.authorPubkey)}>
        {name}
      </b>
      <span fg={theme.dim}>{`  ${clockTime(message.createdAt)}`}</span>
    </text>
  );
}

/** The dim "↳ Alice: original text" line above a reply. */
function QuotedLine(props: { pubkey?: string; preview?: string }) {
  // Whoever sent the reply wrote its `q` tag, so the pubkey in it is trusted
  // only as far as it is a key.
  const pubkey = props.pubkey && isHexKey(props.pubkey) ? props.pubkey : "";
  const name = useDisplayName(pubkey, pubkey ? npubShort(pubkey) : "someone");
  // People in the quoted message read as @name, as they do in the timeline.
  const preview = useContentPreview(props.preview, 60);
  const body =
    preview !== undefined ? `${name}: ${preview}` : `replying to ${name}`;
  return <text fg={theme.muted}>{`↳ ${body}`}</text>;
}

function AttachmentRow(props: { attachment: ChatAttachment }) {
  const { attachment } = props;
  const isImage = attachment.mediaType.startsWith("image/");
  let note: string;
  let color: string = theme.muted;
  switch (attachment.status) {
    case "pending":
      note = "";
      break;
    case "fetching":
      note = "downloading…";
      break;
    case "remote":
      note = "not downloaded · select the message and press s to save";
      break;
    case "error":
      note = "couldn't download";
      color = theme.error;
      break;
    case "ready":
      note = attachment.size !== undefined ? formatBytes(attachment.size) : "";
      break;
  }
  return (
    <box flexDirection="column">
      <text>
        <span
          fg={theme.text}
        >{`${isImage ? "🖼" : "📎"} ${attachment.filename}`}</span>
        <span fg={color}>{note ? `  ${note}` : ""}</span>
      </text>
      <ImagePreview attachment={attachment} />
    </box>
  );
}

function ReactionRow(props: {
  reactions: NonNullable<ChatMessage["reactions"]>;
}) {
  return (
    <box flexDirection="row" gap={1}>
      {props.reactions.map((reaction) => (
        <text
          key={reaction.emoji}
          fg={reaction.mine ? theme.text : theme.muted}
          bg={reaction.mine ? theme.selectionBg : "#1b1f2c"}
        >
          {` ${reaction.emoji} ${reaction.count} `}
        </text>
      ))}
    </box>
  );
}
