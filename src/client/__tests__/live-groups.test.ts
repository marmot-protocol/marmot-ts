import type { NostrEvent } from "applesauce-core/helpers/event";
import type { Filter } from "applesauce-core/helpers/filter";
import { bytesToHex } from "@noble/hashes/utils.js";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { memoryDatabase } from "../../__tests__/helpers/database.js";
import { MockNetwork } from "../../__tests__/helpers/mock-network.js";
import { testAccount } from "../../__tests__/helpers/test-accounts.js";
import {
  ADDRESSABLE_KEY_PACKAGE_KIND,
  GROUP_EVENT_KIND,
} from "../../core/protocol.js";
import {
  createApplicationMessageIntent,
  createChatRumor,
  Proposals,
} from "../group/index.js";
import { GroupsManager } from "../groups-manager.js";
import { MarmotClient } from "../marmot-client.js";
import type {
  Observer,
  PublishResponse,
  Subscribable,
} from "../nostr-interface.js";

const R1 = "wss://one.test";
const R2 = "wss://two.test";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

/**
 * A MockNetwork that keeps group events per relay: a group event is only
 * returned by, and delivered to subscriptions on, the relays it was published
 * to. Records which relays each live subscription watches.
 */
class RelayNetwork extends MockNetwork {
  readonly stored = new Map<string, NostrEvent[]>();
  readonly live: {
    relays: string[];
    observer: Partial<Observer<NostrEvent>>;
    open: boolean;
  }[] = [];

  override async publish(
    relays: string[],
    event: NostrEvent,
  ): Promise<Record<string, PublishResponse>> {
    if (event.kind !== GROUP_EVENT_KIND) return super.publish(relays, event);
    const result: Record<string, PublishResponse> = {};
    for (const relay of relays) {
      this.stored.set(relay, [...(this.stored.get(relay) ?? []), event]);
      result[relay] = { from: relay, ok: true };
    }
    for (const sub of this.live)
      if (sub.open && sub.relays.some((relay) => relays.includes(relay)))
        sub.observer.next?.(event);
    return result;
  }

  override async request(relays: string[], filters: Filter | Filter[]) {
    const filter = (Array.isArray(filters) ? filters[0] : filters)!;
    if (!filter.kinds?.includes(GROUP_EVENT_KIND))
      return super.request(relays, filters);
    const h = filter["#h"];
    const events = new Map<string, NostrEvent>();
    for (const relay of relays)
      for (const event of this.stored.get(relay) ?? [])
        if (event.tags.some((tag) => tag[0] === "h" && h?.includes(tag[1]!)))
          events.set(event.id, event);
    return [...events.values()];
  }

  override subscription(
    relays: string[],
    filters: Filter | Filter[],
  ): Subscribable<NostrEvent> {
    const filter = (Array.isArray(filters) ? filters[0] : filters)!;
    if (!filter.kinds?.includes(GROUP_EVENT_KIND))
      return super.subscription(relays, filters);
    const h = filter["#h"];
    return {
      subscribe: (observer) => {
        const entry = {
          relays,
          open: true,
          observer: {
            next: (event: NostrEvent) => {
              if (
                event.tags.some((tag) => tag[0] === "h" && h?.includes(tag[1]!))
              )
                observer.next?.(event);
            },
          },
        };
        this.live.push(entry);
        return { unsubscribe: () => void (entry.open = false) };
      },
    };
  }

  /** The relays of every live subscription still open. */
  openRoutes(): string[][] {
    return this.live.filter((sub) => sub.open).map((sub) => sub.relays);
  }
}

async function single() {
  const network = new RelayNetwork([R1]);
  const manager = new GroupsManager({
    database: memoryDatabase(),
    signer: testAccount(0).signer,
    network,
  });
  onTestFinished(() => manager.dispose());
  const group = await manager.create("Live", { relays: [R1] });
  const changes = vi.fn();
  manager.on("liveChanged", (id, live) =>
    changes(bytesToHex(id) === group.idStr, live),
  );
  const requests = vi.spyOn(network, "request");
  return { network, manager, group, changes, requests };
}

/** An admin (a) and a member (b) of one group on relay R1. */
async function twoMembers() {
  const network = new RelayNetwork([R1]);
  const a = new MarmotClient({
    database: memoryDatabase(),
    network,
    signer: testAccount(1).signer,
    clientId: "aa".repeat(32),
  });
  const b = new MarmotClient({
    database: memoryDatabase(),
    network,
    signer: testAccount(2).signer,
    clientId: "bb".repeat(32),
  });
  onTestFinished(() => {
    a.dispose();
    b.dispose();
  });
  const groupA = await a.groups.create("Route", {
    relays: [R1],
    adminPubkeys: [testAccount(1).pubkey],
  });
  const start = network.events.length;
  await b.keyPackages.create({ relays: [R1] });
  const key = network.events
    .slice(start)
    .find((event) => event.kind === ADDRESSABLE_KEY_PACKAGE_KIND)!;
  await a.groups.invite(groupA.id, key);
  const wrap = network.events
    .slice(start)
    .find((event) => event.kind === 1059)!;
  await b.invites.ingestEvent(wrap);
  const welcomeRumor = await b.invites.decryptGiftWrap(wrap.id);
  const { group: groupB } = await b.joinGroupFromWelcome({
    welcomeRumor: welcomeRumor!,
  });
  return { network, a, b, groupA, groupB };
}

