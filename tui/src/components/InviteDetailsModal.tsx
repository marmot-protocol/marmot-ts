import { useEffect, useState } from "react";

import { useKeyboard } from "@opentui/react";

import type { InviteEntry, InvitePreview } from "../marmot/controller.js";
import { useController } from "../hooks/use-marmot.js";
import { useDisplayName } from "../hooks/use-profile.js";
import { npubShort, relativeTime } from "../marmot/format.js";
import { ModalOverlay, nameColor, theme } from "./primitives.js";

/**
 * An incoming invite: who sent it and what the chat is, with Join / Decline.
 * The chat's name and description are decrypted from the invite in the
 * background via {@link MarmotController.previewInvite}.
 */
export function InviteDetailsModal(props: {
  entry: InviteEntry;
  onAccept: () => void;
  onDismiss: () => void;
  onClose: () => void;
}) {
  const { invite } = props.entry;
  const controller = useController();
  const inviter = useDisplayName(invite.pubkey, npubShort(invite.pubkey));
  const [preview, setPreview] = useState<InvitePreview | null>(null);

  useEffect(() => {
    let cancelled = false;
    void controller.previewInvite(invite).then((result) => {
      if (!cancelled) setPreview(result);
    });
    return () => {
      cancelled = true;
    };
  }, [controller, invite]);

  useKeyboard((key) => {
    if (key.name === "escape") props.onClose();
    else if (key.name === "d") props.onDismiss();
    else if (key.name === "return" || key.name === "enter" || key.name === "y")
      props.onAccept();
  });

  const group = preview?.group ?? null;
  const groupTitle = preview === null ? "…" : group?.name || "an unnamed chat";

  return (
    <ModalOverlay
      title="Invitation"
      width={62}
      footer="enter join · d decline · esc decide later"
    >
      <text>
        <b fg={nameColor(invite.pubkey)}>{inviter}</b>
        <span fg={theme.text}> invited you to join</span>
      </text>
      <text fg={theme.accent} marginTop={1}>
        <b>{groupTitle}</b>
      </text>
      {group?.description ? (
        <text fg={theme.muted}>{group.description}</text>
      ) : null}
      {preview !== null && !group ? (
        <text fg={theme.dim}>
          The chat's details will appear once you join.
        </text>
      ) : null}
      <text fg={theme.dim} marginTop={1}>
        {`Sent ${relativeTime(invite.created_at)}`}
      </text>

      <box flexDirection="row" marginTop={1} gap={2}>
        <text fg={theme.bg} bg={theme.accent} onMouseDown={props.onAccept}>
          {" Join (enter) "}
        </text>
        <text fg={theme.muted} onMouseDown={props.onDismiss}>
          {" Decline (d) "}
        </text>
      </box>
    </ModalOverlay>
  );
}
