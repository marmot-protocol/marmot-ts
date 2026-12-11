import { afterEach, describe, expect, test } from "bun:test";
import { PrivateKeyAccount } from "applesauce-accounts/accounts";
import { EventStore } from "applesauce-core/event-store";
import type { NostrEvent } from "applesauce-core/helpers/event";
import { setSystemTime } from "bun:test";

import { fakeBackend } from "./__tests__/fake-backend.js";
import { MarmotController } from "./controller.js";

const HOUR = 60 * 60 * 1000;
const START = Date.UTC(2026, 0, 1, 12);
const [me, alice] = ["01", "02"].map((byte) =>
  PrivateKeyAccount.fromKey(byte.repeat(32)),
);
const ME = await me.signer.getPublicKey();
const ALICE = await alice.signer.getPublicKey();

/** Alice's kind 0 from `hours` before the start, saying she is `name`. */
const profile = async (hours: number, name: string): Promise<NostrEvent> =>
  alice.signer.signEvent({
    kind: 0,
    created_at: START / 1000 - hours * 3600,
    tags: [],
    content: JSON.stringify({ name }),
  });

afterEach(() => setSystemTime());

/** A real controller over fakes, holding `stored` profiles already. */
async function started(stored: NostrEvent[]) {
  setSystemTime(START);
  const eventStore = new EventStore();
  for (const event of stored) await eventStore.add(event);
  const backend = fakeBackend({ pubkey: ME, members: [ME, ALICE], eventStore });
  const controller = new MarmotController({
    client: backend.client,
    pool: backend.pool,
    directory: backend.directory,
    eventStore,
    profileLoader: backend.profileLoader,
    signer: me.signer,
    pubkey: ME,
    relays: [],
    clientId: "01".repeat(32),
    debug: false,
  });
  return { controller, eventStore, backend };
}

/** Waits until `condition` holds, which the loader's batching makes async. */
async function until(condition: () => boolean) {
  for (let i = 0; i < 500 && !condition(); i++) await Bun.sleep(2);
  expect(condition()).toBe(true);
}

describe("MarmotController.refreshProfiles", () => {
  test("leaves alone a profile that arrived less than an hour ago, and members without one", async () => {
    const { controller, backend } = await started([await profile(2, "Alice")]);

    controller.refreshProfiles([ALICE, ALICE]);

    expect(backend.requests).toEqual([]);
  });

  test("asks the relays again for a profile an hour old, and only for that one", async () => {
    const old = await profile(2, "Alice");
    const { controller, eventStore, backend } = await started([old]);
    const fresh = await profile(1, "Alice Cooper");
    backend.relays.set(ALICE, [fresh]);

    setSystemTime(START + HOUR);
    controller.refreshProfiles([ALICE]);
    await until(() => backend.requests.length === 1);

    expect(backend.requests).toEqual([[{ kinds: [0], authors: [ALICE] }]]);
    await until(() => eventStore.getReplaceable(0, ALICE)?.id === fresh.id);
    // The profile that just arrived is fresh: asking again changes nothing.
    controller.refreshProfiles([ALICE]);
    await Bun.sleep(10);
    expect(backend.requests).toHaveLength(1);
  });

  test("a relay handing back an older profile can't roll the name back", async () => {
    const old = await profile(2, "Alice");
    const { controller, eventStore, backend } = await started([old]);
    const fresh = await profile(1, "Alice Cooper");

    setSystemTime(START + HOUR);
    backend.relays.set(ALICE, [fresh]);
    controller.refreshProfiles([ALICE]);
    await until(() => backend.requests.length === 1);
    await until(() => eventStore.getReplaceable(0, ALICE)?.id === fresh.id);

    setSystemTime(START + 2 * HOUR);
    backend.relays.set(ALICE, [old]);
    controller.refreshProfiles([ALICE]);
    await until(() => backend.requests.length === 2);
    await Bun.sleep(10);

    expect(eventStore.getReplaceable(0, ALICE)?.id).toBe(fresh.id);
  });

  test("offline, nothing changes and the relays aren't asked again until the hour is up", async () => {
    const old = await profile(2, "Alice");
    const { controller, eventStore, backend } = await started([old]);

    backend.offline();
    setSystemTime(START + HOUR);
    controller.refreshProfiles([ALICE]);
    await until(() => backend.requests.length === 1);
    await Bun.sleep(10);
    expect(eventStore.getReplaceable(0, ALICE)?.id).toBe(old.id);

    controller.refreshProfiles([ALICE]);
    await Bun.sleep(10);
    expect(backend.requests).toHaveLength(1);

    setSystemTime(START + 2 * HOUR);
    controller.refreshProfiles([ALICE]);
    await until(() => backend.requests.length === 2);
  });

  test("does nothing once the controller has stopped", async () => {
    const { controller, backend } = await started([await profile(2, "Alice")]);
    controller.stop();

    setSystemTime(START + 2 * HOUR);
    controller.refreshProfiles([ALICE]);

    expect(backend.requests).toEqual([]);
  });
});
