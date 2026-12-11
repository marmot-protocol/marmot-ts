import { testRender } from "@opentui/react/test-utils";
import { PrivateKeyAccount } from "applesauce-accounts/accounts";
import { EventStore } from "applesauce-core/event-store";
import type { NostrEvent } from "applesauce-core/helpers/event";
import {
  npubEncode,
  normalizeToPubkey,
} from "applesauce-core/helpers/pointers";
import { mock } from "bun:test";
import { act } from "react";

import type { MarmotGroup } from "@internet-privacy/marmot-ts/client";

import {
  ProfileSearch,
  type RankingClient,
  type RankingMethod,
} from "../../helpers/profile-search.js";
import { MarmotProvider } from "../../hooks/use-marmot.js";
import type {
  InviteCandidate,
  InviteCandidates,
  MarmotController,
  StatusLine,
} from "../../marmot/controller.js";
import { App } from "../App.js";

const GROUP = "7e".repeat(32);
export const SERVICE = "https://ranking.example.com";

/** A throwaway identity. Its key signs the kind 0 profiles tests give it. */
const person = (byte: string) => PrivateKeyAccount.fromKey(byte.repeat(32));

export const people = {
  me: person("01"),
  alice: person("02"),
  max: person("04"),
  gigi: person("05"),
  bob1: person("06"),
  bob2: person("07"),
};

export const GLOBAL: RankingMethod = {
  id: "global",
  name: "Global PageRank",
  description: "Ranks the whole network.",
  pov: false,
};
export const WEB_OF_TRUST: RankingMethod = {
  id: "wot",
  name: "Web of Trust",
  description: "Ranks from your point of view.",
  pov: true,
};

export type RankingCall = {
  client: string;
  query: string;
  algorithm?: string;
  pov?: string;
};

/**
 * A stand-in for the ranking service. It answers searches from a table and
 * publishes two methods, or refuses every request. No request leaves the
 * process.
 */
export function rankingService(
  options: {
    results?: Record<string, string[]>;
    unreachable?: boolean;
  } = {},
) {
  const calls: RankingCall[] = [];
  const createClient = (provider: string): RankingClient => ({
    provider,
    discover: async () => {
      if (options.unreachable) throw new Error("connection refused");
      return { "/search/pubkeys": [GLOBAL, WEB_OF_TRUST] };
    },
    userSearch: async (query, _limit, requestOptions = {}) => {
      calls.push({ client: provider, query, ...requestOptions });
      if (options.unreachable) throw new Error("connection refused");
      return (options.results?.[query] ?? []).map((pubkey, rank) => ({
        pubkey,
        rank,
      }));
    },
  });
  return { calls, createClient };
}

const keyPackage = (pubkey: string): InviteCandidate => ({
  id: `key-package-${pubkey.slice(0, 4)}`,
  event: {
    id: `key-package-${pubkey.slice(0, 4)}`,
    pubkey,
    kind: 1188,
    created_at: 1,
    tags: [],
    content: "",
    sig: "",
  } as NostrEvent,
  createdAt: 1,
  deviceId: null,
  client: null,
  refHex: null,
  cipherSuite: "0x0001",
  invitable: true,
  alreadyMember: false,
  reasons: [],
});

/** A kind 0 for `who`, signed by them, that says `content`. */
export function kind0(who: PrivateKeyAccount, content: object, at = 1) {
  return who.signer.signEvent({
    kind: 0,
    created_at: at,
    tags: [],
    content: JSON.stringify(content),
  });
}

/** Puts kind 0 profiles, signed by their owners, into an app's event store. */
export async function storeProfiles(
  eventStore: EventStore,
  profiles: { who: PrivateKeyAccount; content: object }[],
): Promise<void> {
  for (const { who, content } of profiles) {
    await eventStore.add(await kind0(who, content));
  }
}

