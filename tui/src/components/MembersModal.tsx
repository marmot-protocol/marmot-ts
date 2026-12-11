import { useState } from "react";

import { useKeyboard } from "@opentui/react";

import type { MarmotGroup } from "@internet-privacy/marmot-ts/client";

import { useListSelection } from "../hooks/use-list-selection.js";
import { useDisplayName } from "../hooks/use-profile.js";
import { groupIsAdmin, groupName, npubShort } from "../marmot/format.js";
import { ModalOverlay, nameColor, theme } from "./primitives.js";

function MemberRow(props: {
  pubkey: string;
  isAdmin: boolean;
  isSelf: boolean;
  active: boolean;
  onSelect: () => void;
}) {
  const name = useDisplayName(props.pubkey, npubShort(props.pubkey));
  return (
    <box
      flexDirection="row"
      paddingX={1}
      backgroundColor={props.active ? theme.selectionBg : undefined}
      onMouseDown={props.onSelect}
    >
      <text flexGrow={1}>
        <b fg={nameColor(props.pubkey)}>{name}</b>
        <span fg={theme.dim}>{props.isSelf ? "  (you)" : ""}</span>
      </text>
      <text fg={theme.highlight}>{props.isAdmin ? "admin" : ""}</text>
    </box>
  );
}

/**
 * Who's in the chat. Admins can also invite, make others admins, and remove
 * people (removal asks for a second press to confirm). The list follows the
 * group's live state, so it updates as soon as a change is committed.
 */
export function MembersModal(props: {
  group: MarmotGroup;
  mePubkey: string;
  onInvite: () => void;
  onPromote: (pubkey: string) => void;
  onDemote: (pubkey: string) => void;
  onRemove: (pubkey: string) => void;
  onClose: () => void;
}) {
  const members = props.group.info.members.pubkeys;
  const admins = props.group.groupData?.adminPubkeys ?? [];
  const iAmAdmin = groupIsAdmin(props.group, props.mePubkey);
  const { index, move, set } = useListSelection(members.length);
  const selected = members[index];
  const selectedIsAdmin = selected ? admins.includes(selected) : false;
  const selectedIsSelf = selected === props.mePubkey;
  const selectedName = useDisplayName(
    selected ?? "",
    selected ? npubShort(selected) : "",
  );
  // Changing someone's role or removing them takes a second press of the same
  // key, so a stray keystroke can't commit a change to the whole group.
  const [pending, setPending] = useState<{
    action: "admin" | "remove";
    pubkey: string;
  } | null>(null);
  const confirming =
    pending && pending.pubkey === selected ? pending.action : null;

  const remove = () => {
    if (!selected) return;
    if (confirming !== "remove")
      return setPending({ action: "remove", pubkey: selected });
    setPending(null);
    props.onRemove(selected);
  };
  const toggleAdmin = () => {
    if (!selected) return;
    if (confirming !== "admin")
      return setPending({ action: "admin", pubkey: selected });
    setPending(null);
    if (selectedIsAdmin) props.onDemote(selected);
    else props.onPromote(selected);
  };
  const canManage = iAmAdmin && selected !== undefined && !selectedIsSelf;

  useKeyboard((key) => {
    if (key.name === "escape") {
      if (pending) return setPending(null);
      return props.onClose();
    }
    if (key.name === "down" || key.name === "j") {
      setPending(null);
      return move(1);
    }
    if (key.name === "up" || key.name === "k") {
      setPending(null);
      return move(-1);
    }
    if (key.name === "i") return props.onInvite();
    if (!canManage) return;
    if (key.name === "a") return toggleAdmin();
    if (key.name === "x") return remove();
  });

  const footer =
    confirming === "remove"
      ? `x again to remove ${selectedName} · esc cancel`
      : confirming === "admin"
        ? `a again to ${selectedIsAdmin ? "remove admin rights" : "make them an admin"} · esc cancel`
        : "↑↓ choose a member · esc close";

  return (
    <ModalOverlay title="Members" width={60} height="70%" footer={footer}>
      <text flexShrink={0}>
        <b fg={theme.text}>{groupName(props.group)}</b>
        <span fg={theme.muted}>
          {`  ·  ${members.length} ${members.length === 1 ? "member" : "members"}`}
        </span>
      </text>
      <scrollbox flexGrow={1} marginTop={1}>
        {members.map((pubkey, i) => (
          <MemberRow
            key={pubkey}
            pubkey={pubkey}
            isAdmin={admins.includes(pubkey)}
            isSelf={pubkey === props.mePubkey}
            active={i === index}
            onSelect={() => {
              setPending(null);
              set(i);
            }}
          />
        ))}
      </scrollbox>

      <box
        flexDirection="column"
        flexShrink={0}
        marginTop={1}
        border={["top"]}
        borderColor={theme.border}
      >
        <text fg={theme.dim}>
          {selected ? `Selected: ${selectedName}` : "Actions"}
        </text>
        {canManage ? (
          <>
            <Action
              keys="a"
              label={
                confirming === "admin"
                  ? selectedIsAdmin
                    ? `Press a again to remove ${selectedName}'s admin rights`
                    : `Press a again to make ${selectedName} an admin`
                  : selectedIsAdmin
                    ? "Remove admin rights"
                    : "Make admin"
              }
              danger={confirming === "admin"}
              onPress={toggleAdmin}
            />
            <Action
              keys="x"
              label={
                confirming === "remove"
                  ? `Press x again to remove ${selectedName}`
                  : "Remove from chat"
              }
              danger={confirming === "remove"}
              onPress={remove}
            />
          </>
        ) : (
          <text fg={theme.dim} paddingLeft={1}>
            {selectedIsSelf
              ? "This is you."
              : "Only admins can change roles or remove people."}
          </text>
        )}
        <Action keys="i" label="Invite someone" onPress={props.onInvite} />
      </box>
    </ModalOverlay>
  );
}

/** A labelled, clickable shortcut: `[a] Make admin`. */
function Action(props: {
  keys: string;
  label: string;
  danger?: boolean;
  onPress: () => void;
}) {
  return (
    <box flexDirection="row" paddingLeft={1} onMouseDown={props.onPress}>
      <text>
        <span fg={theme.bg} bg={props.danger ? theme.error : theme.accent}>
          {` ${props.keys} `}
        </span>
        <span fg={props.danger ? theme.error : theme.text}>
          {` ${props.label}`}
        </span>
      </text>
    </box>
  );
}
