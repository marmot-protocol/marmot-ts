import { readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  encodeGroupAvatarUrlV1,
  encryptedMediaBlossomDefault,
  GROUP_DESCRIPTION_MAX_BYTES,
  GROUP_NAME_MAX_BYTES,
  safeMediaFilename,
} from "@internet-privacy/marmot-ts/core";
import {
  MAX_MEDIA_BLOB_BYTES,
  MarmotClient,
  MediaUnavailableError,
  type MediaSendFile,
  Proposals,
  createApplicationMessageIntent,
  createChatRumor,
  createInviteIntent,
  type ListedKeyPackage,
  type MarmotGroup,
  isMessageExpired,
} from "@internet-privacy/marmot-ts/client";
import { bytesToHex } from "@noble/hashes/utils.js";
import { chatTimeMs } from "./chat-time.js";
import { getEventHash } from "applesauce-core/helpers/event";
import { replyContext } from "./reply-context.js";
import { attachmentSummaries, terminalSafe } from "./media.js";
import { relayFailures, type CliNetwork } from "./network.js";
import { RpcError } from "./rpc.js";

export interface LiveSession {
  client: MarmotClient;
  network: CliNetwork;
  pubkey: string;
  relays: string[];
}

/** The group as `group info` prints it. */
export function groupDto(group: Pick<MarmotGroup, "idStr" | "snapshot">) {
  const snapshot = group.snapshot;
  // A disbanded group has no group data: keep every key, as null, so the
  // output shape never changes.
  const data = snapshot.groupData;
  return {
    groupId: group.idStr,
    nostrGroupId: data?.nostrGroupId ? bytesToHex(data.nostrGroupId) : null,
    name: data?.name ?? null,
    description: data?.description ?? null,
    avatarUrl: data?.avatarUrl ?? null,
    retentionSeconds: data?.messageRetention?.toString() ?? null,
    status: snapshot.status,
    members: snapshot.members,
    adminPubkeys: data?.adminPubkeys ?? null,
    relays: data?.relays ?? null,
    mediaEndpoints:
      data?.encryptedMedia?.defaultBlobEndpoints.map((e) => e.baseUrl) ?? null,
    epoch: String(snapshot.epoch),
    convergence: snapshot.convergenceStatus,
  };
}

type RelayResponse = { ok: boolean; from: string; message?: string };

/** URLs of the relays that acknowledged a publish. */
function acknowledged(responses: Iterable<RelayResponse>) {
  return [...responses].filter((r) => r.ok).map((r) => r.from);
}

/** The acknowledging relays, and every other relay with its failure reason. */
function relayOutcomes(responses: Iterable<RelayResponse>) {
  const all = [...responses];
  return {
    relays: acknowledged(all),
    failedRelays: Object.fromEntries(
      all.filter((r) => !r.ok).map((r) => [r.from, r.message || "rejected"]),
    ),
  };
}

/** A key package as key-package commands print it. */
function keyPackageDto(pkg: ListedKeyPackage) {
  return { ref: bytesToHex(pkg.keyPackageRef), identifier: pkg.identifier };
}

function keyPackageNotFound(ref: string) {
  return new Error(
    `Key package ${ref} not found. Run key-package list to see key packages`,
  );
}

/** Names each relay's reason when no relay acknowledged a key-package event. */
function explainPublishError(error: unknown): never {
  const responses = (error as { responses?: unknown })?.responses;
  if (
    error instanceof Error &&
    error.name === "KeyPackagePublishError" &&
    responses &&
    typeof responses === "object" &&
    Object.keys(responses).length
  )
    throw new Error(
      error.message +
        ": " +
        relayFailures(responses as Record<string, { message?: string }>),
      { cause: error },
    );
  throw error;
}

/** Invalid user input: scripts can key on BAD_REQUEST, as for daemon-side checks. */
function badRequest(message: string) {
  return new RpcError("BAD_REQUEST", message);
}

/** Every admin-only refusal gives this message and the NOT_ADMIN code. */
export const NOT_ADMIN_MESSAGE =
  "Only group admins can change group settings or membership";
