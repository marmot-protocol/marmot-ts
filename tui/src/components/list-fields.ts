import {
  displayUrl,
  normalizeRelayInput,
  normalizeServerInput,
} from "../marmot/format.js";
import type { ListOptions } from "./FormModal.js";

/** List-field options for relay URLs (`relay.example.com` → `wss://…`). */
export function relayListOptions(
  overrides: Partial<ListOptions> = {},
): ListOptions {
  return {
    normalize: normalizeRelayInput,
    invalidHint: "Not a relay address",
    emptyHint: "No relays yet — add one below",
    display: displayUrl,
    ...overrides,
  };
}

/** List-field options for https file-server URLs (Blossom). */
export function serverListOptions(
  overrides: Partial<ListOptions> = {},
): ListOptions {
  return {
    normalize: normalizeServerInput,
    invalidHint: "Not a server address",
    emptyHint: "No servers yet — add one below",
    display: displayUrl,
    ...overrides,
  };
}
