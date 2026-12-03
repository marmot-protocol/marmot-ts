import { PrivateKeyAccount } from "applesauce-accounts/accounts";
import { describe, expect, it, vi } from "vitest";
import { MockNetwork } from "../../__tests__/helpers/mock-network.js";
import { memoryDatabase } from "../../__tests__/helpers/database.js";
import {
  KeyPackageManager,
  MissingSlotIdentifierError,
} from "../key-package-manager.js";
import type { PublishResponse } from "../nostr-interface.js";

const SLOT = "ab".repeat(32);
const OTHER_SLOT = "cd".repeat(32);
const TARGET = "wss://relay.test/";
const OPTIONS = { identifier: SLOT, relays: [TARGET] };

function fixture(clientId: string | undefined = SLOT) {
  const network = new MockNetwork();
  const storage = memoryDatabase().account;
  const signer = PrivateKeyAccount.generateNew().signer;
  const manager = new KeyPackageManager({
    database: storage,
    signer,
    network,
    clientId,
  });
  return { manager, network, storage, signer };
}

describe("KeyPackage relay acknowledgements", () => {
  const failures: [string, Record<string, PublishResponse>][] = [
    [
      "rejection",
      { [TARGET]: { from: TARGET, ok: false, message: "blocked" } },
    ],
    ["empty response", {}],
    [
      "unrelated acceptance",
      { "wss://other.test/": { from: "wss://other.test/", ok: true } },
    ],
    [
      "uncertain outcome",
      { [TARGET]: { from: TARGET, ok: false, uncertain: true } },
    ],
  ];

  for (const [name, responses] of failures) {
    it(`does not record publication on ${name}`, async () => {
      const { manager, network } = fixture();
      vi.spyOn(network, "publish").mockResolvedValue(responses);
      await expect(manager.create(OPTIONS)).rejects.toMatchObject({
        name: "KeyPackagePublishError",
        responses,
        relays: [TARGET],
        event: { kind: 30443 },
      });
      const [entry] = await manager.list();
      expect(entry.published ?? []).toEqual([]);
      expect(await manager.getPrivateKey(entry.keyPackageRef)).not.toBeNull();
    });

    for (const operation of ["purge", "rotate"] as const) {
      it(`preserves the old bundle on ${operation} ${name}`, async () => {
        const { manager, network, storage, signer } = fixture();
        const old = await manager.create(OPTIONS);
        const before = await manager.get(old.keyPackageRef);
        vi.spyOn(network, "publish").mockResolvedValue(responses);
        await expect(
          manager[operation](old.keyPackageRef),
        ).rejects.toMatchObject({
          name: "KeyPackagePublishError",
          responses,
        });
        const restarted = new KeyPackageManager({
          database: storage,
          signer,
          network,
          clientId: SLOT,
        });
        expect(await restarted.get(old.keyPackageRef)).toEqual(before);
        expect(await restarted.getPrivateKey(old.keyPackageRef)).not.toBeNull();
      });
    }
  }

  it("accepts a requested relay even when another target rejects", async () => {
    const { manager, network } = fixture();
    vi.spyOn(network, "publish").mockResolvedValue({
      [TARGET]: { from: TARGET, ok: true },
      "wss://other.test/": { from: "wss://other.test/", ok: false },
    });
    const pkg = await manager.create({
      ...OPTIONS,
      relays: [TARGET, "wss://other.test/"],
    });
    expect((await manager.get(pkg.keyPackageRef))?.published).toHaveLength(1);
  });

  it("preserves the old bundle when replacement transport throws", async () => {
    const { manager, network } = fixture();
    const old = await manager.create(OPTIONS);
    const error = new Error("offline");
    vi.spyOn(network, "publish").mockRejectedValue(error);
    await expect(manager.rotate(old.keyPackageRef)).rejects.toBe(error);
    expect(await manager.getPrivateKey(old.keyPackageRef)).not.toBeNull();
  });

  it("can retry a rejected deletion without losing the old bundle", async () => {
    const { manager, network } = fixture();
    const old = await manager.create(OPTIONS);
    vi.spyOn(network, "publish").mockResolvedValueOnce({});
    await expect(manager.purge(old.keyPackageRef)).rejects.toThrow();
    await manager.purge(old.keyPackageRef);
    expect(await manager.get(old.keyPackageRef)).toBeNull();
  });
});

