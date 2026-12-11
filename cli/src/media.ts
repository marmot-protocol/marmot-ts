import { getMediaAttachmentOutcomes } from "@internet-privacy/marmot-ts/core";

const MEDIA_TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  heic: "image/heic",
  svg: "image/svg+xml",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  ogg: "audio/ogg",
  opus: "audio/opus",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  json: "application/json",
  pdf: "application/pdf",
  zip: "application/zip",
};

/** MIME type from a file name's extension, falling back to octet-stream. */
export function guessMediaType(filename: string): string {
  const extension = /\.([^./\\]+)$/.exec(filename)?.[1]?.toLowerCase();
  return (extension && MEDIA_TYPES[extension]) || "application/octet-stream";
}

/**
 * Strips characters that can drive or spoof a terminal: C0/C1 controls, DEL,
 * and format characters such as bidi overrides and zero-width joiners.
 */
export function terminalSafe(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "");
}

/** Attachment summary carried by `message list` and `watch` records. */
export type AttachmentSummary =
  | { index: number; filename: string; mediaType: string }
  | { index: number; invalid: string };

export function attachmentSummaries(tags: string[][]): AttachmentSummary[] {
  return getMediaAttachmentOutcomes(tags).map((outcome) =>
    outcome.kind === "accepted"
      ? {
          index: outcome.attachmentIndex,
          filename: terminalSafe(outcome.attachment.filename),
          mediaType: outcome.attachment.mediaType,
        }
      : { index: outcome.attachmentIndex, invalid: outcome.rejection.kind },
  );
}
