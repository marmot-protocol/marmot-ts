import type { Profile } from "applesauce-common/casts";

/**
 * The fields of a kind 0 that say who a person is. `displayName` and
 * `username` are the older spellings of `display_name` and `name`.
 */
export type ProfileField =
  "display_name" | "displayName" | "name" | "username" | "nip05";

/**
 * What a profile's `field` says when it is text, else "".
 *
 * The content of a kind 0 is untrusted and can hold anything, and Applesauce's
 * own getters don't guard against it: `displayName` throws on a `display_name`
 * that isn't a string, `name` hands back a number or an object as a name, and
 * a NIP-05 of `0` or `false` stays that way. So every field is read from the
 * parsed content and checked here, once, for everything that shows it.
 *
 * Applesauce turns a non-empty NIP-05 that isn't a string into one before
 * anyone reads it (`["max@payne.io"]` becomes `max@payne.io`), so only an
 * empty one is left out as not text.
 */
export function profileField(
  profile: Profile | undefined,
  field: ProfileField,
): string {
  // The content isn't always an object: any JSON that parses counts.
  const content: unknown = profile?.metadata;
  if (content === null || typeof content !== "object") return "";
  const value = (content as Record<string, unknown>)[field];
  return typeof value === "string" ? value : "";
}