function notAdmin() {
  return new RpcError("NOT_ADMIN", NOT_ADMIN_MESSAGE);
}

/** Translates the engine's non-admin refusal, which can still occur if admin rights change mid-request. */
async function asAdmin<T>(operation: Promise<T>): Promise<T> {
  try {
    return await operation;
  } catch (error) {
    if (error instanceof Error && /\bNot a group admin\b/.test(error.message))
      throw notAdmin();
    throw error;
  }
}

function requirePubkey(value: string) {
  if (!/^[0-9a-f]{64}$/.test(value))
    throw badRequest("Expected a full lowercase hexadecimal public key");
  return value;
}

const utf8Length = (value: string) => new TextEncoder().encode(value).length;

function requireGroupName(name: unknown): string {
  if (typeof name !== "string" || !name.trim())
    throw badRequest("Expected a group name");
  // The group-profile component encodes the name as opaque<0..256> UTF-8 bytes.
  const bytes = utf8Length(name);
  if (bytes > GROUP_NAME_MAX_BYTES)
    throw badRequest(
      `Group name is too long: ${bytes} bytes, maximum ${GROUP_NAME_MAX_BYTES} bytes (UTF-8)`,
    );
  return name;
}

function checkDescription(description: string) {
  const bytes = utf8Length(description);
  if (bytes > GROUP_DESCRIPTION_MAX_BYTES)
    throw badRequest(
      `Group description is too long: ${bytes} bytes, maximum ${GROUP_DESCRIPTION_MAX_BYTES} bytes (UTF-8)`,
    );
}

function checkAvatarUrl(url: string) {
  if (!url) return; // An empty URL clears the avatar.
  if (!URL.canParse(url))
    throw badRequest("Avatar URL must be a valid https:// URL");
  try {
    encodeGroupAvatarUrlV1({ url });
  } catch (error) {
    throw badRequest(
      (error as Error).message.replace(/^group avatar URL/, "Avatar URL"),
    );
  }
}

/** Normalized Blossom base URLs, or BAD_REQUEST naming the problem. */
function mediaEndpoints(urls: string[]): string[] {
  try {
    return encryptedMediaBlossomDefault(urls).defaultBlobEndpoints.map(
      (e) => e.baseUrl,
    );
  } catch (error) {
    throw badRequest(
      `Invalid Blossom server list: ${(error as Error).message}. Pass http:// or https:// URLs without a query or fragment`,
    );
  }
}

/** One file for `media send`: an absolute path, its name, and its type. */
export type MediaSendFileParam = {
  path: string;
  filename: string;
  type: string;
};

function mediaError(error: unknown): never {
  if (error instanceof MediaUnavailableError) {
    const codes = {
      "not-found": "NOT_FOUND",
      invalid: "MEDIA_INVALID",
      "key-unavailable": "MEDIA_UNAVAILABLE",
    } as const;
    throw new RpcError(codes[error.reason], error.message);
  }
  throw error;
}

