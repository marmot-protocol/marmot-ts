import { createContext, Fragment, memo, useContext, useMemo } from "react";

import { TextAttributes } from "@opentui/core";
import {
  chunkContent,
  mentionedPubkeys,
  type ContentChunk,
} from "../helpers/message-content.js";
import { mentionLabel } from "../helpers/profile-picker.js";
import { useProfile, useProfiles } from "../hooks/use-profile.js";
import { nameColor, theme, truncate } from "./primitives.js";

/**
 * The signed-in user's pubkey. The timeline provides it, so a mention of the
 * reader is highlighted wherever it appears.
 */
export const ReaderContext = createContext("");

/**
 * A `nostr:npub…` or `nostr:nprofile…` link, shown as the person it names.
 * Subscribing to the profile here, in the leaf, keeps a profile update from
 * redrawing the messages around it.
 */
const Mention = memo(function Mention(props: {
  pubkey: string;
  mine: boolean;
}) {
  const profile = useProfile(props.pubkey);
  return (
    <span
      fg={props.mine ? theme.bg : nameColor(props.pubkey)}
      bg={props.mine ? theme.highlight : undefined}
      attributes={props.mine ? TextAttributes.BOLD : undefined}
    >
      {`@${mentionLabel(profile, props.pubkey)}`}
    </span>
  );
});

/**
 * A message's text. Links to people read as `@name`, in the colour the
 * person's own messages are named in and highlighted when they name the
 * reader. The other NIP-19 links keep the text they were written with, as
 * links. A message without links is drawn exactly as it was before.
 */
export function MessageBody(props: { content: string }) {
  const chunks = useMemo(() => chunkContent(props.content), [props.content]);
  if (!chunks)
    return (
      <text fg={theme.text} selectable>
        {props.content}
      </text>
    );
  return (
    <text fg={theme.text} selectable>
      <Chunks chunks={chunks} />
    </text>
  );
}

function Chunks(props: { chunks: readonly ContentChunk[] }) {
  const reader = useContext(ReaderContext);
  return props.chunks.map((chunk, index) => {
    switch (chunk.kind) {
      case "text":
        return <Fragment key={index}>{chunk.text}</Fragment>;
      case "mention":
        return (
          <Mention
            key={index}
            pubkey={chunk.pubkey}
            mine={chunk.pubkey === reader}
          />
        );
      case "link":
        return (
          <span key={index} fg={theme.accent}>
            {chunk.text}
          </span>
        );
    }
  });
}

/**
 * `content` on one line of at most `max` characters, with people named as
 * `@name` as in the timeline. It cuts where {@link truncate} would cut, but
 * never part-way through a name: when a name no longer fits, the line ends
 * before it.
 */
export function contentPreview(
  content: string,
  max: number,
  labelFor: (pubkey: string) => string,
): string {
  return previewContent(chunkContent(content), content, max, labelFor);
}

const NO_PUBKEYS: readonly string[] = [];

/**
 * {@link contentPreview} of `content`, naming people from their kind 0
 * profiles. Undefined for undefined content.
 */
export function useContentPreview(
  content: string | undefined,
  max: number,
): string | undefined {
  const chunks = useMemo(
    () => (content === undefined ? undefined : chunkContent(content)),
    [content],
  );
  const pubkeys = useMemo(
    () => (chunks ? mentionedPubkeys(chunks) : NO_PUBKEYS),
    [chunks],
  );
  const profiles = useProfiles(pubkeys);
  if (chunks)
    return previewContent(chunks, content ?? "", max, (pubkey) =>
      mentionLabel(profiles.get(pubkey), pubkey),
    );
  return content === undefined ? undefined : truncate(content, max);
}

function previewContent(
  chunks: readonly ContentChunk[] | undefined,
  content: string,
  max: number,
  labelFor: (pubkey: string) => string,
): string {
  if (!chunks) return truncate(content, max);
  const last = chunks.length - 1;
  const parts = chunks.flatMap((chunk, index) => {
    switch (chunk.kind) {
      case "text": {
        // One line, like truncate makes of it; only the ends of the whole
        // message are trimmed, so a name keeps the space that sets it apart.
        let text = chunk.text.replace(/\s+/g, " ");
        if (index === 0) text = text.trimStart();
        if (index === last) text = text.trimEnd();
        return text ? [{ text, name: false }] : [];
      }
      case "mention":
        return [{ text: `@${labelFor(chunk.pubkey)}`, name: true }];
      case "link":
        return [{ text: chunk.text, name: false }];
    }
  });
  let line = "";
  let endsWithName = false;
  for (const { text, name } of parts) {
    if (line.length + text.length <= max) {
      line += text;
      endsWithName = name;
      continue;
    }
    // Text is cut where truncate would cut it.
    const room = max - line.length - 1;
    if (!name && room > 0) return `${line}${text.slice(0, room)}…`;
    // Otherwise the line ends before it. An ellipsis says so, unless the
    // character it needs would come off a name; then the line just ends.
    if (!line) return truncate(text, max);
    line = line.trimEnd();
    if (line.length >= max)
      return endsWithName ? line : `${line.slice(0, max - 1)}…`;
    return `${line}…`;
  }
  return line;
}
