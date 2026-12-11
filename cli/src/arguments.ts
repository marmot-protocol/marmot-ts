/**
 * Parsers for command-line arguments and option values. Each validates one
 * value and returns it normalized, or throws a {@link UsageError} naming the
 * accepted format.
 */

import { normalizeToProfilePointer } from "applesauce-core/helpers/pointers";

/** Errors in the command line itself, before any daemon is involved. */
export class UsageError extends Error {
  readonly code = "USAGE";
}

/** Validates a 64-character hex operand and normalizes it to lowercase. */
export function hexOperand(value: string, argument: string, what: string) {
  if (!/^[0-9a-fA-F]{64}$/.test(value))
    throw new UsageError(
      `Invalid ${argument} '${value}': ${what} must be 64 hex characters`,
    );
  return value.toLowerCase();
}

/** A hex MLS group ID, of any even length (White Noise uses shorter ones). */
export function groupId(value: string) {
  if (!value.length || value.length % 2 !== 0 || /[^0-9a-f]/i.test(value))
    throw new UsageError(
      `Invalid GROUP '${value}': a group ID must be non-empty, even-length hex`,
    );
  return value.toLowerCase();
}

export const pubkey = (value: string) =>
  hexOperand(value, "PUBKEY", "a public key");

/** An invitee: their public key and any relay hints that came with it. */
export type Recipient = { pubkey: string; relays: string[] };

/**
 * Parses a hex public key, npub or nprofile (with or without `nostr:`). An
 * nprofile's ws:// and wss:// relays are kept as hints for finding the
 * recipient's key packages and delivering their Welcome; other entries are
 * dropped.
 */
export function recipient(value: string): Recipient {
  const code = value.trim().replace(/^nostr:/i, "");
  if (/^[0-9a-fA-F]{64}$/.test(code))
    return { pubkey: code.toLowerCase(), relays: [] };
  const pointer = /^(npub|nprofile)1/i.test(code)
    ? normalizeToProfilePointer(code.toLowerCase())
    : null;
  if (!pointer)
    throw new UsageError(
      `Invalid PUBKEY '${value}': expected a 64-character hex public key, npub or nprofile`,
    );
  const relays = (pointer.relays ?? []).flatMap((relay) => {
    try {
      return relayUrls([relay]);
    } catch {
      return [];
    }
  });
  return { pubkey: pointer.pubkey, relays: [...new Set(relays)] };
}

export const messageId = (value: string) =>
  hexOperand(value, "MESSAGE", "a message ID");

export const inviteId = (value: string) =>
  hexOperand(value, "INVITE", "an invite ID");

/** Validates a hex KeyPackageRef operand and normalizes it to lowercase. */
export function keyPackageRef(value: string) {
  if (!/^(?:[0-9a-f]{2}){32,64}$/i.test(value))
    throw new UsageError(
      `Invalid REF '${value}': a key package ref is 64 to 128 hex characters`,
    );
  return value.toLowerCase();
}

/** A group or profile name: anything but blank. */
export function nonEmptyName(value: string, what: string) {
  if (!value.trim()) throw new UsageError(`${what} must not be empty`);
  return value;
}

/** Parses an INDEX operand. */
export function attachmentIndex(value: string) {
  if (!/^\d{1,6}$/.test(value))
    throw new UsageError(
      `Invalid INDEX '${value}': expected an attachment index such as 0`,
    );
  return Number(value);
}

/** Parses `--limit` for message lists. */
export function messageLimit(value: string) {
  const limit = Number(value);
  if (!/^\d+$/.test(value) || limit < 1 || limit > 1000)
    throw new UsageError("Expected a message limit between 1 and 1000");
  return limit;
}

/** Parses a watch `--after` position. */
export function watchPosition(value: string) {
  if (!/^\d+$/.test(value))
    throw new UsageError("Expected a watch position such as 0 or 42");
  return Number(value);
}

