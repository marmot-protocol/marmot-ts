import type { NostrEvent } from "applesauce-core/helpers/event";
import type { Filter } from "applesauce-core/helpers/filter";
import { afterEach, describe, expect, it, vi } from "vitest";

import { memoryDatabase } from "../../__tests__/helpers/database.js";
import { MockNetwork } from "../../__tests__/helpers/mock-network.js";
import { testAccount } from "../../__tests__/helpers/test-accounts.js";
import { GroupsManager } from "../groups-manager.js";
import type { Observer, Subscribable } from "../nostr-interface.js";
import type { DisbandTombstone } from "../../engine/disband-tombstone.js";

const RELAY = "wss://relay.test";
/** Longer than the groups manager's restart delay. */
const RESTART_WAIT_MS = 10_000;

/**
 * A MockNetwork whose live subscriptions deliver only new publishes (history
 * comes from `request`, i.e. the backfill), and whose transport can end each
 * subscription by erroring or completing it.
 */
class EndingNetwork extends MockNetwork {
  readonly live: {
    filter: Filter;
    observer: Partial<Observer<NostrEvent>>;
    ended: boolean;
  }[] = [];
  requests = 0;
  #waiters: (() => void)[] = [];

  override async request(relays: string[], filters: Filter | Filter[]) {
    this.requests++;
    return super.request(relays, filters);
  }

