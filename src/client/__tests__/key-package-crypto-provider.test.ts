import { bytesToHex } from "@noble/hashes/utils.js";
import { PrivateKeyAccount } from "applesauce-accounts/accounts";
import { defaultCryptoProvider, type CryptoProvider } from "ts-mls";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MarmotClient } from "../marmot-client.js";
import type { SerializedClientState } from "../../core/client-state.js";
import type { StoredKeyPackage } from "../key-package-manager.js";
import { InMemoryKeyValueStore } from "../../extra/in-memory-key-value-store.js";
import { MockNetwork } from "../../__tests__/helpers/mock-network.js";

describe("key package creation with an injected crypto provider", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // On React Native's Hermes the default provider cannot run (no crypto.subtle),
  // so apps inject their own and nothing may fall back to the default one.
  it("never falls back to the default crypto provider", async () => {
    const getCiphersuiteImpl = defaultCryptoProvider.getCiphersuiteImpl;
    const injected: CryptoProvider = {
      getCiphersuiteImpl: vi.fn((id: number) => getCiphersuiteImpl(id)),
    };
    vi.spyOn(defaultCryptoProvider, "getCiphersuiteImpl").mockImplementation(
      async () => {
        throw new Error("default crypto provider used");
      },
    );

    const network = new MockNetwork();
    const client = new MarmotClient({
      groupStateStore: new InMemoryKeyValueStore<SerializedClientState>(),
      keyPackageStore: new InMemoryKeyValueStore<StoredKeyPackage>(),
      signer: PrivateKeyAccount.generateNew().signer,
      network,
      clientId: "ab".repeat(32),
      cryptoProvider: injected,
    });
    const created = await client.keyPackages.create({
      relays: ["wss://relay.example.com"],
    });

    expect(network.events[0].tags).toContainEqual([
      "i",
      bytesToHex(created.keyPackageRef),
    ]);
    expect(injected.getCiphersuiteImpl).toHaveBeenCalled();
  });
});