/** Parses `--type`: a MIME type such as image/png. */
export function mimeType(value: string) {
  if (!/^[^\s/]+\/[^\s/]+$/.test(value))
    throw new UsageError(
      `Invalid --type '${value}': expected a MIME type such as image/png`,
    );
  return value;
}

/** Parses a watch `--timeout` (ms, s or m) to milliseconds. */
export function parseDuration(value: string) {
  const match = /^(\d+)(ms|s|m)$/.exec(value);
  if (!match) throw new UsageError("Use a timeout such as 500ms, 30s, or 1m");
  const ms = Number(match[1]) * ({ ms: 1, s: 1000, m: 60000 }[match[2]!] ?? 1);
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2147483647)
    throw new UsageError("Timeout is out of range");
  return ms;
}

/** Converts `--retention` (seconds or a s/m/h/d duration) to whole seconds. */
export function parseRetention(value: string): string {
  const match = /^(\d{1,20})([smhd]?)$/.exec(value.trim());
  const unit =
    match && { "": 1n, s: 1n, m: 60n, h: 3600n, d: 86400n }[match[2]!];
  const seconds = match && unit ? BigInt(match[1]!) * unit : undefined;
  if (seconds === undefined || seconds > 18446744073709551615n)
    throw new UsageError(
      `Invalid --retention '${value}'. Use whole seconds (3600) or a duration such as 30s, 15m, 12h or 30d; 0 retains indefinitely`,
    );
  return seconds.toString();
}

/** Parses `--max-bytes`: whole bytes, or K, M or G (powers of 1024). */
export function parseSize(value: string) {
  const match = /^(\d{1,16})([kmg]?)$/i.exec(value.trim());
  const bytes = match
    ? Number(match[1]) *
      1024 ** ["", "k", "m", "g"].indexOf(match[2]!.toLowerCase())
    : NaN;
  if (!Number.isSafeInteger(bytes))
    throw new UsageError(
      `Invalid --max-bytes '${value}'. Use bytes (1048576) or a size such as 500K, 64M or 2G`,
    );
  return bytes;
}

/** Parses `--older-than` (a s/m/h/d duration) to milliseconds. */
export function parseAge(value: string) {
  const match = /^(\d{1,12})([smhd])$/.exec(value.trim());
  const ms = match
    ? Number(match[1]) *
      { s: 1000, m: 60000, h: 3600000, d: 86400000 }[match[2] as "s"]
    : NaN;
  if (!Number.isSafeInteger(ms))
    throw new UsageError(
      `Invalid --older-than '${value}'. Use a duration such as 30m, 12h or 30d`,
    );
  return ms;
}

/**
 * Checks `--blossom` and `set-endpoints` URLs; the daemon normalizes them.
 * Plain http is only for loopback servers in local testing.
 */
export function blossomUrls(values: string[]): string[] {
  for (const value of values) {
    const url = URL.canParse(value) ? new URL(value) : undefined;
    const loopback =
      url?.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url?.protocol !== "https:" && !loopback)
      throw new UsageError(
        `Invalid Blossom server '${value}'. Expected an https:// URL`,
      );
  }
  return [...new Set(values)];
}

/** {@link relayUrls} for command-line operands. */
export function relayArguments(values: string[]) {
  try {
    return relayUrls(values);
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
}

/** Validates and normalizes relay URLs; the daemon checks them again. */
export function relayUrls(values: unknown): string[] {
  if (!Array.isArray(values) || !values.length)
    throw new Error("Supply at least one relay URL");
  return [
    ...new Set(
      values.map((value) => {
        if (typeof value !== "string") throw new Error("Expected relay URL");
        let url;
        try {
          url = new URL(value);
        } catch {
          throw new Error(
            `Invalid relay URL '${value}'. Expected a ws:// or wss:// URL`,
          );
        }
        if (
          !["ws:", "wss:"].includes(url.protocol) ||
          url.username ||
          url.password ||
          url.hash
        )
          throw new Error("Expected ws:// or wss:// relay URL");
        return url.href;
      }),
    ),
  ];
}
