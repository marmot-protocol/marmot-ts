import { useMemo } from "react";

import { castUser, type Profile, type User } from "applesauce-common/casts";
import { isHexKey } from "applesauce-core/helpers";
import { use$ } from "applesauce-react/hooks";
import { combineLatest, map, of, startWith } from "rxjs";

import { profileName } from "../helpers/profile-picker.js";
import { useController } from "./use-marmot.js";

const NO_PROFILES: ReadonlyMap<string, Profile> = new Map();

/**
 * `pubkey` as a key Applesauce will cast, in lower case, or undefined when it
 * isn't one. A pubkey reaches the app from wherever it was written down, a
 * reply's `q` tag for one, and the cast throws on all but 64 hex characters.
 */
function keyOf(pubkey: string): string | undefined {
  return isHexKey(pubkey) ? pubkey.toLowerCase() : undefined;
}

/**
 * The applesauce {@link User} cast for a pubkey, bound to the shared
 * {@link EventStore}. Cached globally by pubkey, so this is cheap to call from
 * many rows. Its observable properties (`profile$`, `outboxes$`, …) auto-load
 * the backing events through the store's loader the moment they're subscribed.
 */
export function useUser(pubkey: string): User {
  const store = useController().eventStore;
  return useMemo(() => castUser(pubkey, store), [store, pubkey]);
}

/**
 * Reactively resolve a pubkey's kind 0 {@link Profile}. Returns `undefined`
 * while the metadata is still loading, if the user has none, or if `pubkey`
 * isn't a key at all. Backed by `castUser(...).profile$` + `use$`, so the
 * component re-renders when the profile arrives or is updated — no manual
 * fetching or caching required.
 */
export function useProfile(pubkey: string): Profile | undefined {
  const store = useController().eventStore;
  const key = keyOf(pubkey);
  return use$(
    () => (key ? castUser(key, store).profile$ : undefined),
    [store, key],
  );
}

/**
 * Kind 0 {@link Profile}s for several pubkeys at once, keyed by pubkey, for
 * lists that match on names. Each loads the same way as {@link useProfile}
 * and the map is replaced as they arrive. A pubkey whose profile hasn't
 * arrived (or who has none) is simply absent.
 */
export function useProfiles(
  pubkeys: readonly string[],
): ReadonlyMap<string, Profile> {
  const store = useController().eventStore;
  // A pubkey that isn't a key can have no profile, so it asks for nothing.
  const keys = pubkeys.flatMap((pubkey) => keyOf(pubkey) ?? []);
  const key = keys.join(",");
  return (
    use$(
      () =>
        keys.length
          ? combineLatest(
              keys.map((pubkey) =>
                castUser(pubkey, store).profile$.pipe(
                  startWith(undefined),
                  map((profile) => [pubkey, profile] as const),
                ),
              ),
            ).pipe(
              map((pairs) => {
                const profiles = new Map<string, Profile>();
                for (const [pubkey, profile] of pairs) {
                  if (profile) profiles.set(pubkey, profile);
                }
                return profiles;
              }),
            )
          : of(NO_PROFILES),
      // Only re-subscribe when the list of pubkeys changes.
      // eslint-disable-line react-hooks/exhaustive-deps
      [store, key],
    ) ?? NO_PROFILES
  );
}

/**
 * A pubkey's name as it can be shown: its display name, else its name, as one
 * clean line. `fallback` stands in (a short npub, say) while the profile is
 * missing, still loading, or says nothing usable.
 */
export function useDisplayName(pubkey: string, fallback = ""): string {
  const profile = useProfile(pubkey);
  return profileName(profile) || fallback;
}
