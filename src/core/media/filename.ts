import type { MediaAttachment } from "./types.js";

/** Common extensions by media type, for {@link safeMediaFilename}'s fallback. */
const EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/svg+xml": "svg",
  "video/quicktime": "mov",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "text/plain": "txt",
  "text/markdown": "md",
};

/** Names Windows refuses for a file, whatever the extension. */
const RESERVED =
  /^(?:con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$|clock\$)(?:\.|$)/i;

function extensionFor(mediaType: string | undefined): string {
  if (!mediaType) return "bin";
  const known = EXTENSIONS[mediaType];
  if (known) return known;
  const subtype = /^[a-z]+\/([a-z0-9]{1,10})$/.exec(mediaType)?.[1];
  return subtype ?? "bin";
}

/** Drops whole code points from the end until `value` fits in `maxBytes` UTF-8 bytes. */
function truncateUtf8(value: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  let points = [...value];
  while (points.length && encoder.encode(points.join("")).length > maxBytes)
    points = points.slice(0, -1);
  return points.join("");
}

/**
 * A local file name for an attachment whose `filename` was chosen by a peer.
 *
 * Keeps only the last path component (`/` and `\` both separate) and removes
 * control and format characters (including bidi overrides and zero-width
 * joiners), leading dots (a peer must not plant `.npmrc` or `.envrc`),
 * trailing dots and spaces; it replaces the characters Windows forbids
 * (`<>:"|?*`) with `_` and prefixes Windows device names with `_`. The result fits in
 * `maxBytes` UTF-8 bytes (default 255), keeping a short extension when the
 * name is shortened. When nothing usable is left, it falls back to the first
 * 16 hex digits of the ciphertext hash with an extension from the media type
 * (`3f2a….png`, else `.bin`).
 *
 * The media cache never uses filenames; this is for apps that save a file.
 * Open the result with an exclusive flag (`wx`) so it never replaces a file.
 */
export function safeMediaFilename(
  attachment: Pick<MediaAttachment, "filename"> &
    Partial<Pick<MediaAttachment, "mediaType" | "ciphertextSha256">>,
  options: { maxBytes?: number } = {},
): string {
  const maxBytes = options.maxBytes ?? 255;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 32)
    throw new RangeError("maxBytes must be an integer of at least 32");
  let name = (attachment.filename.split(/[/\\]/).pop() ?? "")
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "")
    // Characters Windows forbids in names (":" would open an NTFS stream).
    .replace(/[<>:"|?*]/g, "_")
    .trim()
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "");
  if (RESERVED.test(name)) name = "_" + name;
  const encoder = new TextEncoder();
  if (encoder.encode(name).length > maxBytes) {
    const extension = /\.[^.]{1,16}$/.exec(name)?.[0] ?? "";
    const stem = name.slice(0, name.length - extension.length);
    const room = maxBytes - encoder.encode(extension).length;
    name = truncateUtf8(stem, room).replace(/[. ]+$/, "");
    name = name ? name + extension : "";
  }
  if (name) return name;
  const prefix = /^[0-9a-f]{16}/.exec(attachment.ciphertextSha256 ?? "")?.[0];
  return `${prefix ?? "media"}.${extensionFor(attachment.mediaType)}`;
}