describe("GroupsManager live state", () => {
  it("connect is idempotent: one backfill and one subscription", async () => {
    const { network, manager, group, changes, requests } = await single();
    expect(manager.isLive(group.id)).toBe(false);

    await Promise.all([manager.connect(group.id), manager.connect(group.id)]);
    const backfills = requests.mock.calls.length;
    await manager.connect(group.idStr);

    expect(manager.isLive(group.id)).toBe(true);
    expect(manager.live).toEqual([group]);
    expect(network.openRoutes()).toEqual([[R1]]);
    expect(network.live).toHaveLength(1);
    expect(requests.mock.calls.length).toBe(backfills);
    expect(changes.mock.calls).toEqual([[true, true]]);
  });

  it("disconnect is idempotent", async () => {
    const { network, manager, group, changes } = await single();
    manager.disconnect(group.id);
    expect(changes).not.toHaveBeenCalled();

    await manager.connect(group.id);
    manager.disconnect(group.id);
    manager.disconnect(group.id);

    expect(manager.isLive(group.id)).toBe(false);
    expect(manager.live).toEqual([]);
    expect(network.openRoutes()).toEqual([]);
    expect(changes.mock.calls).toEqual([
      [true, true],
      [true, false],
    ]);
  });

  it("a disconnect during the backfill leaves nothing live", async () => {
    const { network, manager, group, requests } = await single();
    const entered = deferred();
    const release = deferred<NostrEvent[]>();
    requests.mockImplementation(() => {
      entered.resolve();
      return release.promise;
    });
    const ingest = vi.spyOn(group, "ingest");

    const connecting = manager.connect(group.id);
    await entered.promise;
    manager.disconnect(group.id);
    await connecting;
    release.resolve([]);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(manager.isLive(group.id)).toBe(false);
    expect(network.live).toHaveLength(0);
    expect(ingest).not.toHaveBeenCalled();
  });

  it("concurrent connects share one connection, also across a disconnect", async () => {
    const { network, manager, group, requests } = await single();
    const release = deferred<NostrEvent[]>();
    const original = RelayNetwork.prototype.request.bind(network);
    let first = true;
    requests.mockImplementation((relays, filters) => {
      if (!first) return original(relays, filters);
      first = false;
      return release.promise;
    });

    const one = manager.connect(group.id);
    const two = manager.connect(group.id);
    manager.disconnect(group.id);
    const three = manager.connect(group.id);
    release.resolve([]);
    await Promise.all([one, two, three]);

    expect(manager.isLive(group.id)).toBe(true);
    expect(network.openRoutes()).toEqual([[R1]]);
  });

  it("connectAll connects groups created later until disconnectAll", async () => {
    const { manager, group } = await single();
    manager.connectAll();
    manager.connectAll();
    expect(manager.isLive(group.id)).toBe(true);

    const later = await manager.create("Later", { relays: [R1] });
    expect(manager.isLive(later.id)).toBe(true);

    manager.disconnectAll();
    expect(manager.live).toEqual([]);
    const after = await manager.create("After", { relays: [R1] });
    expect(manager.isLive(after.id)).toBe(false);
  });

  it("an unloaded group stops being live", async () => {
    const { network, manager, group, changes } = await single();
    await manager.connect(group.id);
    await manager.unload(group.id);
    expect(manager.isLive(group.id)).toBe(false);
    expect(network.openRoutes()).toEqual([]);
    expect(changes.mock.calls.at(-1)).toEqual([true, false]);
  });

  it("a removed group stops being live and does not reconnect", async () => {
    const { a, b, groupA, groupB } = await twoMembers();
    await b.groups.connect(groupB.id);
    expect(b.groups.isLive(groupB.id)).toBe(true);

    await a.groups.commit(groupA.id, {
      extraProposals: [Proposals.proposeRemoveUser(testAccount(2).pubkey)],
    });
    await vi.waitFor(() => expect(groupB.status).toBe("removed"));
    // `status` turns as soon as the session sees the removal; the live state
    // ends on the group's `removed` event, which follows.
    await vi.waitFor(() => expect(b.groups.isLive(groupB.id)).toBe(false));

    await b.groups.connect(groupB.id);
    expect(b.groups.isLive(groupB.id)).toBe(false);
  });

  it.each(["relays", "routing id"] as const)(
    "follows a %s change made by a commit",
    async (change) => {
      const { network, a, b, groupA, groupB } = await twoMembers();
      await b.groups.connect(groupB.id);
      expect(network.openRoutes()).toEqual([[R1]]);

      await a.groups.commit(groupA.id, {
        extraProposals: [
          Proposals.proposeUpdateMetadata(
            change === "relays"
              ? { relays: [R2] }
              : { nostrGroupId: crypto.getRandomValues(new Uint8Array(32)) },
          ),
        ],
      });
      await vi.waitFor(() =>
        expect(groupB.state.groupContext.epoch).toBe(
          groupA.state.groupContext.epoch,
        ),
      );
      const route = change === "relays" ? [R2] : [R1];
      await vi.waitFor(() => expect(network.openRoutes()).toEqual([route]));
      expect(b.groups.isLive(groupB.id)).toBe(true);

      // An event published only on the new route reaches the member.
      const rumor = createChatRumor({
        pubkey: testAccount(1).pubkey,
        content: "on the new route",
      });
      // One resubscription, after the old route closed.
      expect(network.live).toHaveLength(2);
      const onR1 = network.stored.get(R1)!.length;
      await a.groups.send(groupA.id, createApplicationMessageIntent(rumor));
      if (change === "relays")
        expect(network.stored.get(R1)).toHaveLength(onR1);
      await vi.waitFor(async () =>
        expect(await groupB.store.getTimeline({ ids: [rumor.id] })).toEqual([
          rumor,
        ]),
      );
      // An unrelated commit rebuilds nothing.
      await a.groups.commit(groupA.id, {
        extraProposals: [Proposals.proposeUpdateMetadata({ name: "Renamed" })],
      });
      await vi.waitFor(() => expect(groupB.groupData?.name).toBe("Renamed"));
      expect(network.live).toHaveLength(2);
    },
  );
});
