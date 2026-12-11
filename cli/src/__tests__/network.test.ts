import { describe, expect, it, vi } from "vitest";
import type { NostrEvent } from "applesauce-core/helpers/event";

const subscriptions = vi.hoisted(() => [] as unknown[]);

vi.mock("applesauce-relay/pool", async () => {
  const { EMPTY } = await import("rxjs");
  return {
    RelayPool: class {
      subscription(_relays: string[], _filters: unknown, options: unknown) {
        subscriptions.push(options);
        return EMPTY;
      }
      relay(url: string) {
        return {
          publish: () =>
            url.includes("dead")
              ? new Promise(() => {}) // Never answers, like an unreachable relay.
              : Promise.resolve({ ok: true, from: url }),
        };
      }
      close() {}
    },
  };
});

const { CliNetwork } = await import("../network.js");

describe("CliNetwork.publish", () => {
  it("reports relays that have not answered when another acknowledges", async () => {
    const network = new CliNetwork([], {} as never);
    const live = "wss://live.example";
    const dead = "wss://dead.example";
    await expect(
      network.publish([dead, live], {} as NostrEvent),
    ).resolves.toEqual({
      [live]: { ok: true, from: live },
      [dead]: {
        ok: false,
        from: dead,
        uncertain: true,
        message: "no response yet",
      },
    });
  });
});

describe("CliNetwork.subscription", () => {
  it("resubscribes after a plain CLOSED with a delay", () => {
    const network = new CliNetwork([], {} as never);
    network.subscription(["wss://relay.example"], { kinds: [445] });
    expect(subscriptions.at(-1)).toMatchObject({
      onAuthRequired: expect.any(Function),
      resubscribe: { delay: 1000 },
    });
  });
});

describe("CliNetwork relay hints", () => {
  const pubkey = "ab".repeat(32);
  const hint = "wss://hint.example/";

  /** A network whose relays hold nothing, recording where each kind was asked. */
  function network() {
    const net = new CliNetwork(["wss://configured.example/"], {} as never);
    const asked = new Map<number, string[]>();
    vi.spyOn(net, "request").mockImplementation(async (relays, filters) => {
      for (const f of [filters].flat()) asked.set(f.kinds![0]!, relays);
      return [];
    });
    return { net, asked };
  }

  it("searches an account's hint relays for key packages without a relay list", async () => {
    const { net, asked } = network();
    net.addRelayHints(pubkey, [hint]);
    await net.getKeyPackages(pubkey);
    expect(asked.get(10002)).toContain(hint);
    expect(asked.get(30443)).toEqual([hint]);
  });

  it("sends the Welcome to the hint relays without an inbox list", async () => {
    const { net } = network();
    await expect(net.getUserInboxRelays(pubkey)).resolves.toEqual([]);
    net.addRelayHints(pubkey, [hint]);
    await expect(net.getUserInboxRelays(pubkey)).resolves.toEqual([hint]);
  });
});
