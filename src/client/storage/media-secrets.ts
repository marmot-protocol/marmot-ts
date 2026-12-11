/**
 * Encrypted-media secret retention, following MDK's per-epoch secret store
 * (`encrypted_media_secrets.rs`) keyed by fork-history state instead of epoch
 * number.
 *
 * A stored message that carries valid encrypted-media-v2 attachments holds
 * one reference per attachment to the exporter secret of the state it was
 * sent in. The secret is kept while any reference remains, so an attachment
 * stays decryptable for as long as its message is stored. When the last
 * reference to a state goes away the secret is overwritten with zeros and
 * deleted, and the group's retirement watermark is raised to its epoch: a
 * secret at or below the watermark is only remembered or served while a
 * message references it.
 *
 * Every function runs inside a group transaction and awaits only the
 * transaction's own methods. Message rows are deleted only through
 * {@link deleteMessageRow}, which releases their references in the same
 * transaction.
 *
 * @module @category Storage
 * @internal
 */
import {
  deriveMediaFileKey,
  getMediaAttachmentOutcomes,
  type MediaAttachment,
} from "../../core/media.js";
import { GROUP_ENCRYPTED_MEDIA_COMPONENT_ID } from "../../core/components/ids.js";
import type {
  GroupReader,
  GroupTransaction,
  MediaSecretRefRow,
  MessageRow,
} from "./database/types.js";

/** Component whose exporter secrets the store keeps. */
export const MEDIA_SECRET_COMPONENT_ID = GROUP_ENCRYPTED_MEDIA_COMPONENT_ID;

/** The exporter secret of the state a message was sent in. */
export interface MediaSecretSource {
  /** Hex confirmation tag of the state. */
  stateTag: string;
  epoch: number;
  /** 32-byte `MLS-Exporter("marmot", "encrypted-media", 32)` of that state. */
  secret: Uint8Array;
}

/** The valid encrypted-media-v2 attachments of a message, by `imeta` position. */
export function mediaReferencesOf(
  tags: string[][],
): { attachmentIndex: number; ciphertextSha256: string }[] {
  if (!tags.some((tag) => tag[0] === "imeta")) return [];
  return getMediaAttachmentOutcomes(tags).flatMap((outcome) =>
    outcome.kind === "accepted"
      ? [
          {
            attachmentIndex: outcome.attachmentIndex,
            ciphertextSha256: outcome.attachment.ciphertextSha256,
          },
        ]
      : [],
  );
}

const refId = (rumorId: string, index: number, stateTag: string) =>
  `${rumorId}:${index}:${stateTag}`;

async function watermark(reader: GroupReader): Promise<number> {
  return (await reader.group()).mediaSecretsRetiredThroughEpoch ?? -1;
}

/**
 * Stores a state's secret (MDK insert rule): allowed above the watermark or
 * while the state is referenced; an existing row is kept. Returns whether a
 * secret for the state is stored afterwards.
 */
export async function rememberMediaSecret(
  tx: GroupTransaction,
  source: MediaSecretSource,
  now = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (source.secret.length !== 32)
    throw new Error("Media secret must contain 32 bytes");
  // A zeroed buffer is never a secret; refuse it rather than keep it.
  if (source.secret.every((byte) => byte === 0)) return false;
  const existing = await tx.mediaSecrets.get(
    MEDIA_SECRET_COMPONENT_ID,
    source.stateTag,
  );
  if (existing && existing.secret.some((byte) => byte !== 0)) return true;
  if (
    source.epoch <= (await watermark(tx)) &&
    (await tx.mediaSecretRefs.countByState(source.stateTag)) === 0
  )
    return false;
  await tx.mediaSecrets.put({
    id: `${MEDIA_SECRET_COMPONENT_ID}:${source.stateTag}`,
    componentId: MEDIA_SECRET_COMPONENT_ID,
    stateTag: source.stateTag,
    epoch: source.epoch,
    secret: source.secret.slice(),
    createdAt: now,
  });
  return true;
}

/**
 * References a stored message's valid attachments to the state it was sent
 * in and remembers that state's secret. A new reference authorizes its exact
 * state even below the watermark. Returns the number of references.
 */