describe("ensurePublished slot isolation", () => {
  it.each([true, false])(
    "uses the requested slot (explicit: %s)",
    async (explicit) => {
      const { manager, network } = fixture();
      const other = await manager.create({
        ...OPTIONS,
        identifier: OTHER_SLOT,
      });
      const ensured = await manager.ensurePublished(
        explicit ? OPTIONS : { relays: [TARGET] },
      );
      expect(ensured.identifier).toBe(SLOT);
      expect(ensured.keyPackageRef).not.toEqual(other.keyPackageRef);
      expect(await manager.getPrivateKey(other.keyPackageRef)).not.toBeNull();
      const count = network.events.length;
      expect((await manager.ensurePublished(OPTIONS)).keyPackageRef).toEqual(
        ensured.keyPackageRef,
      );
      expect(network.events).toHaveLength(count);
    },
  );

  it("lets the explicit slot override the manager default", async () => {
    const { manager } = fixture();
    await manager.create(OPTIONS);
    expect(
      (await manager.ensurePublished({ ...OPTIONS, identifier: OTHER_SLOT }))
        .identifier,
    ).toBe(OTHER_SLOT);
  });

  it("does not infer a missing device identity from another stored slot", async () => {
    const { manager, storage, signer, network } = fixture();
    await manager.create(OPTIONS);
    const unconfigured = new KeyPackageManager({
      database: storage,
      signer,
      network,
    });
    await expect(
      unconfigured.ensurePublished({ relays: [TARGET] }),
    ).rejects.toBeInstanceOf(MissingSlotIdentifierError);
  });
});

describe("ensurePublished relay coverage", () => {
  const SECOND = "wss://second.test/";
  it("retries an unacknowledged bundle across a restart without losing its private material", async () => {
    const { manager, network, storage, signer } = fixture();
    const publish = vi.spyOn(network, "publish").mockResolvedValueOnce({});
    await expect(manager.ensurePublished(OPTIONS)).rejects.toMatchObject({
      name: "KeyPackagePublishError",
    });
    const [pending] = await manager.list();
    const restarted = new KeyPackageManager({
      database: storage,
      signer,
      network,
      clientId: SLOT,
    });
    const confirmed = await restarted.ensurePublished(OPTIONS);
    expect(confirmed.keyPackageRef).toEqual(pending.keyPackageRef);
    expect(confirmed.published).toHaveLength(1);
    expect(await restarted.getPrivateKey(pending.keyPackageRef)).not.toBeNull();
    await restarted.ensurePublished(OPTIONS);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(await restarted.count()).toBe(1);
  });

  it("requires an ACK from newly added destinations and replays the same signed event", async () => {
    const { manager, network } = fixture();
    const original = await manager.ensurePublished(OPTIONS);
    const event = network.events[0];
    const publish = vi
      .spyOn(network, "publish")
      .mockResolvedValueOnce({ [TARGET]: { from: TARGET, ok: true } });
    const options = { identifier: SLOT, relays: [TARGET, SECOND] };
    await expect(manager.ensurePublished(options)).rejects.toMatchObject({
      name: "KeyPackagePublishError",
      relays: [SECOND],
      event,
    });
    expect(
      (await manager.get(original.keyPackageRef))?.publicationRelays,
    ).toEqual([TARGET]);
    expect((await manager.ensurePublished(options)).keyPackageRef).toEqual(
      original.keyPackageRef,
    );
    expect(publish).toHaveBeenCalledTimes(2);
    for (const [targets, signed] of publish.mock.calls) {
      expect(targets).toEqual([SECOND]);
      expect(JSON.stringify(signed)).toBe(JSON.stringify(event));
    }
    await manager.ensurePublished(options);
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it("requires a fresh ACK when the requested subset could exclude the previous acknowledgement", async () => {
    const { manager, network } = fixture();
    const publish = vi
      .spyOn(network, "publish")
      .mockResolvedValueOnce({ [TARGET]: { from: TARGET, ok: true } });
    await manager.ensurePublished({ ...OPTIONS, relays: [TARGET, SECOND] });
    publish.mockResolvedValueOnce({});
    await expect(
      manager.ensurePublished({ ...OPTIONS, relays: [SECOND] }),
    ).rejects.toMatchObject({ name: "KeyPackagePublishError" });
    expect(publish.mock.calls[1][0]).toEqual([SECOND]);
    expect(JSON.stringify(publish.mock.calls[1][1])).toBe(
      JSON.stringify(publish.mock.calls[0][1]),
    );
  });

  it("publishes a single fresh package for concurrent startup requests", async () => {
    const { manager, network } = fixture();
    const [a, b] = await Promise.all([
      manager.ensurePublished(OPTIONS),
      manager.ensurePublished(OPTIONS),
    ]);
    expect(a.keyPackageRef).toEqual(b.keyPackageRef);
    expect(network.events).toHaveLength(1);
    expect(await manager.count()).toBe(1);
  });
});
