import { useCallback } from "react";

import type { Command } from "../hooks/use-commands.js";
import { useChat, useController } from "../hooks/use-marmot.js";
import { useNavigation } from "../hooks/use-navigation.js";
import { useProfile } from "../hooks/use-profile.js";
import { insertMention } from "../helpers/profile-search.js";
import type { InviteCandidates } from "../marmot/controller.js";
import { groupMediaServers, groupName } from "../marmot/format.js";
import { defaultGroupRelays } from "../marmot/relay-lists.js";
import { AttachModal } from "./AttachModal.js";
import { ConfirmPrompt } from "./ConfirmPrompt.js";
import { GroupDebugModal } from "./GroupDebugModal.js";
import { GroupInfoModal } from "./GroupInfoModal.js";
import { HelpOverlay } from "./HelpOverlay.js";
import { InviteDetailsModal } from "./InviteDetailsModal.js";
import { InviteLoadingModal } from "./InviteLoadingModal.js";
import { InviteModal } from "./InviteModal.js";
import { KeyPackageModal } from "./KeyPackageModal.js";
import { MembersModal } from "./MembersModal.js";
import { MenuModal } from "./MenuModal.js";
import { ProfileModal } from "./ProfileModal.js";
import { ProfilePicker } from "./ProfilePicker.js";
import { QrModal } from "./QrModal.js";
import { RankingMethodModal } from "./RankingMethodModal.js";
import { RankingModal } from "./RankingModal.js";
import { FormModal } from "./FormModal.js";
import { relayListOptions, serverListOptions } from "./list-fields.js";
import { MailboxesModal } from "./MailboxesModal.js";
import { theme } from "./primitives.js";
import { TextPrompt } from "./TextPrompt.js";

/** Every dialog the app can show, plus the data each one needs. */
export type Modal =
  | { kind: "menu" }
  | { kind: "help" }
  | { kind: "new" }
  /** Creating a chat: the user edits its relays, starting from defaults. */
  | { kind: "new-relays"; name: string }
  /** Last step of creating a chat: optional media (Blossom) servers. */
  | { kind: "new-servers"; name: string; relays: string[] }
  /** `query` is a name to search for; a typed identity never gets this far. */
  | { kind: "invite"; query?: string }
  /** Opened for the chat a mention was typed in, even if the user moves on. */
  | { kind: "mention"; groupId: string; query: string }
  | { kind: "ranking" }
  | { kind: "ranking-method" }
  | { kind: "invite-loading"; target: string }
  | { kind: "invite-select"; data: InviteCandidates }
  | { kind: "invite-details"; inviteId: string }
  | { kind: "leave"; groupId: string }
  | { kind: "disband"; groupId: string }
  | { kind: "keypkg" }
  | { kind: "groupdebug"; groupId: string }
  | { kind: "groupinfo"; groupId: string }
  | { kind: "members"; groupId: string }
  | { kind: "profile" }
  | { kind: "mailboxes"; setup?: boolean }
  /** Files and caption typed after `/attach`, to start the form with. */
  | { kind: "attach"; groupId: string; files: string[]; caption: string }
  | { kind: "myqr" }
  | null;

/**
 * Renders whichever dialog is open and wires its callbacks to the controller.
 * Each dialog reads the live chat state it needs from the hooks.
 */