export async function referenceMessageMedia(
  tx: GroupTransaction,
  row: Pick<MessageRow, "id" | "tags">,
  source: MediaSecretSource,
): Promise<number> {
  const references = mediaReferencesOf(row.tags);
  if (!references.length) return 0;
  for (const { attachmentIndex, ciphertextSha256 } of references)
    await tx.mediaSecretRefs.put({
      id: refId(row.id, attachmentIndex, source.stateTag),
      rumorId: row.id,
      attachmentIndex,
      stateTag: source.stateTag,
      epoch: source.epoch,
      componentId: MEDIA_SECRET_COMPONENT_ID,
      ciphertextSha256,
    });
  await rememberMediaSecret(tx, source);
  return references.length;
}

/**
 * Deletes a message's references (all of them, or only those of one state)
 * and retires secrets left unreferenced.
 */
export async function releaseMessageMedia(
  tx: GroupTransaction,
  rumorId: string,
  stateTag?: string,
): Promise<void> {
  const released = new Map<string, number>();
  for (const ref of await tx.mediaSecretRefs.byRumor(rumorId)) {
    if (stateTag !== undefined && ref.stateTag !== stateTag) continue;
    await tx.mediaSecretRefs.delete(ref.id);
    released.set(ref.stateTag, ref.epoch);
  }
  await retireMediaSecrets(tx, released);
}

/**
 * For each state without references: raise the watermark to its epoch, then
 * overwrite its secret with zeros and delete it.
 */
export async function retireMediaSecrets(
  tx: GroupTransaction,
  states: ReadonlyMap<string, number>,
): Promise<void> {
  let raised = await watermark(tx);
  const initial = raised;
  for (const [stateTag, epoch] of states) {
    if ((await tx.mediaSecretRefs.countByState(stateTag)) > 0) continue;
    const row = await tx.mediaSecrets.get(MEDIA_SECRET_COMPONENT_ID, stateTag);
    raised = Math.max(raised, row?.epoch ?? epoch);
    if (!row) continue;
    row.secret.fill(0);
    await tx.mediaSecrets.put(row);
    await tx.mediaSecrets.delete(MEDIA_SECRET_COMPONENT_ID, stateTag);
  }
  if (raised > initial)
    await tx.updateGroup({ mediaSecretsRetiredThroughEpoch: raised });
}

/**
 * Retires every secret and reference (group purge): the watermark goes to the
 * maximum, so nothing can be remembered again without a new reference.
 */
export async function retireAllMediaSecrets(
  tx: GroupTransaction,
): Promise<void> {
  const secrets = await tx.mediaSecrets.list();
  const refs = await tx.mediaSecretRefs.all?.();
  // An empty store needs no write (and a purged group keeps no record).
  if (!secrets.length && refs?.length === 0) return;
  await tx.updateGroup({
    mediaSecretsRetiredThroughEpoch: Number.MAX_SAFE_INTEGER,
  });
  await tx.mediaSecretRefs.clear();
  for (const info of secrets) {
    await tx.mediaSecrets.put({ ...info, secret: new Uint8Array(32) });
    await tx.mediaSecrets.delete(info.componentId, info.stateTag);
  }
}

/** Deletes a message row and releases its media secret references. */
export async function deleteMessageRow(
  tx: GroupTransaction,
  id: string,
): Promise<void> {
  await releaseMessageMedia(tx, id);
  await tx.messages.delete(id);
}

/** Whether a state's secret may be served: referenced, or above the watermark. */
export async function mayServeMediaSecret(
  reader: GroupReader,
  ref: Pick<MediaSecretRefRow, "stateTag" | "epoch">,
): Promise<boolean> {
  return (
    ref.epoch > (await watermark(reader)) ||
    (await reader.mediaSecretRefs.countByState(ref.stateTag)) > 0
  );
}

/**
 * Candidate file keys for one attachment of a stored message, one per state
 * the message is referenced from (a rumor carried on two forks has two).
 * Empty when no retained secret covers it. Secrets never leave this function.
 */
export async function mediaFileKeys(
  reader: GroupReader,
  rumorId: string,
  attachmentIndex: number,
  attachment: MediaAttachment,
): Promise<Uint8Array[]> {
  const keys: Uint8Array[] = [];
  for (const ref of await reader.mediaSecretRefs.byRumor(rumorId)) {
    if (
      ref.attachmentIndex !== attachmentIndex ||
      ref.ciphertextSha256 !== attachment.ciphertextSha256 ||
      !(await mayServeMediaSecret(reader, ref))
    )
      continue;
    const row = await reader.mediaSecrets.get(ref.componentId, ref.stateTag);
    if (!row) continue;
    try {
      keys.push(deriveMediaFileKey(row.secret, attachment));
    } finally {
      row.secret.fill(0);
    }
  }
  return keys;
}
