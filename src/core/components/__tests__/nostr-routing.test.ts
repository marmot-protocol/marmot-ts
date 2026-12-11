import { bytesToHex } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vitest";

import { BinaryWriter } from "../../binary.js";

import {
  decodeNostrRoutingV1,
  encodeNostrRoutingV1,
} from "../nostr-routing.js";

describe("nostr-routing relay count bound", () => {
  // nostr-routing-v1.md "Validation": the relay list contains at most 16
  // entries. MDK (`NOSTR_ROUTING_MAX_RELAYS`) rejects a 17-relay state on both
  // encode and decode, and drops a Welcome whose `relays` tag has 17 entries.
  const relays = (n: number) =>
    Array.from(
      { length: n },
      (_, i) => `wss://relay${String(i).padStart(2, "0")}.example`,
    );

  // Hand-built state bytes, bypassing the encoder, so the decoder is tested on
  // input a non-conforming peer could send.
  function rawState(urls: string[]): Uint8Array {
    const items = urls.map((u) =>
      new BinaryWriter().opaque(new TextEncoder().encode(u)).build(),
    );
    return new BinaryWriter()
      .bytes(new Uint8Array(32).fill(7))
      .vector(items)
      .build();
  }

  it("accepts exactly 16 relays", () => {
    const encoded = encodeNostrRoutingV1({
      nostrGroupId: new Uint8Array(32).fill(7),
      relays: relays(16),
    });
    expect(bytesToHex(encoded)).toBe(bytesToHex(rawState(relays(16))));
    expect(decodeNostrRoutingV1(encoded).relays).toEqual(relays(16));
  });

  it("refuses to encode 17 relays", () => {
    expect(() =>
      encodeNostrRoutingV1({
        nostrGroupId: new Uint8Array(32).fill(7),
        relays: relays(17),
      }),
    ).toThrow(/at most 16 relays/);
  });

  it("rejects 17-relay state bytes", () => {
    expect(() => decodeNostrRoutingV1(rawState(relays(17)))).toThrow(
      /at most 16 relays/,
    );
  });

  it("counts relays after deduplication when encoding", () => {
    const urls = [...relays(16), relays(16)[0]!];
    expect(
      decodeNostrRoutingV1(
        encodeNostrRoutingV1({
          nostrGroupId: new Uint8Array(32),
          relays: urls,
        }),
      ).relays,
    ).toHaveLength(16);
  });
});
