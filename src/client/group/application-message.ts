/** @module @category Client - Group */
import type { Rumor } from "applesauce-common/helpers/gift-wrap";
import { getEventHash } from "applesauce-core/helpers/event";
import type { EventTemplate } from "applesauce-core/helpers/event";
import { tagPubkeyMentions } from "applesauce-core/operations/content";

import { serializeApplicationRumor } from "../../core/group-message.js";
import { unixNow } from "../../utils/nostr.js";
import type { GroupSessionSendIntent } from "../session/group-effects.js";

/** Options for {@link createChatRumor}. */
export type CreateChatRumorOptions = {
  /** The author's Nostr public key (hex). */
  pubkey: string;
  /** The text content of the chat message. */
  content: string;
  /**
   * Optional Nostr tags to include on the rumor. They come first, in this
   * order; the `p` tags for mentions in the content are appended.
   */
  tags?: string[][];
  /** Override the rumor `created_at`; defaults to the current unix time. */
  created_at?: number;
};

/**
 * Builds an unsigned kind 9 chat rumor with its `id` filled in.
 *
 * This is app-level convenience: kind 9 is a chat convention, not part of the
 * Marmot protocol. Pair it with {@link createApplicationMessageIntent} and
 * drive the result through {@link GroupSession.send} /
 * {@link GroupsManager.send}.
 *
 * Profile links in the content are tagged as mentions, the way NIP-27 readers
 * expect: each `nostr:npub…` or `nostr:nprofile…` link adds one `p` tag for
 * that pubkey, once per pubkey, after the tags passed in
 * {@link CreateChatRumorOptions.tags}. A `nprofile` link keeps its first relay
 * as the tag's relay hint. The content is sent as written.
 */
export function createChatRumor(options: CreateChatRumorOptions): Rumor {
  const created_at = options.created_at ?? unixNow();
  // The operation copies the draft and its tags; `options.tags` is untouched.
  // It reads only the content and tags, so the draft needs no pubkey.
  const tagged: EventTemplate | Promise<EventTemplate> = tagPubkeyMentions()({
    kind: 9,
    created_at,
    content: options.content,
    tags: options.tags ?? [],
  });
  // An EventOperation may return a promise; this one never does.
  if (tagged instanceof Promise)
    throw new TypeError("tagPubkeyMentions returned a promise");
  const rumor: Rumor = {
    id: "",
    kind: 9,
    pubkey: options.pubkey,
    created_at,
    content: options.content,
    tags: tagged.tags,
  };
  rumor.id = getEventHash(rumor);
  return rumor;
}

/**
 * Serializes an unsigned application rumor into an `applicationMessage` session
 * intent ready for {@link GroupSession.send} or {@link GroupsManager.send}.
 *
 * The rumor must be unsigned and is serialized per the Marmot spec before being
 * encrypted via MLS.
 */
export function createApplicationMessageIntent(
  rumor: Rumor,
  options?: { expectedParent?: string },
): Extract<GroupSessionSendIntent, { kind: "applicationMessage" }> {
  return {
    kind: "applicationMessage",
    payload: serializeApplicationRumor(rumor),
    ...(options?.expectedParent !== undefined
      ? { expectedParent: options.expectedParent }
      : {}),
  };
}