  override subscription(
    _relays: string[],
    filters: Filter | Filter[],
  ): Subscribable<NostrEvent> {
    const filter = (Array.isArray(filters) ? filters[0] : filters)!;
    return {
      subscribe: (observer) => {
        const entry = { filter, observer, ended: false };
        this.live.push(entry);
        for (const resolve of this.#waiters.splice(0)) resolve();
        return { unsubscribe: () => void (entry.ended = true) };
      },
    };
  }

  override async publish(relays: string[], event: NostrEvent) {
    const result = await super.publish(relays, event);
    for (const entry of this.live)
      if (!entry.ended && event.tags.some((t) => t[0] === "h"))
        entry.observer.next?.(event);
    return result;
  }

  /** The transport ends the newest subscription. */
  end(kind: "error" | "complete") {
    const entry = this.live.at(-1)!;
    entry.ended = true;
    if (kind === "error") entry.observer.error?.(new Error("relay closed"));
    else entry.observer.complete?.();
  }

  /** Resolves once the next live subscription opens. */
  nextSubscription(): Promise<void> {
    return new Promise((resolve) => this.#waiters.push(resolve));
  }
}

async function connected() {
  const network = new EndingNetwork([RELAY]);
  const manager = new GroupsManager({
    database: memoryDatabase(),
    signer: testAccount(0).signer,
    network,
  });
  const group = await manager.create("Restart", { relays: [RELAY] });
  await manager.connect(group.id);
  expect(network.live).toHaveLength(1);
  const ended = vi.fn();
  manager.on("subscriptionEnded", ended);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const disconnect = () => manager.disconnect(group.id);
  return { network, manager, group, disconnect, ended };
}

/** Sends a message while no live subscription is open. */
async function sendInGap(
  manager: GroupsManager,
  group: { id: Uint8Array },
  network: EndingNetwork,
) {
  await manager.send(group.id, {
    kind: "applicationMessage",
    payload: new TextEncoder().encode("in the gap"),
  });
  return network.events.at(-1)!;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("GroupsManager live subscription restart", () => {
  it.each(["error", "complete"] as const)(
    "backfills and resubscribes after the subscription %ss",
    async (kind) => {
      const { network, manager, group, disconnect, ended } = await connected();
      const ingest = vi.spyOn(group, "ingest");

      network.end(kind);
      expect(ended).toHaveBeenCalledTimes(1);
      if (kind === "error")
        expect(ended.mock.calls[0]![1]).toBeInstanceOf(Error);
      else expect(ended.mock.calls[0]![1]).toBeUndefined();

      const gap = await sendInGap(manager, group, network);
      const requests = network.requests;
      const reopened = network.nextSubscription();
      await vi.advanceTimersByTimeAsync(RESTART_WAIT_MS);
      await reopened;

      expect(network.live).toHaveLength(2);
      expect(network.requests).toBeGreaterThan(requests);
      const ingested = ingest.mock.calls.flatMap(([events]) =>
        (events as NostrEvent[]).map((event) => event.id),
      );
      expect(ingested).toContain(gap.id);
      // The new subscription overlaps the backfill by the slack window.
      expect(network.live[1]!.filter.since).toBeLessThanOrEqual(gap.created_at);

      disconnect();
      expect(network.live[1]!.ended).toBe(true);
    },
  );

  it("re-ingests an event whose live ingest failed", async () => {
    const { network, manager, group, disconnect } = await connected();
    const original = group.ingest.bind(group);
    const calls: string[][] = [];
    let fail = true;
    vi.spyOn(group, "ingest").mockImplementation((events, options) => {
      calls.push(events.map((event) => event.id));
      if (fail) {
        fail = false;
        return (async function* () {
          throw new Error("transient storage failure");
        })();
      }
      return original(events, options);
    });

    // Delivered live while the first ingest fails.
    const message = await sendInGap(manager, group, network);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual([[message.id]]);

    // The restart backfill fetches it again and ingests it this time.
    const reopened = network.nextSubscription();
    network.end("complete");
    await vi.advanceTimersByTimeAsync(RESTART_WAIT_MS);
    await reopened;
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.flat().filter((id) => id === message.id)).toHaveLength(2);
    disconnect();
  });

  it("does not restart after the group is disconnected", async () => {
    const { network, disconnect, ended } = await connected();
    disconnect();
    network.end("error");
    await vi.advanceTimersByTimeAsync(RESTART_WAIT_MS);
    expect(ended).not.toHaveBeenCalled();
    expect(network.live).toHaveLength(1);
  });

  it("cancels a pending restart when the group is disconnected", async () => {
    const { network, disconnect, ended } = await connected();
    network.end("complete");
    expect(ended).toHaveBeenCalledTimes(1);
    disconnect();
    await vi.advanceTimersByTimeAsync(RESTART_WAIT_MS);
    expect(network.live).toHaveLength(1);
  });

  it("cancels a pending restart when the manager is disposed", async () => {
    const { network, manager } = await connected();
    network.end("error");
    manager.dispose();
    await vi.advanceTimersByTimeAsync(RESTART_WAIT_MS);
    expect(network.live).toHaveLength(1);
  });

  it("does not restart a disbanded group", async () => {
    const { network, manager, group, ended } = await connected();
    vi.spyOn(group.session, "terminalTombstone", "get").mockReturnValue(
      {} as DisbandTombstone,
    );
    network.end("error");
    await vi.advanceTimersByTimeAsync(RESTART_WAIT_MS);
    expect(ended).not.toHaveBeenCalled();
    expect(network.live).toHaveLength(1);
    expect(manager.isLive(group.id)).toBe(false);
  });

  it("drops a pending restart once the group is disbanded", async () => {
    const { network, manager, group, ended } = await connected();
    network.end("complete");
    expect(ended).toHaveBeenCalledTimes(1);
    vi.spyOn(group.session, "terminalTombstone", "get").mockReturnValue(
      {} as DisbandTombstone,
    );
    await vi.advanceTimersByTimeAsync(RESTART_WAIT_MS);
    expect(network.live).toHaveLength(1);
    expect(manager.isLive(group.id)).toBe(false);
  });

  it("keeps one pending restart when the route ends repeatedly", async () => {
    const { network, disconnect, ended } = await connected();
    const first = network.live[0]!.observer;
    first.error?.(new Error("relay closed"));
    first.complete?.();
    first.error?.(new Error("again"));
    expect(ended).toHaveBeenCalledTimes(1);

    const reopened = network.nextSubscription();
    await vi.advanceTimersByTimeAsync(RESTART_WAIT_MS);
    await reopened;
    await vi.advanceTimersByTimeAsync(RESTART_WAIT_MS);
    expect(network.live).toHaveLength(2);

    // The new route restarts again when it ends.
    network.end("error");
    expect(ended).toHaveBeenCalledTimes(2);
    disconnect();
  });
});
