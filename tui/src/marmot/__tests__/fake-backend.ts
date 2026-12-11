import { of, Observable, Subject, throwError } from "rxjs";
import { createAddressLoader } from "applesauce-loaders/loaders";
import type { AddressPointerLoader } from "applesauce-loaders/loaders";
import type { EventStore } from "applesauce-core/event-store";
import type { NostrEvent } from "applesauce-core/helpers/event";
import type { Filter } from "applesauce-core/helpers/filter";
import type {
  MarmotClient,
  MarmotGroup,
} from "@internet-privacy/marmot-ts/client";

import type { Directory } from "../../helpers/discovery.js";
import type { RelayPool } from "../../helpers/relay-pool.js";

const GROUP = "7e".repeat(32);

/** What a {@link fakeBackend} hands back, besides the fakes themselves. */
export interface Backend {
  group: MarmotGroup;
  client: MarmotClient;
  pool: RelayPool;
  directory: Directory;
  profileLoader: AddressPointerLoader;
  /** Chat rumors the app handed the client to send, as it serialized them. */
  sent: Uint8Array[];
  /** Every filter the app asked the relays for, one entry per request. */
  requests: Filter[][];
  /** Every NIP-05 identifier the app tried to resolve. */
  identities: string[];
  /** How many group changes the app committed. */
  commits: () => number;
  /** What the relays answer with, by the pubkey the events belong to. */
  relays: Map<string, NostrEvent[]>;
  /** Cuts the app off from the relays: requests fail from then on. */
  offline: () => void;
}

/**
 * A group, client, network, directory and profile loader for a real
 * {@link MarmotController}. Nothing reaches a relay: requests are answered
 * from `relays` and recorded, sends and commits are counted, and the account's
 * own relay lists and key packages are ready without any round trip.
 */
export function fakeBackend(options: {
  /** The signed-in account. */
  pubkey: string;
  /** Members of the chat. */
  members: readonly string[];
  /** The store fetched profiles are saved to. */
  eventStore: EventStore;
}): Backend {
  const relays = new Map<string, NostrEvent[]>();
  const sent: Uint8Array[] = [];
  const requests: Filter[][] = [];
  const identities: string[] = [];
  let commits = 0;
  let disconnected = false;

  const request = (
    _relays: string[],
    filters: Filter | Filter[],
  ): Observable<NostrEvent> => {
    const list = Array.isArray(filters) ? filters : [filters];
    requests.push(list);
    if (disconnected) return throwError(() => new Error("relays unreachable"));
    const events = [...relays.values()]
      .flat()
      .filter((event) =>
        list.some(
          (filter) =>
            (!filter.kinds || filter.kinds.includes(event.kind)) &&
            (!filter.authors || filter.authors.includes(event.pubkey)),
        ),
      );
    return of(...events);
  };

  const group = {
    idStr: GROUP,
    status: "active",
    relays: [],
    signer: { getPublicKey: async () => options.pubkey },
    store: { timeline: () => of([]), remove$: new Subject<never>() },
    retryPendingPublication: async () => {},
    info: { members: { pubkeys: [...options.members] } },
    groupData: { name: "Friends", adminPubkeys: [options.pubkey] },
    state: { ratchetTree: [] },
  } as unknown as MarmotGroup;

  const client = {
    keyPackages: {
      list: async () => [],
      create: async () => ({ keyPackageRef: new Uint8Array(32) }),
      remove: async () => {},
    },
    groups: {
      loadAll: async () => [group],
      on: () => {},
      connectAll: () => {},
      disconnectAll: () => {},
      send: async (_groupId: string, intent: { payload: Uint8Array }) => {
        sent.push(intent.payload);
        return {};
      },
      watch: async function* () {
        yield [group];
      },
      commit: async () => {
        commits++;
      },
    },
    invites: { listen: async () => ({ unsubscribe() {} }) },
    watchInvites: async function* () {
      yield [];
    },
  } as unknown as MarmotClient;

  const pool = {
    relayCount: 0,
    request,
    publish: async () => ({}),
    subscription: () => ({ subscribe: () => ({ unsubscribe() {} }) }),
    close: () => {},
  } as unknown as RelayPool;

  const directory = {
    outboxes: async () => ["wss://outbox.example"],
    inboxes: async () => ["wss://outbox.example"],
    welcomeInboxes: async () => ["wss://inbox.example"],
    profile: async () => undefined,
    resolveNip05: async (identifier: string) => {
      identities.push(identifier);
      throw new Error(`no such identity: ${identifier}`);
    },
    close: () => {},
  } as unknown as Directory;

  // The real address loader, over the fake relays: what it fetches lands in
  // the store, as it would in the app.
  const profileLoader = createAddressLoader(
    { request },
    {
      eventStore: options.eventStore,
      extraRelays: ["wss://relay.example"],
      bufferTime: 1,
    },
  );

  return {
    group,
    client,
    pool,
    directory,
    profileLoader,
    sent,
    requests,
    identities,
    commits: () => commits,
    relays,
    offline: () => {
      disconnected = true;
    },
  };
}
