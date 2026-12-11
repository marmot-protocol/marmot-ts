import type { Modal } from "../components/ModalHost.js";
import { normalizeFilePath, parseAttachArgs } from "../helpers/attach.js";
import { directProfileTarget } from "../helpers/profile-search.js";
import { groupMediaServers } from "../marmot/format.js";
import { useChat, useController } from "./use-marmot.js";
import { useNavigation } from "./use-navigation.js";

/** Where a command is listed in the menu. */
export type CommandSection = "chat" | "account" | "advanced";

/**
 * One thing the user can do. Every command is reachable both as a slash
 * command typed into the composer (`/invite alice@example.com`) and as an entry
 * in the Ctrl+K menu. When run without its argument, a command asks for it.
 */
export interface Command {
  name: string;
  /** Other slash names that run this command (old names, synonyms). */
  aliases?: string[];
  label: string;
  description: string;
  section: CommandSection;
  /** Placeholder for the optional argument, shown in slash suggestions. */
  arg?: string;
  /** False when the command doesn't apply right now (e.g. no chat is open). */
  available: boolean;
  run: (arg: string) => void;
}

/** Split `/name rest of line` into the command name and its argument. */
export function parseSlash(text: string): { name: string; arg: string } | null {
  const match = /^\/(\S*)\s*(.*)$/s.exec(text.trim());
  if (!match) return null;
  return { name: match[1].toLowerCase(), arg: match[2].trim() };
}

/** Commands whose name starts with what's typed after the slash. */
export function suggestCommands(commands: Command[], draft: string): Command[] {
  if (!draft.startsWith("/") || /\s/.test(draft)) return [];
  const typed = draft.slice(1).toLowerCase();
  return commands.filter(
    (command) => command.available && command.name.startsWith(typed),
  );
}

/**
 * Builds the app's command list against the current state. `setModal` opens
 * the dialogs a command needs; `onQuit` exits the app.
 */
export function useCommands(props: {
  setModal: (modal: Modal) => void;
  onQuit: () => void;
}): Command[] {
  const { setModal, onQuit } = props;
  const controller = useController();
  const { outboxRelays } = useChat();
  const nav = useNavigation();
  const group = nav.activeGroup;
  const inChat = group !== undefined && group.status !== "disbanded";

  /**
   * Asks for a new chat's relays (prefilled with the user's outbox relays, or
   * the app's defaults) and then its optional media servers.
   */
  const createChat = (name: string) => {
    // No relay list found yet: retry discovery while the user edits the form.
    if (outboxRelays.length === 0) void controller.refreshRelayLists();
    setModal({ kind: "new-relays", name });
  };

  return [
    {
      name: "new",
      label: "New chat",
      description: "Start a new encrypted group chat",
      section: "chat",
      arg: "name",
      available: true,
      run: (arg) => (arg ? createChat(arg) : setModal({ kind: "new" })),
    },
    {
      name: "invite",
      label: "Invite someone",
      description: "Find someone to add, or invite by npub or name@domain",
      section: "chat",
      arg: "name or npub",
      available: inChat,
      // A typed identity goes straight to the invite. Anything else is a name
      // the profile picker searches for.
      run: (arg) => {
        const target = directProfileTarget(arg, true);
        setModal(
          target !== null
            ? { kind: "invite-loading", target }
            : { kind: "invite", query: arg },
        );
      },
    },
    {
      name: "mention",
      label: "Mention someone",
      description: "Put a mention in your message, even outside this chat",
      section: "chat",
      arg: "name",
      available: inChat,
      run: (arg) =>
        group &&
        setModal({ kind: "mention", groupId: group.idStr, query: arg }),
    },
    {
      name: "attach",
      aliases: ["file"],
      label: "Send files",
      description: "Encrypt and send files, with an optional caption (ctrl+o)",
      section: "chat",
      arg: "paths… [-- caption]",
      available: inChat,
      run: (arg) => {
        if (!group) return;
        const { paths, caption } = parseAttachArgs(arg);
        if (groupMediaServers(group).length === 0) {
          // Only an admin can give the chat somewhere to store files.
          if (!nav.activeGroupIsAdmin)
            return controller.log(
              "This chat has no file servers yet — ask an admin to add one",
              "warn",
            );
        } else if (paths.length > 0) {
          const replyTo = nav.replyTarget;
          nav.setReplyTarget(undefined);
          void controller
            .sendFiles(group.idStr, paths, { caption, replyTo })
            .catch((err) => controller.logError(err));
          return;
        }
        setModal({
          kind: "attach",
          groupId: group.idStr,
          files: paths.flatMap((path) => normalizeFilePath(path) ?? []),
          caption,
        });
      },
    },
    {
      name: "members",
      label: "Members",
      description: "See who's in this chat",
      section: "chat",
      available: inChat,
      run: () => group && setModal({ kind: "members", groupId: group.idStr }),
    },
    {
      name: "settings",
      label: "Chat settings",
      description:
        "Rename the chat, or change its description or relays (admins)",
      section: "chat",
      available: inChat && nav.activeGroupIsAdmin,
      run: () => group && setModal({ kind: "groupinfo", groupId: group.idStr }),
    },
    {
      name: "disband",
      label: "Disband chat",
      description: "Permanently close this chat for everyone (admins)",
      section: "chat",
      available: group?.status === "active" && nav.activeGroupIsAdmin,
      run: () => group && setModal({ kind: "disband", groupId: group.idStr }),
    },
    {
      name: "leave",
      label: "Leave chat",
      description: "Leave this chat and stop receiving its messages",
      section: "chat",
      available: inChat,
      run: () => group && setModal({ kind: "leave", groupId: group.idStr }),
    },
    {
      name: "profile",
      label: "Edit profile",
      description: "Change your name, bio and picture",
      section: "account",
      available: true,
      run: () => setModal({ kind: "profile" }),
    },
    {
      name: "share",
      label: "Share my contact",
      description: "Show your contact so others can invite you",
      section: "account",
      available: true,
      run: () => setModal({ kind: "myqr" }),
    },
    {
      name: "mailboxes",
      aliases: ["relays"],
      label: "Mailboxes",
      description: "Choose the relays you publish to and receive on",
      section: "account",
      available: true,
      run: () => setModal({ kind: "mailboxes" }),
    },
    {
      name: "ranking",
      label: "Find people",
      description: "Choose the Open Ranking service used to find people",
      section: "account",
      available: true,
      run: () => setModal({ kind: "ranking" }),
    },
    {
      name: "help",
      label: "Keyboard shortcuts",
      description: "Show every shortcut and command",
      section: "account",
      available: true,
      run: () => setModal({ kind: "help" }),
    },
    {
      name: "details",
      label: "Chat details",
      description: "MLS state of this chat (for developers)",
      section: "advanced",
      available: group !== undefined,
      run: () =>
        group && setModal({ kind: "groupdebug", groupId: group.idStr }),
    },
    {
      name: "keys",
      label: "Key package",
      description: "Inspect or rotate your published key package",
      section: "advanced",
      available: true,
      run: () => setModal({ kind: "keypkg" }),
    },
    {
      name: "audit",
      label: "Upload audit log",
      description: "Send the session's audit log to the configured tracker",
      section: "advanced",
      available: controller.canUploadAudit,
      run: () => void controller.uploadAuditLog(),
    },
    {
      name: "quit",
      label: "Quit",
      description: "Close the app",
      section: "account",
      available: true,
      run: () => onQuit(),
    },
  ];
}