/** The real app over a controller whose only wiring is to fakes. */
export async function launch(options: {
  search: ProfileSearch;
  /** Kind 0 profiles, signed by their owners, in the app's event store. */
  profiles?: { who: PrivateKeyAccount; content: object }[];
  /** Members of the chat. The first is the signed-in account, and its admin. */
  members?: PrivateKeyAccount[];
}) {
  const eventStore = new EventStore();
  await storeProfiles(eventStore, options.profiles ?? []);
  const members = options.members ?? [people.me, people.alice];
  const [me, ...others] = await Promise.all(
    members.map((who) => who.signer.getPublicKey()),
  );
  const group = {
    idStr: GROUP,
    status: "active",
    groupData: { name: "Friends", adminPubkeys: [me] },
    info: { members: { pubkeys: [me, ...others] } },
    state: { ratchetTree: [] },
  } as unknown as MarmotGroup;

  let status: StatusLine[] = [];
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
    messages: {},
    pagination: {},
    status,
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
  // A NIP-05 identifier names bob1, as the app's directory would resolve it.
  const nip05 = await people.bob1.signer.getPublicKey();
  const lookup = mock(async (target: string): Promise<InviteCandidates> => {
    const pubkey = normalizeToPubkey(target) ?? nip05;
    return {
      pubkey,
      npub: npubEncode(pubkey),
      groupId: GROUP,
      groupName: "Friends",
      candidates: [keyPackage(pubkey)],
    };
  });
  const invite = mock(async () => {});
  const send = mock(async () => {});
  const refresh = mock((_pubkeys: readonly string[]) => {});
  const controller = {
    start: async () => {},
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    eventStore,
    profileSearch: options.search,
    async *watchInvites() {
      yield [];
    },
    loadInviteCandidates: lookup,
    inviteKeyPackages: invite,
    sendText: send,
    refreshProfiles: refresh,
    log: (text: string, level: StatusLine["level"] = "info") => {
      status = [
        ...status,
        { id: status.length + 1, level, text, at: Date.now() },
      ];
      snapshot = { ...snapshot, status };
      for (const listener of listeners) listener();
    },
    logError: (error: unknown) => controller.log(String(error), "error"),
  } as unknown as MarmotController;

  return {
    ...(await mount(controller)),
    lookup,
    invite,
    send,
    refresh,
  };
}

/**
 * The real app over a real controller, with ways to drive it as a user would.
 * The app opens on whatever chat the controller has active.
 */
export async function mount(controller: MarmotController) {
  const ui = await testRender(
    <MarmotProvider controller={controller}>
      <App onQuit={() => {}} />
    </MarmotProvider>,
    { width: 140, height: 40 },
  );

  // React warns whenever the app updates from its own async work (a search
  // answering, a profile arriving), which no act() here can wrap. Those
  // warnings say nothing about these tests, so they are dropped while the app
  // is open.
  const fail = console.error;
  console.error = (...args: unknown[]) => {
    if (
      typeof args[0] === "string" &&
      args[0].includes("not wrapped in act(")
    ) {
      return;
    }
    fail(...args);
  };

  /** Do something a user would, then let React and the renderer settle. */
  const drive = async (action: () => void | Promise<void>) => {
    await act(async () => {
      await action();
    });
    await act(async () => {
      await ui.flush();
    });
  };
  const press = {
    enter: () => drive(() => ui.mockInput.pressEnter()),
    tab: () => drive(() => ui.mockInput.pressTab()),
    // A lone Esc is held back for a moment to tell it from an escape sequence.
    escape: () =>
      drive(async () => {
        ui.mockInput.pressEscape();
        await Bun.sleep(50);
      }),
    down: () => drive(() => ui.mockInput.pressArrow("down")),
    up: () => drive(() => ui.mockInput.pressArrow("up")),
    backspace: async (times = 1) => {
      for (let i = 0; i < times; i++) {
        await drive(() => ui.mockInput.pressBackspace());
      }
    },
  };

  // The app opens on the chat list; Tab moves to the message box.
  await press.tab();
  return {
    ui,
    press,
    type: (text: string) => drive(() => ui.mockInput.typeText(text)),
    /** The screen, once it shows `text`. */
    see: async (text: string) => {
      let frame = "";
      await act(async () => {
        frame = await ui.waitForFrame((screen) => screen.includes(text));
      });
      return frame;
    },
    frame: () => ui.captureCharFrame(),
    close: async () => {
      await ui.dispose();
      console.error = fail;
    },
  };
}

export type TestApp = Awaited<ReturnType<typeof launch>>;

/** The app and its controls, without the fakes `launch` wires up. */
export type MountedApp = Awaited<ReturnType<typeof mount>>;
