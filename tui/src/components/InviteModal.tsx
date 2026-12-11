import type { NostrEvent } from "applesauce-core/helpers/event";
import { useState } from "react";

import { useKeyboard } from "@opentui/react";

import type {
  InviteCandidate,
  InviteCandidates,
} from "../marmot/controller.js";
import { useDisplayName } from "../hooks/use-profile.js";
import { npubShort, relativeTime } from "../marmot/format.js";
import { ModalOverlay, nameColor, theme } from "./primitives.js";

/** Names a device by its app and the start of its slot id, e.g. "marmot-tui ab12cd34". */
function deviceLabel(candidate: InviteCandidate, index: number): string {
  const slot = candidate.deviceId?.slice(0, 8);
  const name = candidate.client?.slice(0, 24) ?? "Device";
  return slot ? `${name} ${slot}` : `${name} ${index + 1}`;
}

/**
 * Confirms an invite. A person may use Marmot on several devices; each device
 * that can join is listed once (its current KeyPackage) and ticked by default,
 * so Enter just invites them.
 * Space toggles a device. Devices that can't join explain why.
 */
export function InviteModal(props: {
  data: InviteCandidates;
  onConfirm: (events: NostrEvent[]) => void;
  onCancel: () => void;
}) {
  const { data } = props;
  const name = useDisplayName(data.pubkey, npubShort(data.pubkey));
  const invitable = data.candidates.filter((c) => c.invitable);
  const blocked = data.candidates.filter((c) => !c.invitable);
  const alreadyMember = data.candidates.some((c) => c.alreadyMember);
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set(invitable.map((c) => c.id)),
  );
  const [cursor, setCursor] = useState(0);

  useKeyboard((key) => {
    if (key.name === "escape") return props.onCancel();
    if (key.name === "down" || key.name === "j")
      return setCursor((c) =>
        Math.min(c + 1, Math.max(0, invitable.length - 1)),
      );
    if (key.name === "up" || key.name === "k")
      return setCursor((c) => Math.max(0, c - 1));
    if (key.name === "space" || key.sequence === " ") {
      const candidate = invitable[cursor];
      if (!candidate) return;
      setSelected((prev) => {
        const next = new Set(prev);
        if (next.has(candidate.id)) next.delete(candidate.id);
        else next.add(candidate.id);
        return next;
      });
      return;
    }
    if (key.name === "return" || key.name === "enter") {
      const events = invitable
        .filter((c) => selected.has(c.id))
        .map((c) => c.event);
      if (events.length) props.onConfirm(events);
    }
  });

  return (
    <ModalOverlay
      title="Invite"
      width={64}
      footer={
        invitable.length
          ? `enter invite${invitable.length > 1 ? " · space toggle device" : ""} · esc cancel`
          : "esc close"
      }
    >
      <text>
        <span fg={theme.text}>Invite </span>
        <b fg={nameColor(data.pubkey)}>{name}</b>
        <span fg={theme.text}> to </span>
        <b fg={theme.accent}>{data.groupName}</b>
        <span fg={theme.text}>?</span>
      </text>

      {invitable.length === 0 ? (
        <text fg={theme.warn} marginTop={1}>
          {alreadyMember
            ? `${name} is already in this chat.`
            : data.candidates.length === 0
              ? `${name} hasn't set up Marmot yet, so they can't be invited. Ask them to open a Marmot app first.`
              : `None of ${name}'s devices can join this chat right now${
                  blocked[0]?.reasons[0] ? ` (${blocked[0].reasons[0]})` : ""
                }.`}
        </text>
      ) : invitable.length === 1 ? (
        <text fg={theme.muted} marginTop={1}>
          {`Their device was last seen ${relativeTime(invitable[0].createdAt)}.`}
        </text>
      ) : (
        <box flexDirection="column" marginTop={1}>
          <text
            fg={theme.muted}
          >{`${name} uses ${invitable.length} devices:`}</text>
          {invitable.map((candidate, i) => {
            const active = i === cursor;
            return (
              <text
                key={candidate.id}
                fg={active ? theme.text : theme.muted}
                bg={active ? theme.selectionBg : undefined}
              >
                {`${selected.has(candidate.id) ? " [x] " : " [ ] "}${deviceLabel(candidate, i)}`}
                <span fg={theme.dim}>
                  {`  · active ${relativeTime(candidate.createdAt)}`}
                </span>
              </text>
            );
          })}
        </box>
      )}
    </ModalOverlay>
  );
}
