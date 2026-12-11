import type { MarmotGroup } from "@internet-privacy/marmot-ts/client";

import { useChat } from "../hooks/use-marmot.js";
import { useNavigation, type SidebarEntry } from "../hooks/use-navigation.js";
import { useDisplayName } from "../hooks/use-profile.js";
import type { ChatMessage, InviteEntry } from "../marmot/controller.js";
import { groupName, npubShort } from "../marmot/format.js";
import { useContentPreview } from "./MessageBody.js";
import { theme, truncate } from "./primitives.js";

export const SIDEBAR_WIDTH = 30;
/** Usable text width inside a sidebar row (minus padding and the marker). */
const ROW_WIDTH = SIDEBAR_WIDTH - 4;

/** "now", "5m", "3h", "2d" — compact age for the chat list. */
function shortAge(seconds: number): string {
  const delta = Math.max(0, Math.floor(Date.now() / 1000) - seconds);
  if (delta < 60) return "now";
  if (delta < 3600) return `${Math.floor(delta / 60)}m`;
  if (delta < 86400) return `${Math.floor(delta / 3600)}h`;
  return `${Math.floor(delta / 86400)}d`;
}

/**
 * The left column: your chats with a preview of the latest message, invites
 * waiting for an answer, and who you are at the bottom.
 */
export function Sidebar(props: { onShowProfile: () => void }) {
  const { activeGroupId, messages } = useChat();
  const nav = useNavigation();
  const focused = nav.focus === "sidebar";

  return (
    <box
      width={SIDEBAR_WIDTH}
      flexDirection="column"
      backgroundColor={theme.sidebarBg}
      onMouseDown={() => nav.setFocus("sidebar")}
    >
      <box
        height={1}
        paddingX={1}
        marginTop={1}
        flexDirection="row"
        flexShrink={0}
      >
        <text fg={theme.accent} flexGrow={1}>
          <b>Chats</b>
        </text>
        <text fg={theme.dim}>ctrl+n new</text>
      </box>

      <scrollbox flexGrow={1} marginTop={1}>
        {nav.groups.length === 0 ? (
          <box paddingX={1} flexDirection="column">
            <text fg={theme.dim}>No chats yet.</text>
            <text fg={theme.dim}>Press n to start one.</text>
          </box>
        ) : null}
        {nav.entries.map((entry, index) => (
          <EntryRow
            key={entry.id}
            entry={entry}
            index={index}
            highlighted={index === nav.sidebarIndex && focused}
            active={entry.kind === "group" && entry.id === activeGroupId}
            unread={entry.kind === "group" ? (nav.unread[entry.id] ?? 0) : 0}
            lastMessage={
              entry.kind === "group" ? messages[entry.id]?.at(-1) : undefined
            }
            showInvitesHeading={
              entry.kind === "invite" &&
              nav.entries[index - 1]?.kind !== "invite"
            }
          />
        ))}
      </scrollbox>

      <MeFooter onClick={props.onShowProfile} />
    </box>
  );
}

function EntryRow(props: {
  entry: SidebarEntry;
  index: number;
  highlighted: boolean;
  active: boolean;
  unread: number;
  lastMessage?: ChatMessage;
  showInvitesHeading: boolean;
}) {
  const nav = useNavigation();
  const { entry } = props;
  const bg = props.highlighted
    ? theme.selectionBg
    : props.active
      ? "#1b1f2c"
      : undefined;

  const select = () => {
    nav.moveSidebar(props.index - nav.sidebarIndex);
  };

  return (
    <box flexDirection="column">
      {props.showInvitesHeading ? (
        <text fg={theme.highlight} paddingX={1} marginTop={1}>
          <b>Invites</b>
        </text>
      ) : null}
      <box
        flexDirection="row"
        backgroundColor={bg}
        paddingRight={1}
        onMouseDown={select}
      >
        <text fg={theme.accent}>{props.active ? "▌" : " "}</text>
        {entry.kind === "group" ? (
          <GroupRow
            group={entry.group}
            active={props.active}
            unread={props.unread}
            lastMessage={props.lastMessage}
          />
        ) : (
          <InviteRow entry={entry.entry} />
        )}
      </box>
    </box>
  );
}

function GroupRow(props: {
  group: MarmotGroup;
  active: boolean;
  unread: number;
  lastMessage?: ChatMessage;
}) {
  const { lastMessage, unread } = props;
  const name = groupName(props.group);
  const right =
    unread > 0
      ? ` ${unread} `
      : lastMessage
        ? shortAge(lastMessage.createdAt)
        : "";
  return (
    <box flexDirection="column" flexGrow={1}>
      <box flexDirection="row">
        <text
          flexGrow={1}
          fg={props.active || unread > 0 ? theme.text : theme.muted}
        >
          {unread > 0 || props.active ? (
            <b>{truncate(name, ROW_WIDTH - right.length - 1)}</b>
          ) : (
            truncate(name, ROW_WIDTH - right.length - 1)
          )}
        </text>
        {unread > 0 ? (
          <text fg={theme.bg} bg={theme.accent}>
            {right}
          </text>
        ) : (
          <text fg={theme.dim}>{right}</text>
        )}
      </box>
      {lastMessage ? (
        <LastMessagePreview message={lastMessage} />
      ) : (
        <text fg={theme.dim}>No messages yet</text>
      )}
    </box>
  );
}

function LastMessagePreview(props: { message: ChatMessage }) {
  const { message } = props;
  const author = useDisplayName(message.authorPubkey, message.authorLabel);
  const who = message.mine ? "You" : author;
  // People in the message read as @name, as they do in the timeline.
  const text = useContentPreview(message.content, ROW_WIDTH);
  const body =
    text?.trim() || (message.attachments?.length ? "sent a file" : "");
  return <text fg={theme.dim}>{truncate(`${who}: ${body}`, ROW_WIDTH)}</text>;
}

function InviteRow(props: { entry: InviteEntry }) {
  const { invite } = props.entry;
  const name = useDisplayName(invite.pubkey, npubShort(invite.pubkey));
  return (
    <box flexDirection="column" flexGrow={1}>
      <text fg={theme.text}>{truncate(`✉ ${name}`, ROW_WIDTH)}</text>
      <text fg={theme.dim}>invited you · enter to view</text>
    </box>
  );
}

/** Your name and connection state, pinned to the bottom of the sidebar. */
function MeFooter(props: { onClick: () => void }) {
  const { me, relays, connectedRelayCount } = useChat();
  const name = useDisplayName(me.pubkey, npubShort(me.pubkey));
  const online = connectedRelayCount > 0;
  return (
    <box
      flexDirection="column"
      flexShrink={0}
      paddingX={1}
      paddingY={1}
      border={["top"]}
      borderColor={theme.border}
      onMouseDown={props.onClick}
    >
      <text fg={theme.text}>
        <b>{truncate(name, ROW_WIDTH)}</b>
      </text>
      <text>
        <span fg={online ? theme.success : theme.warn}>●</span>
        <span fg={theme.dim}>
          {online
            ? ` online · ${connectedRelayCount}/${relays.length} relays`
            : " connecting…"}
        </span>
      </text>
    </box>
  );
}
