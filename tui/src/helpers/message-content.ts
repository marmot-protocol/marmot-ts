import { decodePointer } from "applesauce-core/helpers/pointers";
import { Tokens } from "applesauce-core/helpers/regexp";

/**
 * A message's content in the pieces it is shown in. Mentions (`nostr:npub…`,
 * `nostr:nprofile…`) stand for a person and are drawn as their name; the
 * other NIP-19 links (`note`, `nevent`, `naddr`) stand for an event and are
 * drawn as they are written, as links. Everything else is plain text.
 */
export type ContentChunk =
  | { kind: "text"; text: string }
  | { kind: "mention"; pubkey: string }
  | { kind: "link"; text: string };

/** How many messages keep their pieces. Beyond this they are split again when redrawn. */
const MAX_CACHED = 1500;

const cache = new Map<string, readonly ContentChunk[] | undefined>();

/**
 * Splits `content` where its NIP-19 links are, or returns undefined when it
 * has none, so a plain message is drawn exactly as it was before.
 *
 * A link counts only where the library tags one: at the start of the text,
 * after whitespace or after " (", spelled with a valid checksum. That is
 * Applesauce's rule (the same token `tagPubkeyMentions` reads), so what the
 * timeline shows as a mention is what the message tags as one. A link inside
 * a URL, or one that doesn't decode, is left as the text it is.
 */
export function chunkContent(
  content: string,
): readonly ContentChunk[] | undefined {
  const cached = cache.get(content);
  if (cached !== undefined || cache.has(content)) return cached;

  const chunks: ContentChunk[] = [];
  let cursor = 0;
  for (const match of content.matchAll(Tokens.nostrLink)) {
    let pointer;
    try {
      pointer = decodePointer(match[1]);
    } catch {
      continue;
    }
    const start = match.index;
    if (start > cursor)
      chunks.push({ kind: "text", text: content.slice(cursor, start) });
    const written = match[0];
    switch (pointer.type) {
      case "npub":
        chunks.push({ kind: "mention", pubkey: pointer.data });
        break;
      case "nprofile":
        chunks.push({ kind: "mention", pubkey: pointer.data.pubkey });
        break;
      default:
        chunks.push({ kind: "link", text: written });
    }
    cursor = start + written.length;
  }
  if (chunks.length && cursor < content.length)
    chunks.push({ kind: "text", text: content.slice(cursor) });
  const result = chunks.length ? chunks : undefined;

  if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
  cache.set(content, result);
  return result;
}

/** The people `chunks` mention, each once, in order of first appearance. */
export function mentionedPubkeys(chunks: readonly ContentChunk[]): string[] {
  const pubkeys: string[] = [];
  for (const chunk of chunks)
    if (chunk.kind === "mention" && !pubkeys.includes(chunk.pubkey))
      pubkeys.push(chunk.pubkey);
  return pubkeys;
}
