import { normalizeRelayUrl } from "applesauce-core/helpers";
import { npubEncode } from "applesauce-core/helpers/pointers";

import type { MarmotGroup } from "@internet-privacy/marmot-ts/client";

/**
 * A short, recognizable npub label (not copy-paste complete) for the UI: the
 * first `length` characters of the npub, followed by an ellipsis.
 */
export function npubShort(pubkeyHex: string, length = 12): string {
  return `${npubEncode(pubkeyHex).slice(0, length)}…`;
}

export function hexShort(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex").slice(0, 8);
}

export function short(value: string): string {
  return value.slice(0, 8);
}

/** Truncate a long hex string for display, keeping `empty` readable. */
export function shortHex(value: string, max = 96): string {
  if (value.length <= max) return value || "empty";
  return `${value.slice(0, max)}...`;
}

/** Format a numeric MLS/component id as a `0x….` 4-digit hex label. */
export function hexId(id: number): string {
  return `0x${id.toString(16).padStart(4, "0")}`;
}

/**
 * Turns what someone typed into a relay URL: `relay.example.com` becomes
 * `wss://relay.example.com/`. Returns null unless it's a ws(s) URL with a
 * plausible host.
 */
export function normalizeRelayInput(text: string): string | null {
  const url = parseUrl(text, "wss://", ["ws:", "wss:"]);
  if (!url) return null;
  try {
    return normalizeRelayUrl(url.toString());
  } catch {
    return null;
  }
}

/**
 * Turns what someone typed into an https base URL (for file servers):
 * `cdn.example.com` becomes `https://cdn.example.com`.
 */
export function normalizeServerInput(text: string): string | null {
  const url = parseUrl(text, "https://", ["https:", "http:"]);
  return url ? url.toString().replace(/\/$/, "") : null;
}

/** A URL without its scheme's trailing slash, for compact display. */
export function displayUrl(url: string): string {
  return url.replace(/\/$/, "");
}

function parseUrl(
  text: string,
  defaultScheme: string,
  protocols: string[],
): URL | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : `${defaultScheme}${trimmed}`;
  try {
    const url = new URL(withScheme);
    if (!protocols.includes(url.protocol)) return null;
    const host = url.hostname;
    if (
      !host ||
      (!host.includes(".") && host !== "localhost" && !host.startsWith("["))
    )
      return null;
    return url;
  } catch {
    return null;
  }
}

/** Compact "Ns/m/h/d ago" label for a unix-seconds timestamp. */
export function relativeTime(seconds: number): string {
  const delta = Math.max(0, Math.floor(Date.now() / 1000) - seconds);
  if (delta < 60) return `${delta}s ago`;
  if (delta < 3600) return `${Math.floor(delta / 60)}m ago`;
  if (delta < 86400) return `${Math.floor(delta / 3600)}h ago`;
  return `${Math.floor(delta / 86400)}d ago`;
}

export function groupName(group: MarmotGroup): string {
  return group.groupData?.name || short(group.idStr);
}

export function groupIsAdmin(group: MarmotGroup, pubkey: string): boolean {
  return group.groupData?.adminPubkeys.includes(pubkey) ?? false;
}

/** The Blossom servers a group's files are uploaded to (none = files are off). */
export function groupMediaServers(group: MarmotGroup): string[] {
  return (
    group.groupData?.encryptedMedia?.defaultBlobEndpoints.map(
      (endpoint) => endpoint.baseUrl,
    ) ?? []
  );
}

export function groupEpoch(group: MarmotGroup): number {
  return Number(group.state.groupContext.epoch);
}

/** Active members are the populated leaf nodes (nodeType 1) of the tree. */
export function groupMemberCount(group: MarmotGroup): number {
  return group.state.ratchetTree.filter((n) => n?.nodeType === 1).length;
}
