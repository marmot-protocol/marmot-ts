import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import type { MarmotGroup } from "@internet-privacy/marmot-ts/client";

import type { ChatMessage, InviteEntry } from "../marmot/controller.js";
import { groupIsAdmin } from "../marmot/format.js";
import { useChat, useController, useWatchedInvites } from "./use-marmot.js";
import { clampIndex } from "./use-list-selection.js";

/** The two places keyboard focus can be: the chat list or the conversation. */
export type Focus = "sidebar" | "chat";

/** One row of the sidebar: a chat, or an invite waiting for an answer. */
export type SidebarEntry =
  | { kind: "group"; id: string; group: MarmotGroup }
  | { kind: "invite"; id: string; entry: InviteEntry };

/**
 * App-wide navigation state, shared through context so the sidebar, the
 * conversation, the composer and the keyboard handler all read one source.
 *
 * Chats come from the controller snapshot; invites come from `watchInvites()`.
 */
export type Navigation = {
  groups: MarmotGroup[];
  /** Invites we can accept (we still hold the KeyPackage they target). */
  invites: InviteEntry[];
  /** Chats followed by invites, in sidebar order. */
  entries: SidebarEntry[];
  sidebarIndex: number;
  selectedEntry?: SidebarEntry;
  moveSidebar: (delta: number) => void;

  focus: Focus;
  setFocus: (focus: Focus) => void;

  activeGroup?: MarmotGroup;
  activeGroupIsAdmin: boolean;
  activeMessages: ChatMessage[];
  /** Unread counts (messages from others since you last looked), by group id. */
  unread: Record<string, number>;

  /** True while picking a message in the timeline (to reply, react or save). */
  selecting: boolean;
  selectedMessage?: ChatMessage;
  startSelecting: () => void;
  stopSelecting: () => void;
  /** Move the message cursor; past the newest message returns to the composer. */
  moveMessageCursor: (delta: number) => void;

  /** The message the next send replies to, if any. */
  replyTarget?: ChatMessage;
  setReplyTarget: (message: ChatMessage | undefined) => void;

  /** The composer's current text. */
  draft: string;
  setDraft: (text: string) => void;
  /** Changes whenever the composer is reset, to remount the input. */
  composerKey: number;
  /** Replace the composer's text (clears it by default). */
  resetComposer: (text?: string) => void;
};

const NavigationContext = createContext<Navigation | null>(null);

const nowSeconds = () => Math.floor(Date.now() / 1000);

