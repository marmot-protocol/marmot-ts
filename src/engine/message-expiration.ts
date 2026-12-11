import type { ClientState } from "ts-mls";
import { deserializeApplicationData } from "../core/application-rumor.js";
import { getMessageRetention } from "../core/components/dictionary.js";

/** The authenticated source context can outlive its full fork snapshot. */
export function messageExpiration(
  payload: Uint8Array,
  state: ClientState,
  sourceEpoch: bigint | undefined,
): bigint | undefined {
  if (sourceEpoch === undefined) return undefined;
  const context =
    state.groupContext.epoch === sourceEpoch
      ? state.groupContext
      : state.historicalReceiverData.get(sourceEpoch)?.groupContext;
  if (!context) return undefined;
  try {
    const seconds = getMessageRetention(context.extensions);
    if (!seconds) return undefined;
    const { created_at } = deserializeApplicationData(payload);
    if (!Number.isSafeInteger(created_at) || created_at < 0) return undefined;
    const expiry = BigInt(created_at) + seconds;
    return expiry <= (1n << 64n) - 1n ? expiry : undefined;
  } catch {
    // Invalid policy or opaque application bytes cannot supply an expiry.
    return undefined;
  }
}

export function expirationIsDue(expiresAt: bigint | undefined): boolean {
  return expiresAt !== undefined && expiresAt * 1000n <= BigInt(Date.now());
}