export function ModalHost(props: {
  modal: Modal;
  setModal: (modal: Modal) => void;
  commands: Command[];
}) {
  const { modal, setModal, commands } = props;
  const controller = useController();
  const { me, outboxRelays, inboxRelays, keyPackages, clientId } = useChat();
  const nav = useNavigation();
  const myProfile = useProfile(me.pubkey);
  const refreshOtherDevices = useCallback(
    () => void controller.refreshOtherDeviceKeyPackages(),
    [controller],
  );

  if (!modal) return null;

  const close = () => setModal(null);
  const groupById = (id: string) =>
    nav.groups.find((group) => group.idStr === id);
  const runCommand = (name: string, arg: string) =>
    commands.find((command) => command.name === name)?.run(arg);

  switch (modal.kind) {
    case "menu":
      return (
        <MenuModal
          commands={commands}
          onRun={(command) => {
            close();
            command.run("");
          }}
          onClose={close}
        />
      );
    case "help":
      return <HelpOverlay commands={commands} onClose={close} />;
    case "new":
      return (
        <TextPrompt
          title="New chat"
          label="What should this chat be called?"
          placeholder="e.g. Weekend plans"
          onSubmit={(value) => {
            close();
            const name = value.trim();
            if (name) runCommand("new", name);
          }}
          onCancel={close}
        />
      );
    case "new-relays":
      return (
        <FormModal<{ relays: string[] }>
          title="Chat relays"
          width={70}
          header={
            <text fg={theme.text} marginBottom={1}>
              {`Which relays should carry the messages of "${modal.name}"? ${
                outboxRelays.length > 0
                  ? "Your mailbox relays are filled in"
                  : "The app's default relays are filled in"
              }; add or remove any you like.`}
            </text>
          }
          fields={[
            {
              key: "relays",
              label: "Relays",
              placeholder: "add a relay, e.g. relay.damus.io",
              list: relayListOptions({
                required: "Add at least one relay",
              }),
            },
          ]}
          initialValues={{ relays: defaultGroupRelays(outboxRelays) }}
          saveLabel="Next"
          onSubmit={(values) =>
            setModal({
              kind: "new-servers",
              name: modal.name,
              relays: values.relays,
            })
          }
          onCancel={close}
        />
      );
    case "new-servers":
      return (
        <FormModal<{ servers: string[] }>
          title="Chat media servers (optional)"
          width={70}
          header={
            <text fg={theme.text} marginBottom={1}>
              {`Media servers (Blossom) store the encrypted files sent in "${modal.name}". They are only needed to send files, so you can leave this empty and add them later when attaching a file. Pick servers that accept application/octet-stream uploads.`}
            </text>
          }
          fields={[
            {
              key: "servers",
              label: "Media servers (Blossom)",
              placeholder: "add a server, e.g. blossom.example.com",
              list: serverListOptions({
                emptyHint:
                  "No media servers — files can't be sent until one is set",
              }),
            },
          ]}
          initialValues={{ servers: [] }}
          saveLabel="Create chat"
          onSubmit={(values) => {
            close();
            nav.setFocus("chat");
            void controller.createGroup(
              modal.name,
              modal.relays,
              values.servers,
            );
          }}
          onCancel={close}
        />
      );
    case "ranking":
      return (
        <RankingModal
          // Saving a service goes on to how it should rank. Turning it off is
          // done.
          onSave={() =>
            setModal(
              controller.profileSearch.providerUrl
                ? { kind: "ranking-method" }
                : null,
            )
          }
          onCancel={close}
        />
      );
    case "ranking-method":
      return <RankingMethodModal onSave={close} onCancel={close} />;
    case "invite":
    case "mention": {
      // An invite targets the open chat; a mention stays with the chat it was
      // typed in.
      const invite = modal.kind === "invite";
      const group = invite ? nav.activeGroup : groupById(modal.groupId);
      if (!group) return null;
      return (
        <ProfilePicker
          key={`${modal.kind}:${group.idStr}`}
          mode={modal.kind}
          title={invite ? `Invite to ${groupName(group)}` : "Mention someone"}
          members={group.info.members.pubkeys}
          initialQuery={modal.query ?? ""}
          onCancel={close}
          onChoose={(target) => {
            if (invite) return setModal({ kind: "invite-loading", target });
            // Only the draft changes. A mention never invites or grants access.
            nav.resetComposer(insertMention(nav.draft, target));
            nav.setFocus("chat");
            close();
          }}
        />
      );
    }
    case "invite-loading":
      return (
        <InviteLoadingModal
          target={modal.target}
          onDone={(data) =>
            setModal(data ? { kind: "invite-select", data } : null)
          }
          onCancel={close}
        />
      );
    case "invite-select": {
      const { data } = modal;
      return (
        <InviteModal
          data={data}
          onConfirm={(events) => {
            close();
            void controller.inviteKeyPackages(data.groupId, events);
          }}
          onCancel={close}
        />
      );
    }
    case "invite-details": {
      const entry = nav.invites.find((e) => e.invite.id === modal.inviteId);
      if (!entry) return null;
      const inviteId = modal.inviteId;
      return (
        <InviteDetailsModal
          entry={entry}
          onAccept={() => {
            close();
            nav.setFocus("chat");
            void controller.joinInvite(inviteId);
          }}
          onDismiss={() => {
            close();
            void controller.dismissInvite(inviteId);
          }}
          onClose={close}
        />
      );
    }
    case "disband": {
      const group = groupById(modal.groupId);
      return (
        <ConfirmPrompt
          title="Disband chat"
          message={`Permanently close "${group ? groupName(group) : modal.groupId}" for every member? This cannot be undone.`}
          confirmLabel="Disband"
          danger
          onConfirm={() => {
            close();
            void controller.disband(modal.groupId);
          }}
          onCancel={close}
        />
      );
    }
    case "leave": {
      const group = groupById(modal.groupId);
      if (!group) return null;
      return (
        <ConfirmPrompt
          title="Leave chat"
          message={`Leave "${groupName(group)}"? You'll stop receiving its messages and need a new invite to come back.`}
          confirmLabel="Leave"
          danger
          onConfirm={() => {
            close();
            nav.setFocus("sidebar");
            void controller.leave();
          }}
          onCancel={close}
        />
      );
    }
    case "groupinfo": {
      const group = groupById(modal.groupId);
      if (!group) return null;
      const groupId = modal.groupId;
      return (
        <GroupInfoModal
          group={group}
          onSave={(fields) => {
            close();
            void controller.updateGroupInfo(groupId, {
              name: fields.name.trim(),
              description: fields.description.trim(),
              blossomServers: fields.blossomServers,
              relays: fields.relays,
            });
          }}
          onCancel={close}
        />
      );
    }
    case "groupdebug": {
      const group = groupById(modal.groupId);
      if (!group) return null;
      return <GroupDebugModal group={group} onClose={close} />;
    }
    case "members": {
      const group = groupById(modal.groupId);
      if (!group) return null;
      const groupId = modal.groupId;
      return (
        <MembersModal
          group={group}
          mePubkey={me.pubkey}
          onInvite={() => setModal({ kind: "invite" })}
          onPromote={(pubkey) =>
            void controller.setMemberAdmin(groupId, pubkey, true)
          }
          onDemote={(pubkey) =>
            void controller.setMemberAdmin(groupId, pubkey, false)
          }
          onRemove={(pubkey) => void controller.removeMember(groupId, pubkey)}
          onClose={close}
        />
      );
    }
    case "keypkg":
      return (
        <KeyPackageModal
          summary={keyPackages}
          clientId={clientId}
          onRefresh={refreshOtherDevices}
          onRotate={() => {
            close();
            void controller.rotateKeyPackage();
          }}
          onCancel={close}
        />
      );
    case "profile":
      return (
        <ProfileModal
          profile={myProfile?.metadata ?? null}
          onSave={(fields) => {
            close();
            void controller.saveProfile(fields);
          }}
          onCancel={close}
        />
      );
    case "myqr":
      return (
        <QrModal
          npub={me.npub}
          onEditProfile={() => setModal({ kind: "profile" })}
          onClose={close}
        />
      );
    case "mailboxes":
      return (
        <MailboxesModal
          setup={modal.setup}
          mailboxes={outboxRelays}
          invites={inboxRelays}
          onSave={(outbox, inbox) => {
            close();
            void controller.saveRelayLists(outbox, inbox);
          }}
          onCancel={close}
        />
      );
    case "attach": {
      const group = groupById(modal.groupId);
      if (!group) return null;
      const { groupId } = modal;
      // Without file servers an admin picks them here, before sending.
      const needsServers = groupMediaServers(group).length === 0;
      return (
        <AttachModal
          initialFiles={modal.files}
          initialCaption={modal.caption}
          needsServers={needsServers}
          onSend={(values) => {
            close();
            nav.setFocus("chat");
            const replyTo = nav.replyTarget;
            nav.setReplyTarget(undefined);
            void (async () => {
              if (needsServers)
                await controller.setMediaServers(groupId, values.servers);
              await controller.sendFiles(groupId, values.files, {
                caption: values.caption,
                type: values.type,
                replyTo,
              });
            })().catch((err) => controller.logError(err));
          }}
          onCancel={close}
        />
      );
    }
  }
}