export function NavigationProvider(props: { children: ReactNode }) {
  const controller = useController();
  const { me, groups, activeGroupId, messages, pagination } = useChat();
  const allInvites = useWatchedInvites();

  const [focus, setFocus] = useState<Focus>("sidebar");
  const [cursor, setCursor] = useState(0);
  const [selecting, setSelecting] = useState(false);
  // The picked message is tracked by id, so it stays put when older history is
  // prepended to the timeline. `null` means "the newest message".
  const [messageCursorId, setMessageCursorId] = useState<string | null>(null);
  const [replyTarget, setReplyTarget] = useState<ChatMessage | undefined>();
  const [draft, setDraft] = useState("");
  const [composerKey, setComposerKey] = useState(0);

  const invites = useMemo(
    () => allInvites.filter((entry) => entry.joinable),
    [allInvites],
  );

  const entries = useMemo<SidebarEntry[]>(
    () => [
      ...groups.map((group): SidebarEntry => ({
        kind: "group",
        id: group.idStr,
        group,
      })),
      ...invites.map((entry): SidebarEntry => ({
        kind: "invite",
        id: entry.invite.id,
        entry,
      })),
    ],
    [groups, invites],
  );
  const sidebarIndex = clampIndex(cursor, entries.length);
  const selectedEntry = entries[sidebarIndex];

  const activeGroup = groups.find((group) => group.idStr === activeGroupId);
  const activeGroupIsAdmin = activeGroup
    ? groupIsAdmin(activeGroup, me.pubkey)
    : false;
  const activeMessages = activeGroupId ? (messages[activeGroupId] ?? []) : [];

  // Unread tracking: everything from others newer than the moment you last had
  // the chat open. Chats you haven't opened this session count from startup,
  // so restored history never shows up as unread.
  const startedAt = useRef(nowSeconds());
  const [lastSeen, setLastSeen] = useState<Record<string, number>>({});
  useEffect(() => {
    if (!activeGroupId) return;
    setLastSeen((prev) => ({ ...prev, [activeGroupId]: nowSeconds() }));
  }, [activeGroupId, activeMessages.length]);
  const unread = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const group of groups) {
      if (group.idStr === activeGroupId) continue;
      const since = lastSeen[group.idStr] ?? startedAt.current;
      const list = messages[group.idStr] ?? [];
      const count = list.filter(
        (message) => !message.mine && message.createdAt > since,
      ).length;
      if (count) counts[group.idStr] = count;
    }
    return counts;
  }, [groups, messages, lastSeen, activeGroupId]);

  const cursorIndex = (() => {
    if (activeMessages.length === 0) return -1;
    if (messageCursorId === null) return activeMessages.length - 1;
    const index = activeMessages.findIndex((m) => m.id === messageCursorId);
    return index === -1 ? activeMessages.length - 1 : index;
  })();
  const selectedMessage = selecting ? activeMessages[cursorIndex] : undefined;

  const stopSelecting = () => {
    setSelecting(false);
    setMessageCursorId(null);
  };

  // Leaving a chat drops any half-finished reply or message selection.
  useEffect(() => {
    setSelecting(false);
    setMessageCursorId(null);
    setReplyTarget(undefined);
    if (!activeGroupId) {
      setFocus("sidebar");
      setDraft("");
      setComposerKey((key) => key + 1);
    }
  }, [activeGroupId]);

  // While browsing the sidebar, the conversation previews the highlighted chat.
  useEffect(() => {
    if (focus !== "sidebar" || selectedEntry?.kind !== "group") return;
    if (selectedEntry.id === activeGroupId) return;
    controller.setActive(selectedEntry.id);
  }, [focus, selectedEntry, activeGroupId, controller]);

  // When a chat becomes active elsewhere (created, joined), move the sidebar
  // highlight onto it.
  useEffect(() => {
    if (!activeGroupId) return;
    const index = entries.findIndex(
      (entry) => entry.kind === "group" && entry.id === activeGroupId,
    );
    if (index !== -1) setCursor(index);
    // Only react to the active chat changing, not to every list update.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeGroupId]);

  const value: Navigation = {
    groups,
    invites,
    entries,
    sidebarIndex,
    selectedEntry,
    moveSidebar: (delta) =>
      setCursor((i) =>
        clampIndex(clampIndex(i, entries.length) + delta, entries.length),
      ),
    focus,
    setFocus: (next) => {
      if (next !== "chat") stopSelecting();
      setFocus(next);
    },
    activeGroup,
    activeGroupIsAdmin,
    activeMessages,
    unread,
    selecting,
    selectedMessage,
    startSelecting: () => {
      if (activeMessages.length === 0) return;
      setMessageCursorId(null);
      setSelecting(true);
    },
    stopSelecting,
    moveMessageCursor: (delta) => {
      if (cursorIndex === -1) return;
      const next = cursorIndex + delta;
      if (next >= activeMessages.length) return stopSelecting();
      if (next < 0) {
        // At the top of what's loaded: fetch older history if there is any.
        const pager = activeGroupId ? pagination[activeGroupId] : undefined;
        if (activeGroupId && !pager?.loadingOlder && !pager?.exhausted) {
          void controller.loadOlder(activeGroupId);
        }
        return;
      }
      setMessageCursorId(activeMessages[next].id);
    },
    replyTarget,
    setReplyTarget,
    draft,
    setDraft,
    composerKey,
    resetComposer: (text = "") => {
      setDraft(text);
      setComposerKey((k) => k + 1);
    },
  };

  return (
    <NavigationContext.Provider value={value}>
      {props.children}
    </NavigationContext.Provider>
  );
}

export function useNavigation(): Navigation {
  const ctx = useContext(NavigationContext);
  if (!ctx) throw new Error("useNavigation used outside NavigationProvider");
  return ctx;
}
