import { useKeyboard } from "@opentui/react";

import { isTextEntryKey, matches, type Key } from "../components/keys.js";
import type { Modal } from "../components/ModalHost.js";
import { REACTION_EMOJIS } from "../components/reactions.js";
import { completeAttachDraft } from "../helpers/attach.js";
import { trailingMention } from "../helpers/profile-search.js";
import { suggestCommands, type Command } from "./use-commands.js";
import { useController } from "./use-marmot.js";
import { useNavigation } from "./use-navigation.js";

/**
 * The app's keyboard handler. There are only two places to be:
 *
 * - **Sidebar** — ↑/↓ pick a chat or invite, Enter opens it.
 * - **Chat** — the composer has the keyboard; ↑ on an empty composer steps
 *   into the timeline to reply to, react to, or save a message.
 *
 * Tab switches between them (or, after an `@name`, looks the person up), and
 * Ctrl+K opens the menu from anywhere. Dialogs own the keyboard while open.
 */
export function useAppKeybindings(props: {
  modal: Modal;
  setModal: (modal: Modal) => void;
  commands: Command[];
  onQuit: () => void;
  scrollTimeline: (pages: number) => void;
}) {
  const { modal, setModal, commands, onQuit, scrollTimeline } = props;
  const controller = useController();
  const nav = useNavigation();

  const openSelectedEntry = () => {
    const entry = nav.selectedEntry;
    if (!entry) return;
    if (entry.kind === "group") {
      controller.setActive(entry.id);
      nav.setFocus("chat");
    } else {
      setModal({ kind: "invite-details", inviteId: entry.id });
    }
  };

  useKeyboard((key: Key) => {
    if (matches(key, "ctrl+c")) return onQuit();
    if (modal) return; // the open dialog handles its own keys

    if (key.ctrl && key.name === "k") return setModal({ kind: "menu" });
    if (key.ctrl && key.name === "n") return setModal({ kind: "new" });
    if (key.name === "pageup") return scrollTimeline(-1);
    if (key.name === "pagedown") return scrollTimeline(1);

    if (nav.focus === "sidebar") {
      if (matches(key, "down") || matches(key, "j")) return nav.moveSidebar(1);
      if (matches(key, "up") || matches(key, "k")) return nav.moveSidebar(-1);
      if (matches(key, "enter") || matches(key, "right") || matches(key, "l"))
        return openSelectedEntry();
      if (matches(key, "tab")) {
        if (nav.activeGroup) nav.setFocus("chat");
        return;
      }
      if (matches(key, "n")) return setModal({ kind: "new" });
      if (matches(key, "?")) return setModal({ kind: "help" });
      if (matches(key, "q")) return onQuit();
      if (matches(key, "d") && nav.selectedEntry?.kind === "invite") {
        void controller.dismissInvite(nav.selectedEntry.id);
      }
      return;
    }

    // --- chat: picking a message in the timeline ---------------------------
    if (nav.selecting) {
      const target = nav.selectedMessage;
      if (matches(key, "esc") || matches(key, "tab"))
        return nav.stopSelecting();
      if (matches(key, "up") || matches(key, "k"))
        return nav.moveMessageCursor(-1);
      if (matches(key, "down") || matches(key, "j"))
        return nav.moveMessageCursor(1);
      if (!target) return;
      if (matches(key, "s")) {
        if (target.attachments?.length) {
          void controller
            .saveMessageAttachments(target)
            .catch((err) => controller.logError(err));
        }
        return nav.stopSelecting();
      }
      if (nav.activeGroup?.status === "disbanded") return;
      if (matches(key, "enter") || matches(key, "r")) {
        nav.setReplyTarget(target);
        return nav.stopSelecting();
      }
      const emoji = REACTION_EMOJIS.findIndex((_, i) =>
        matches(key, String(i + 1)),
      );
      if (emoji >= 0) {
        void controller
          .sendReaction(target, REACTION_EMOJIS[emoji])
          .catch((err) => controller.logError(err));
        nav.stopSelecting();
      }
      return;
    }

    // --- chat: the composer has focus ---------------------------------------
    if (key.ctrl && key.name === "o") {
      const attach = commands.find((command) => command.name === "attach");
      if (attach?.available) attach.run("");
      return;
    }
    // Tab and Esc arrive as one-byte sequences, so check them before handing
    // everything else that looks like typing to the input.
    if (matches(key, "tab")) {
      // A half-typed @mention looks the person up. Otherwise complete a
      // file path or a half-typed slash command, or go back to the list.
      const group = nav.activeGroup;
      const mention = trailingMention(nav.draft);
      if (mention !== undefined && group && group.status !== "disbanded") {
        return setModal({
          kind: "mention",
          query: mention,
          groupId: group.idStr,
        });
      }
      // After /attach, complete the file path being typed.
      if (/^\/(attach|file)\s/i.test(nav.draft)) {
        const completed = completeAttachDraft(nav.draft);
        if (completed) nav.resetComposer(completed);
        return;
      }
      const [suggestion] = suggestCommands(commands, nav.draft);
      if (suggestion) return nav.resetComposer(`/${suggestion.name} `);
      return nav.setFocus("sidebar");
    }
    if (matches(key, "esc")) {
      if (nav.replyTarget) return nav.setReplyTarget(undefined);
      if (nav.draft) return nav.resetComposer();
      return nav.setFocus("sidebar");
    }
    if (matches(key, "up") && nav.draft === "") return nav.startSelecting();
    if (isTextEntryKey(key)) return; // typing goes to the input
  });
}