export function protocolMethods(getLive: () => Promise<LiveSession>) {
  type Target = { groupId: string; messageId: string };
  async function retainedChat(
    client: MarmotClient,
    { groupId, messageId }: Target,
  ) {
    if (!/^[0-9a-f]{64}$/.test(messageId))
      throw badRequest("Expected a full message ID");
    const group = await client.groups.get(groupId);
    const row = await group.database.messages.get(messageId);
    if (!row || row.kind !== 9 || isMessageExpired(row))
      throw badRequest("Target chat not retained in this group");
    return { group, row };
  }
  async function publish(
    client: MarmotClient,
    groupId: string,
    rumor: ReturnType<typeof createChatRumor>,
  ) {
    const results = await client.groups.send(
      groupId,
      createApplicationMessageIntent(rumor),
    );
    const { relays, failedRelays } = relayOutcomes(
      results.flatMap((r) => Object.values(r.response)),
    );
    if (!relays.length) throw new Error("No relay acknowledged the message");
    return { groupId, messageId: rumor.id, relays, failedRelays };
  }
  async function targeted(
    action: "reply" | "react",
    input: Target & { content: string },
  ) {
    const { client, pubkey } = await getLive();
    const { row } = await retainedChat(client, input);
    const { content, groupId } = input;
    if (typeof content !== "string" || !content.trim())
      throw badRequest("Expected nonempty content");
    const now = Date.now();
    const draft = {
      pubkey,
      content,
      created_at: Math.floor(now / 1000),
      tags: [
        ["ms", String(now % 1000)],
        ["client-message-id", crypto.randomUUID()],
      ],
    };
    if (action === "reply") {
      draft.tags.push(["q", row.id, "", row.pubkey]);
      return publish(client, groupId, createChatRumor(draft));
    }
    draft.tags.push(
      ["e", row.id, "", row.pubkey],
      ["p", row.pubkey],
      ["k", "9"],
    );
    const reaction = { ...draft, kind: 7 };
    return publish(client, groupId, {
      ...reaction,
      id: getEventHash(reaction),
    });
  }
  async function unread(client: MarmotClient, id: string) {
    const invite = (await client.invites.getUnread()).find(
      (entry) => entry.id === id,
    );
    // Accepted invites are removed from storage, so an unknown and an already-accepted ID look the same.
    if (!invite)
      throw new Error(
        `Invite ${id} not found. Run invite list to see pending invites`,
      );
    return invite;
  }
  async function getGroup({ groupId }: { groupId: string }) {
    return (await getLive()).client.groups.get(groupId);
  }
  async function adminGroup(groupId: string) {
    const { client, pubkey: actor } = await getLive();
    const group = await client.groups.get(groupId);
    const data = group.snapshot.groupData;
    if (!data?.adminPubkeys.includes(actor)) throw notAdmin();
    return {
      client,
      group,
      actor,
      data,
      expectedParent: group.session.parentToken,
    };
  }
  type MemberParams = { groupId: string; pubkey: string };
  async function changeMember(
    { groupId, pubkey }: MemberParams,
    action: "promote" | "demote" | "remove",
  ) {
    requirePubkey(pubkey);
    const { client, group, actor, data, expectedParent } =
      await adminGroup(groupId);
    if (action === "remove" && actor === pubkey)
      throw badRequest("Use group leave to leave your own group");
    if (!group.snapshot.members.includes(pubkey))
      throw badRequest("The recipient is not a group member");
    const wasAdmin = data.adminPubkeys.includes(pubkey);
    const wantAdmin = action === "promote";
    const proposals = [];
    if (action === "remove")
      proposals.push(Proposals.proposeRemoveUser(pubkey));
    // The library reconciles the admin policy when it commits a removal.
    if (action !== "remove" && wasAdmin !== wantAdmin) {
      const adminPubkeys = wantAdmin
        ? [...data.adminPubkeys, pubkey]
        : data.adminPubkeys.filter((key) => key !== pubkey);
      if (!adminPubkeys.length)
        throw badRequest("Promote another admin first, or disband the group");
      proposals.push(Proposals.proposeUpdateMetadata({ adminPubkeys }));
    }
    if (proposals.length) {
      const response = await asAdmin(
        client.groups.commit(groupId, {
          expectedParent,
          extraProposals: proposals,
        }),
      );
      if (
        !Object.values(response).some((r) => r.ok) ||
        group.snapshot.groupData?.adminPubkeys.includes(pubkey) !== wantAdmin ||
        (action === "remove" && group.snapshot.members.includes(pubkey))
      )
        throw new Error(
          "Membership change is pending. Check group info before retrying",
        );
    }
    return groupDto(group);
  }
  return {
    "key-package.ensure": async () => {
      const { client, network, relays } = await getLive();
      await network.advertiseInbox();
      const pkg = await client.keyPackages
        .ensurePublished({ relays })
        .catch(explainPublishError);
      // The stored routes also keep relays from earlier configurations, for
      // cleanup; ensure covers exactly the configured ones.
      return { ...keyPackageDto(pkg), relays };
    },
    "key-package.rotate": async ({ ref }: { ref: string }) => {
      const { client, relays } = await getLive();
      if (!(await client.keyPackages.has(ref))) throw keyPackageNotFound(ref);
      const pkg = await client.keyPackages
        .rotate(ref, { relays })
        .catch(explainPublishError);
      return { ...keyPackageDto(pkg), relays, replaced: ref };
    },
    "key-package.purge": async ({ refs }: { refs: string[] }) => {
      const { client } = await getLive();
      for (const ref of refs)
        if (!(await client.keyPackages.has(ref))) throw keyPackageNotFound(ref);
      await client.keyPackages.purge(refs).catch(explainPublishError);
      return { purged: refs };
    },
    "group.create": async ({
      name,
      mediaEndpoints: endpoints,
    }: {
      name: string;
      /** Blossom servers; media stays disabled when none are given. */
      mediaEndpoints?: string[];
    }) => {
      requireGroupName(name);
      const urls = endpoints?.length ? mediaEndpoints(endpoints) : undefined;
      const { client, relays } = await getLive();
      return groupDto(
        await client.groups.create(name, {
          relays,
          ...(urls ? { mediaEndpoints: urls } : {}),
        }),
      );
    },
    "group.info": async ({ groupId }: { groupId: string }) => {
      const { client } = await getLive();
      return groupDto(await client.groups.get(groupId));
    },
    "group.set-relays": async ({
      groupId,
      relays,
    }: {
      groupId: string;
      relays: string[];
    }) => {
      const { client, group, expectedParent } = await adminGroup(groupId);
      const matches = () => {
        const actual = group.relays;
        return (
          actual?.length === relays.length &&
          relays.every((r) => actual.includes(r))
        );
      };
      if (!matches()) {
        const response = await asAdmin(
          client.groups.commit(groupId, {
            expectedParent,
            extraProposals: [Proposals.proposeUpdateMetadata({ relays })],
          }),
        );
        if (!Object.values(response).some((r) => r.ok) || !matches())
          throw new Error(
            "Relay change is pending. Check group info before retrying",
          );
      }
      return groupDto(group);
    },
    "group.promote": (params: MemberParams) => changeMember(params, "promote"),
    "group.demote": (params: MemberParams) => changeMember(params, "demote"),
    "group.remove": (params: MemberParams) => changeMember(params, "remove"),
    "group.members": async (params: { groupId: string }) =>
      (await getGroup(params)).snapshot.members,
    "group.history": async (params: { groupId: string }) =>
      (await getGroup(params)).commitHistory(),
    "group.admins": async (params: { groupId: string }) =>
      (await getGroup(params)).snapshot.groupData?.adminPubkeys ?? [],
    "group.relays": async (params: { groupId: string }) =>
      (await getGroup(params)).relays ?? [],
    "group.self-update": async (params: { groupId: string }) => {
      const group = await getGroup(params);
      if (!acknowledged(Object.values(await group.selfUpdate())).length)
        throw new Error(
          "Self-update is pending. Check group info before retrying",
        );
      return groupDto(group);
    },
    "group.enable-disbanding": async (params: { groupId: string }) => {
      const result = await (await getGroup(params)).enableDisbanding();
      if (result.kind === "rejected" && result.reason === "notAdmin")
        throw notAdmin();
      if ("error" in result) throw new Error(result.error);
      return { kind: result.kind };
    },
    "group.disband": async ({
      groupId,
      confirm,
    }: {
      groupId: string;
      confirm: boolean;
    }) => {
      if (!confirm) throw badRequest("Pass --confirm to disband permanently");
      const result = await (await getGroup({ groupId })).disband();
      if (result.kind === "rejected" && result.reason === "notAdmin")
        throw notAdmin();
      if ("error" in result) throw new Error(result.error);
      if (result.kind === "failed") throw new Error(result.reason);
      return { kind: result.kind, request: result.request };
    },
    "group.disband-status": async (params: { groupId: string }) => {
      const group = await getGroup(params);
      return {
        status: group.status,
        request: (await group.session.disbandRequest()) ?? null,
      };
    },
    "group.leave": async ({ groupId }: { groupId: string }) => {
      const { client } = await getLive();
      const response = await client.groups.leave(groupId);
      return { groupId, ...relayOutcomes(Object.values(response)) };
    },
    "group.update": async ({
      groupId,
      name,
      description,
      avatarUrl,
      retention,
    }: {
      groupId: string;
      name?: string;
      description?: string;
      avatarUrl?: string;
      retention?: string;
    }) => {
      if (
        name === undefined &&
        description === undefined &&
        avatarUrl === undefined &&
        retention === undefined
      )
        throw badRequest("Supply at least one group metadata field");
      if (retention !== undefined && !/^\d{1,20}$/.test(retention))
        throw badRequest("Expected retention in whole seconds");
      const messageRetention =
        retention === undefined ? undefined : BigInt(retention);
      if (
        messageRetention !== undefined &&
        messageRetention > 0xffffffffffffffffn
      )
        throw badRequest("Retention exceeds the maximum duration");
      if (name !== undefined) requireGroupName(name);
      if (description !== undefined) checkDescription(description);
      if (avatarUrl !== undefined) checkAvatarUrl(avatarUrl);
      const { client, group, expectedParent } = await adminGroup(groupId);
      const matches = () =>
        (messageRetention === undefined ||
          messageRetention === group.snapshot.groupData?.messageRetention) &&
        (avatarUrl === undefined ||
          (avatarUrl ? new URL(avatarUrl).href : "") ===
            group.snapshot.groupData?.avatarUrl) &&
        (name === undefined || group.snapshot.groupData?.name === name) &&
        (description === undefined ||
          group.snapshot.groupData?.description === description);
      if (!matches()) {
        const response = await asAdmin(
          client.groups.commit(groupId, {
            expectedParent,
            extraProposals: [
              Proposals.proposeUpdateMetadata({
                name,
                description,
                avatarUrl,
                messageRetention,
              }),
            ],
          }),
        );
        if (!Object.values(response).some((r) => r.ok) || !matches())
          throw new Error(
            "Metadata change is pending. Check group info before retrying",
          );
      }
      return groupDto(group);
    },
    "invite.send": async ({
      groupId,
      pubkey,
      relays = [],
    }: {
      groupId: string;
      pubkey: string;
      /** Relay hints for the recipient, e.g. from an nprofile. */
      relays?: string[];
    }) => {
      requirePubkey(pubkey);
      const { client, group, actor: actorPubkey } = await adminGroup(groupId);
      if (group.snapshot.members.includes(pubkey))
        throw badRequest("The recipient is already a group member");
      const { network } = await getLive();
      network.addRelayHints(pubkey, relays);
      const candidates = await network.getKeyPackages(pubkey);
      if (!candidates.length)
        throw new Error("No published key package found for recipient");
      candidates.sort(
        (a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id),
      );
      let intent: ReturnType<typeof createInviteIntent> | undefined;
      let keyPackageEventId: string | undefined;
      for (const keyPackageEvent of candidates) {
        if (!group.evaluateKeyPackage(keyPackageEvent).eligible) continue;
        try {
          intent = createInviteIntent({ keyPackageEvent, actorPubkey });
          keyPackageEventId = keyPackageEvent.id;
          break;
        } catch {
          // A malformed publication in one device slot does not invalidate the others.
        }
      }
      if (!intent)
        throw new Error(
          "No eligible key package found for recipient in this group",
        );
      const [result] = await asAdmin(client.groups.send(groupId, intent));
      // An acknowledged Add commit and delivery of its Welcome have separate outcomes.
      const delivery = result?.welcomeDelivery;
      const recipient =
        delivery?.kind === "attempted"
          ? delivery.outcomes.find((o) => o.recipient.pubkey === pubkey)
          : undefined;
      if (recipient?.kind !== "succeeded") {
        throw new Error(
          recipient?.kind === "failed"
            ? "Welcome delivery failed: " + recipient.error
            : "Welcome delivery was not confirmed",
        );
      }
      // Relays holding the Welcome; whether the recipient fetched it is unknowable.
      return {
        ...groupDto(group),
        welcome: {
          pubkey,
          keyPackageEventId,
          ...relayOutcomes(Object.values(recipient.response)),
        },
      };
    },
    "invite.preview": async ({ inviteId }: { inviteId: string }) => {
      const { client } = await getLive();
      const { epoch, ...preview } = await client.previewWelcome(
        await unread(client, inviteId),
      );
      // The epoch the Welcome was issued at; the group may have moved on since.
      return { ...preview, inviteId, welcomeEpoch: epoch?.toString() };
    },
    "invite.accept": async ({ inviteId }: { inviteId: string }) => {
      const { client } = await getLive();
      const welcomeRumor = await unread(client, inviteId);
      const { group, consumedKeyPackageRef, replacementKeyPackage } =
        await client.joinGroupFromWelcome({ welcomeRumor });
      await client.invites.markAsRead(inviteId);
      return {
        ...groupDto(group),
        // Joining consumed a key package; without a replacement, run key-package ensure.
        keyPackage: {
          consumed: consumedKeyPackageRef
            ? bytesToHex(consumedKeyPackageRef)
            : null,
          replacement: replacementKeyPackage
            ? bytesToHex(replacementKeyPackage.keyPackageRef)
            : null,
        },
      };
    },
    "profile.set": async ({ name }: { name: string }) => {
      if (typeof name !== "string" || !name.trim())
        throw badRequest("Expected a profile name");
      return (await getLive()).network.setProfile({ name });
    },
    "profile.get": async ({ pubkey }: { pubkey?: string } = {}) => {
      const live = await getLive();
      return live.network.getProfile(requirePubkey(pubkey ?? live.pubkey));
    },
    "message.send": async ({
      groupId,
      content,
    }: {
      groupId: string;
      content: string;
    }) => {
      if (typeof content !== "string" || !content.length)
        throw badRequest("Expected a message");
      const { client, pubkey } = await getLive();
      const now = Date.now();
      const rumor = createChatRumor({
        pubkey,
        content,
        // Separate authoring actions can share the same text and millisecond.
        created_at: Math.floor(now / 1000),
        tags: [
          ["ms", String(now % 1000)],
          ["client-message-id", crypto.randomUUID()],
        ],
      });
      return publish(client, groupId, rumor);
    },
    "message.reply": (input: Target & { content: string }) =>
      targeted("reply", input),
    "message.react": (input: Target & { content: string }) =>
      targeted("react", input),
    "message.reactions": async (input: Target) => {
      const { client } = await getLive();
      const { group } = await retainedChat(client, input);
      const rows = await group.database.messages.query({
        kinds: [7],
        "#e": [input.messageId],
      });
      return rows
        .filter(
          (row) =>
            !isMessageExpired(row) &&
            row.tags.filter(([tag]) => tag === "e").at(-1)?.[1] ===
              input.messageId,
        )
        .map((row) => ({
          reactionId: row.id,
          author: row.pubkey,
          reaction: row.content,
          createdAt: row.createdAt,
        }));
    },
    "message.list": async ({
      groupId,
      limit = 50,
    }: {
      groupId: string;
      limit?: number;
    }) => {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
        throw badRequest("Expected a limit between 1 and 1000");
      const { client } = await getLive();
      const group = await client.groups.get(groupId);
      const messages = group.database.messages;
      let rows = await messages.query({ kinds: [9], limit });
      if (rows.length === limit) {
        // The storage limit breaks same-second ties by ID. Include the complete boundary second.
        const second = rows[rows.length - 1].createdAt;
        const boundary = await messages.query({
          kinds: [9],
          since: second,
          until: second,
        });
        rows = rows.filter((row) => row.createdAt > second).concat(boundary);
      }
      return Promise.all(
        rows
          .filter((row) => !isMessageExpired(row))
          .sort(
            (a, b) => chatTimeMs(b) - chatTimeMs(a) || a.id.localeCompare(b.id),
          )
          .slice(0, limit)
          .map(async (row) => ({
            groupId,
            messageId: row.id,
            author: row.pubkey,
            createdAt: row.createdAt,
            createdAtMs: chatTimeMs(row),
            content: row.content,
            attachments: attachmentSummaries(row.tags),
            ...(await replyContext(row.tags, messages)),
          })),
      );
    },
    "media.set-endpoints": async ({
      groupId,
      urls,
    }: {
      groupId: string;
      urls: string[];
    }) => {
      const wanted = mediaEndpoints(urls);
      const { client, group, expectedParent } = await adminGroup(groupId);
      const matches = () => {
        const actual = group.snapshot.groupData?.encryptedMedia;
        return (
          actual?.defaultBlobEndpoints.length === wanted.length &&
          actual.defaultBlobEndpoints.every(
            (e, i) => e.locatorKind === "blossom-v1" && e.baseUrl === wanted[i],
          )
        );
      };
      if (!matches()) {
        const response = await asAdmin(
          client.groups.commit(groupId, {
            expectedParent,
            extraProposals: [Proposals.proposeSetMediaEndpoints(wanted)],
          }),
        );
        if (!Object.values(response).some((r) => r.ok) || !matches())
          throw new Error(
            "Media server change is pending. Check group info before retrying",
          );
      }
      return groupDto(group);
    },
    "media.send": async (
      {
        groupId,
        files,
        caption,
      }: { groupId: string; files: MediaSendFileParam[]; caption?: string },
      signal?: AbortSignal,
    ) => {
      if (!Array.isArray(files) || !files.length)
        throw badRequest("Expected at least one file");
      let total = 0;
      for (const file of files) {
        const info = await stat(file.path).catch(() => undefined);
        if (!info?.isFile())
          throw badRequest(`Not a readable file: ${terminalSafe(file.path)}`);
        if (!info.size)
          throw badRequest(`File is empty: ${terminalSafe(file.path)}`);
        total += info.size;
      }
      if (total > MAX_MEDIA_BLOB_BYTES - 16)
        throw badRequest(
          `Files total ${total} bytes; one message holds at most ${MAX_MEDIA_BLOB_BYTES - 16}`,
        );
      const { client } = await getLive();
      const data: MediaSendFile[] = [];
      for (const file of files)
        data.push({
          // A Buffer is a Uint8Array; avoid another copy of a large file.
          data: await readFile(file.path),
          filename: file.filename,
          type: file.type,
        });
      const sent = await client.media.send(groupId, data, {
        caption,
        tags: [["client-message-id", crypto.randomUUID()]],
        signal,
      });
      const { relays, failedRelays } = relayOutcomes(
        sent.results.flatMap((r) => Object.values(r.response)),
      );
      if (!relays.length)
        throw new Error(
          `No relay acknowledged media message ${sent.messageId}. Check message list before resending`,
        );
      return {
        groupId,
        messageId: sent.messageId,
        attachments: sent.attachments.map((a, index) => ({
          index,
          filename: terminalSafe(a.filename),
          mediaType: a.mediaType,
          size: (data[index]!.data as Uint8Array).length,
          plaintextSha256: a.plaintextSha256,
          ciphertextSha256: a.ciphertextSha256,
          servers: a.locators.map((l) => l.value),
        })),
        relays,
        failedRelays,
      };
    },
    "media.list": async ({ groupId }: { groupId: string }) => {
      const { client } = await getLive();
      return (await client.media.list(groupId)).map((item) => ({
        groupId,
        messageId: item.messageId,
        index: item.attachmentIndex,
        author: item.sender,
        createdAt: item.createdAt,
        status: item.outcome,
        filename:
          item.filename === undefined ? null : terminalSafe(item.filename),
        mediaType: item.mediaType ?? null,
        plaintextSha256: item.plaintextSha256 ?? null,
        cached: item.cached,
        size: item.size ?? null,
        caption: item.caption,
        ...(item.rejection ? { invalid: item.rejection } : {}),
      }));
    },
    "media.download": async (
      {
        groupId,
        messageId,
        index = 0,
        output,
        directory,
      }: {
        groupId: string;
        messageId: string;
        index?: number;
        /** Absolute file or existing directory path. */
        output?: string;
        /** Absolute directory for the default file name. */
        directory: string;
      },
      signal?: AbortSignal,
    ) => {
      if (!Number.isSafeInteger(index) || index < 0)
        throw badRequest("Expected a non-negative attachment index");
      const { client } = await getLive();
      const file = await client.media
        .download(groupId, messageId, index, { signal })
        .catch(mediaError);
      // Room for the temporary suffix of an explicit --output file.
      const name = safeMediaFilename(file.attachment, { maxBytes: 200 });
      const target =
        output === undefined
          ? join(directory, name)
          : (await stat(output).catch(() => undefined))?.isDirectory()
            ? join(output, name)
            : output;
      // A derived name never replaces an existing file; --output FILE does,
      // through a private temporary file so the plaintext is never readable
      // under the old file's permissions or left half-written.
      const explicit = target === output;
      const temp = explicit ? `${target}.${crypto.randomUUID()}.part` : target;
      try {
        await writeFile(temp, file.data, { mode: 0o600, flag: "wx" });
        if (explicit) await rename(temp, target);
      } catch (error) {
        if (explicit) await rm(temp, { force: true });
        if ((error as NodeJS.ErrnoException).code === "EEXIST")
          throw new RpcError(
            "FILE_EXISTS",
            `${terminalSafe(target)} already exists. Pass --output PATH to choose another file`,
          );
        throw error;
      } finally {
        // Our own copy of the plaintext: don't leave it in the daemon's memory.
        file.data.fill(0);
      }
      return {
        groupId,
        messageId,
        index,
        filename: terminalSafe(file.attachment.filename),
        mediaType: file.attachment.mediaType,
        size: file.size,
        plaintextSha256: file.attachment.plaintextSha256,
        source: file.source,
        path: terminalSafe(target),
      };
    },
    "media.cache.usage": async ({ groupId }: { groupId?: string }) => {
      const { client } = await getLive();
      return {
        groupId: groupId ?? null,
        ...(await client.media.usage(groupId)),
      };
    },
    "media.cache.rm": async ({
      groupId,
      messageId,
      index = 0,
    }: {
      groupId: string;
      messageId: string;
      index?: number;
    }) => {
      if (!Number.isSafeInteger(index) || index < 0)
        throw badRequest("Expected a non-negative attachment index");
      const { client } = await getLive();
      const removed = await client.media.has(groupId, messageId, index);
      await client.media.delete(groupId, messageId, index);
      return { groupId, messageId, index, removed };
    },
    "media.cache.clear": async ({ groupId }: { groupId?: string }) => {
      const { client } = await getLive();
      const { entries, bytes } = await client.media.usage(groupId);
      await client.media.clear(groupId);
      return { groupId: groupId ?? null, removed: entries, bytes };
    },
    "media.cache.evict": async ({
      maxBytes,
      olderThanMs,
    }: {
      maxBytes?: number;
      olderThanMs?: number;
    }) => {
      for (const value of [maxBytes, olderThanMs])
        if (value !== undefined && (!Number.isSafeInteger(value) || value < 0))
          throw badRequest("Expected a non-negative size and age");
      if (maxBytes === undefined && olderThanMs === undefined)
        throw badRequest("Expected maxBytes or olderThanMs");
      const { client } = await getLive();
      return client.media.evict({
        ...(maxBytes !== undefined ? { maxBytes } : {}),
        ...(olderThanMs !== undefined ? { olderThan: olderThanMs } : {}),
      });
    },
    "media.cache.sweep": async ({ groupId }: { groupId?: string }) => {
      const { client } = await getLive();
      return {
        groupId: groupId ?? null,
        ...(await client.media.sweep(groupId)),
      };
    },
  };
}
