import { useEffect, useRef, useState } from "react";

import type { ScrollBoxRenderable } from "@opentui/core";

import { useAppKeybindings } from "../hooks/use-app-keybindings.js";
import { useCommands } from "../hooks/use-commands.js";
import { useChat, useController } from "../hooks/use-marmot.js";
import { NavigationProvider } from "../hooks/use-navigation.js";
import { ChatView } from "./ChatView.js";
import { ModalHost, type Modal } from "./ModalHost.js";
import { theme } from "./primitives.js";
import { Sidebar } from "./Sidebar.js";
import { StatusBar } from "./StatusBar.js";

export function App(props: { onQuit: () => void }) {
  return (
    <NavigationProvider>
      <AppContent onQuit={props.onQuit} />
    </NavigationProvider>
  );
}

/**
 * A two-pane chat client: the chat list on the left, the open conversation on
 * the right, and a one-line status bar underneath. Everything else lives in
 * dialogs opened from the Ctrl+K menu or a slash command.
 */
function AppContent(props: { onQuit: () => void }) {
  const controller = useController();
  const { relaySetupRequest, activeGroupId, pagination } = useChat();
  const started = useRef(false);
  const [modal, setModal] = useState<Modal>(null);
  // Group dialogs (including invite and attachment prompts) target the open
  // conversation. Dismiss them if a remote disband closes it.
  useEffect(() => {
    if (!activeGroupId) {
      setModal((open) =>
        open &&
        ("groupId" in open ||
          ["invite", "invite-loading", "invite-select", "attach"].includes(
            open.kind,
          ))
          ? null
          : open,
      );
    }
  }, [activeGroupId]);
  const scrollRef = useRef<ScrollBoxRenderable | null>(null);
  const commands = useCommands({ setModal, onQuit: props.onQuit });

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    controller.start().catch((err) => controller.logError(err));
  }, [controller]);

  // The controller bumps `relaySetupRequest` when it needs the user to set up
  // their relay lists. Open the relay editor once nothing else is on screen,
  // so a dialog the user is filling in is never replaced.
  const handledRelaySetupRequest = useRef(0);
  useEffect(() => {
    if (
      relaySetupRequest > handledRelaySetupRequest.current &&
      modal === null
    ) {
      handledRelaySetupRequest.current = relaySetupRequest;
      setModal({ kind: "mailboxes", setup: true });
    }
  }, [relaySetupRequest, modal]);

  const scrollTimeline = (pages: number) => {
    const box = scrollRef.current;
    if (!box) return;
    if (pages < 0 && box.scrollTop <= 0 && activeGroupId) {
      const pager = pagination[activeGroupId];
      if (!pager?.loadingOlder && !pager?.exhausted)
        void controller.loadOlder(activeGroupId);
    }
    box.scrollBy(pages, "viewport");
  };

  useAppKeybindings({
    modal,
    setModal,
    commands,
    onQuit: props.onQuit,
    scrollTimeline,
  });

  return (
    <box
      flexDirection="column"
      width="100%"
      height="100%"
      backgroundColor={theme.bg}
    >
      <box flexGrow={1} flexDirection="row">
        <Sidebar onShowProfile={() => setModal({ kind: "myqr" })} />
        <ChatView
          commands={commands}
          modalOpen={modal !== null}
          scrollRef={scrollRef}
        />
      </box>
      <StatusBar />
      <ModalHost modal={modal} setModal={setModal} commands={commands} />
    </box>
  );
}
