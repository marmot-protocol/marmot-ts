import { describe, expect, test } from "bun:test";

import {
  DEFAULT_RELAYS,
  defaultGroupRelays,
  deriveRelayListStatus,
  describeRelayListGap,
  relayListsComplete,
} from "./relay-lists.js";

describe("relayListsComplete", () => {
  test("false when the inbox list is empty", () => {
    expect(relayListsComplete(["wss://a"], [])).toBe(false);
  });

  test("true when both lists are non-empty", () => {
    expect(relayListsComplete(["wss://a"], ["wss://b"])).toBe(true);
  });
});

describe("deriveRelayListStatus", () => {
  test("ready when both lists are known, regardless of in-flight/attempted", () => {
    expect(
      deriveRelayListStatus({
        outbox: ["wss://a"],
        inbox: ["wss://b"],
        inFlight: true,
        attempted: false,
      }),
    ).toBe("ready");
  });

  test("loading when discovery has not yet been attempted", () => {
    expect(
      deriveRelayListStatus({
        outbox: [],
        inbox: [],
        inFlight: false,
        attempted: false,
      }),
    ).toBe("loading");
  });

  test("loading when a re-attempt is in flight", () => {
    expect(
      deriveRelayListStatus({
        outbox: [],
        inbox: ["wss://b"],
        inFlight: true,
        attempted: true,
      }),
    ).toBe("loading");
  });

  test("missing-outbox when outbox is empty after a settled attempt", () => {
    expect(
      deriveRelayListStatus({
        outbox: [],
        inbox: ["wss://b"],
        inFlight: false,
        attempted: true,
      }),
    ).toBe("missing-outbox");
  });

  test("missing-inbox when outbox is known but inbox is empty after a settled attempt", () => {
    expect(
      deriveRelayListStatus({
        outbox: ["wss://a"],
        inbox: [],
        inFlight: false,
        attempted: true,
      }),
    ).toBe("missing-inbox");
  });
});

describe("describeRelayListGap", () => {
  test("null for ready", () => {
    expect(describeRelayListGap("ready")).toBeNull();
  });

  test("null for loading", () => {
    expect(describeRelayListGap("loading")).toBeNull();
  });

  test("mentions 10002 for missing-outbox", () => {
    expect(describeRelayListGap("missing-outbox")).toContain("10002");
  });

  test("mentions 10050 for missing-inbox", () => {
    expect(describeRelayListGap("missing-inbox")).toContain("10050");
  });
});

describe("defaultGroupRelays", () => {
  test("uses the outbox relays when they are known", () => {
    expect(defaultGroupRelays(["wss://a", "wss://b"])).toEqual([
      "wss://a",
      "wss://b",
    ]);
  });

  test("falls back to the default relays without an outbox list", () => {
    expect(defaultGroupRelays([])).toEqual(DEFAULT_RELAYS);
  });
});
