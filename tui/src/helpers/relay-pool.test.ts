import { describe, expect, test } from "bun:test";

import type { Directory } from "./discovery.js";
import { RelayPool } from "./relay-pool.js";

const PUBKEY = "ab".repeat(32);
const DEFAULTS = ["wss://default.example/"];
const HINT = "wss://hint.example/";

/** A pool whose directory finds `inbox` as the kind 10050 list. */
function pool(inbox: string[] = []) {
  const asked: string[][] = [];
  const directory = {
    welcomeInboxes: async (_pubkey: string, hints?: string[]) => {
      asked.push(hints ?? []);
      return inbox;
    },
  } as unknown as Directory;
  return { relays: new RelayPool({} as never, DEFAULTS, directory), asked };
}

describe("RelayPool.getUserInboxRelays", () => {
  test("uses the kind 10050 list when there is one", async () => {
    const { relays } = pool(["wss://inbox.example/"]);
    relays.addRelayHints(PUBKEY, [HINT]);
    expect(await relays.getUserInboxRelays(PUBKEY)).toEqual([
      "wss://inbox.example/",
    ]);
  });

  test("falls back to relay hints, then the default relays", async () => {
    const { relays, asked } = pool();
    expect(await relays.getUserInboxRelays(PUBKEY)).toEqual(DEFAULTS);
    relays.addRelayHints(PUBKEY, [HINT]);
    expect(await relays.getUserInboxRelays(PUBKEY)).toEqual([HINT]);
    // The hints are also where the inbox list is looked for.
    expect(asked.at(-1)).toContain(HINT);
  });
});
