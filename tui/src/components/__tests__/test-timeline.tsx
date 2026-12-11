import { EventStore } from "applesauce-core/event-store";
import { npubEncode } from "applesauce-core/helpers/pointers";
import type { PrivateKeyAccount } from "applesauce-accounts/accounts";
import { act } from "react";

import type { MarmotGroup } from "@internet-privacy/marmot-ts/client";

import { ProfileSearch } from "../../helpers/profile-search.js";
import type {
  ChatMessage,
  MarmotController,
  StatusLine,
} from "../../marmot/controller.js";
import { kind0, mount, people, storeProfiles } from "./test-app.js";

export { kind0, people };

export const GROUP = "7e".repeat(32);

/** A message as the controller projects it into the timeline. */
export function message(options: {
  id: string;
  author: string;
  content: string;
  /** Seconds before now; messages sort oldest first. */
  ago?: number;
  mine?: boolean;
  replyTo?: ChatMessage;
}): ChatMessage {
  const mine = options.mine ?? false;
  return {
    id: options.id,
    groupId: GROUP,
    authorPubkey: options.author,
    authorLabel: mine ? "you" : npubEncode(options.author).slice(0, 12) + "…",
    content: options.content,
    createdAt: Math.floor(Date.now() / 1000) - (options.ago ?? 60),
    mine,
    replyToId: options.replyTo?.id,
    replyToPubkey: options.replyTo?.authorPubkey,
  };
}

/**
 * The real app, from {@link mount} over a controller whose only wiring is to
 * fakes, showing `messages` in its one chat. Nothing leaves the process:
 * there is no relay, so a profile the store doesn't have is never found
 * unless a test adds it.
 */
export async function openTimeline(
  options: {
    messages?: ChatMessage[];
    /** Kind 0 profiles, signed by their owners, in the app's event store. */
    profiles?: { who: PrivateKeyAccount; content: object }[];
  } = {},
) {
  const eventStore = new EventStore();
  await storeProfiles(eventStore, options.profiles ?? []);

  const me = await people.me.signer.getPublicKey();
  const group = {
    idStr: GROUP,
    status: "active",
    groupData: { name: "Friends", adminPubkeys: [me] },
    info: { members: { pubkeys: [me] } },
    state: { ratchetTree: [{ nodeType: 1 }, { nodeType: 1 }, { nodeType: 1 }] },
  } as unknown as MarmotGroup;

  const logs: StatusLine[] = [];
  let snapshot = {
    me: { pubkey: me, npub: npubEncode(me) },
    relays: [],
    connectedRelayCount: 0,
    outboxRelays: [],
    inboxRelays: [],
    relayListStatus: "ready",
    relaySetupRequest: 0,
    keyPackages: {
      current: null,
      publishedAt: null,
      publishedId: null,
      otherDevices: [],
      otherDevicesLoading: false,
    },
    clientId: "test",
    groups: [group],
    activeGroupId: GROUP,
    messages: { [GROUP]: options.messages ?? [] },
    pagination: {},
    status: [] as StatusLine[],
    busy: false,
    uploads: {},
    audit: {
      enabled: false,
      endpoint: null,
      state: null,
      updatedAt: null,
      bytesSent: null,
      httpStatus: null,
      error: null,
    },
  };
  const listeners = new Set<() => void>();
  const controller = {
    start: async () => {},
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    eventStore,
    profileSearch: new ProfileSearch(),
    canUploadAudit: false,
    async *watchInvites() {
      yield [];
    },
    loadOlder: async () => {},
    refreshProfiles: () => {},
    setActive: () => {},
    sendText: async () => {},
    sendReaction: async () => {},
    log: (text: string, level: StatusLine["level"] = "info") => {
      logs.push({ id: logs.length + 1, level, text, at: Date.now() });
      snapshot = { ...snapshot, status: [...snapshot.status, logs.at(-1)!] };
      for (const listener of listeners) listener();
    },
    logError: (error: unknown) => controller.log(String(error), "error"),
  } as unknown as MarmotController;

  const app = await mount(controller);
  /** Do something a user would, then let React and the renderer settle. */
  const drive = async (action: () => void | Promise<void>) => {
    await act(async () => {
      await action();
    });
    await act(async () => {
      await app.ui.flush();
    });
  };
  return {
    ...app,
    /** What the app has said in the status line. */
    logs,
    /** Adds a kind 0 to the store, as the loader does when it finds one. */
    addProfile: (who: PrivateKeyAccount, content: object) =>
      drive(async () => {
        await eventStore.add(await kind0(who, content, 2));
      }),
    press: {
      ...app.press,
      /** A letter, with or without Ctrl. */
      key: (letter: string, ctrl = false) =>
        drive(() => app.ui.mockInput.pressKey(letter, { ctrl })),
    },
    /** The styled spans of the row that shows `text`. */
    spansOf: (text: string) => {
      const lines = app.ui.captureSpans().lines;
      const row = lines.findIndex((line) =>
        line.spans
          .map((span) => span.text)
          .join("")
          .includes(text),
      );
      if (row === -1) throw new Error(`no row shows ${JSON.stringify(text)}`);
      return lines[row]!.spans;
    },
  };
}

export type Timeline = Awaited<ReturnType<typeof openTimeline>>;
