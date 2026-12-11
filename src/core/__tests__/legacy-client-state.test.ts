import { readFileSync } from "node:fs";
import { hexToBytes } from "@noble/hashes/utils.js";
import {
  ciphersuites,
  decode,
  getCiphersuiteImpl,
  mlsMessageDecoder,
  processMessage,
  unsafeTestingAuthenticationService,
  type CiphersuiteName,
  type ClientState,
  type MlsFramedMessage,
} from "ts-mls";
import { describe, expect, it } from "vitest";

import {
  deserializeClientState,
  serializeClientState,
} from "../client-state.js";
import {
  LEGACY_NONCE_LENGTH,
  legacySuiteParams,
} from "../legacy-client-state.js";

/**
 * States written by ts-mls 2.0.0-rc.14 (marmot-ts 0.8 and 0.9): Bob received
 * "two" before "one" in epoch 1, then a commit, then "four" before "three" in
 * epoch 2, so a retained key sits in both the current and a historical tree.
 */
const fixture = JSON.parse(
  readFileSync(
    new URL("./fixtures/client-state-rc14.json", import.meta.url),
    "utf8",
  ),
) as {
  states: {
    ciphersuite: CiphersuiteName;
    state: string;
    epoch1Message: string;
    epoch2Message: string;
  }[];
};

async function readMessage(
  state: ClientState,
  ciphersuite: CiphersuiteName,
  hex: string,
): Promise<{ text: string; state: ClientState }> {
  const message = decode(mlsMessageDecoder, hexToBytes(hex));
  const result = await processMessage({
    context: {
      cipherSuite: await getCiphersuiteImpl(ciphersuite),
      authService: unsafeTestingAuthenticationService,
    },
    state,
    message: message as MlsFramedMessage,
  });
  if (result.kind !== "applicationMessage")
    throw new Error("expected an application message");
  return {
    text: new TextDecoder().decode(result.message),
    state: result.newState,
  };
}

describe("deserializeClientState with ts-mls 2.0.0-rc.14 states", () => {
  for (const entry of fixture.states) {
    describe(entry.ciphersuite, () => {
      it("loads the state and decrypts messages held back in both epochs", async () => {
        let state = deserializeClientState(hexToBytes(entry.state));
        expect(state.groupContext.epoch).toBe(2n);
        expect([...state.historicalReceiverData.keys()]).toEqual([1n]);

        const current = await readMessage(
          state,
          entry.ciphersuite,
          entry.epoch2Message,
        );
        expect(current.text).toBe("three");
        state = current.state;

        const retained = await readMessage(
          state,
          entry.ciphersuite,
          entry.epoch1Message,
        );
        expect(retained.text).toBe("one");
      });

      it("re-serializes in the current format", () => {
        const state = deserializeClientState(hexToBytes(entry.state));
        const bytes = serializeClientState(state);
        expect(bytes).not.toEqual(hexToBytes(entry.state));
        expect(serializeClientState(deserializeClientState(bytes))).toEqual(
          bytes,
        );
      });
    });
  }

  it("still rejects bytes that are neither layout", () => {
    expect(() =>
      deserializeClientState(
        hexToBytes(fixture.states[0]!.state).slice(0, 200),
      ),
    ).toThrow(/Failed to deserialize ClientState/);
  });

  it("knows the KDF and AEAD sizes of every ts-mls ciphersuite", async () => {
    for (const [name, id] of Object.entries(ciphersuites)) {
      const impl = await getCiphersuiteImpl(name as CiphersuiteName);
      expect(legacySuiteParams(id), name).toEqual({
        hashLength: impl.kdf.size,
        keyLength: impl.hpke.keyLength,
      });
      expect(impl.hpke.nonceLength, name).toBe(LEGACY_NONCE_LENGTH);
    }
  });
});
