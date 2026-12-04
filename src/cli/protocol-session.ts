import {
  MarmotClient,
  Proposals,
  createApplicationMessageIntent,
  createChatRumor,
  createInviteIntent,
  type MarmotGroup,
} from "@internet-privacy/marmot-ts/client";
import { bytesToHex } from "@noble/hashes/utils.js";
import { chatTimeMs } from "./chat-time.js";
import type { CliNetwork } from "./network.js";

export interface LiveSession {
  client: MarmotClient;
  network: CliNetwork;
  pubkey: string;
  relays: string[];
}

function groupDto(group: MarmotGroup) {
  const snapshot = group.snapshot;
  return {
    groupId: group.idStr,
    name: snapshot.groupData?.name,
    description: snapshot.groupData?.description,
    avatarUrl: snapshot.groupData?.avatarUrl,
    retentionSeconds: snapshot.groupData?.messageRetention?.toString(),
    status: snapshot.status,
    members: snapshot.members,
    adminPubkeys: snapshot.groupData?.adminPubkeys,
    relays: snapshot.groupData?.relays,
    epoch: String(snapshot.epoch),
    convergence: snapshot.convergenceStatus,
  };
}

function requirePubkey(value: string) {
  if (!/^[0-9a-f]{64}$/.test(value))
    throw new Error("Expected a full lowercase hexadecimal public key");
  return value;
}

export function protocolMethods(getLive: () => Promise<LiveSession>) {
  async function unread(client: MarmotClient, id: string) {
    const invite = (await client.invites.getUnread()).find(
      (entry) => entry.id === id,
    );
    if (!invite) throw new Error("Unread invite not found");
    return invite;
  }
  async function getGroup({ groupId }: { groupId: string }) {
    return (await getLive()).client.groups.get(groupId);
  }
  async function adminGroup(groupId: string) {
    const { client, pubkey: actor } = await getLive();
    const group = await client.groups.get(groupId);
    const data = group.snapshot.groupData;
    if (!data?.adminPubkeys.includes(actor))
      throw new Error(
        "Only group admins can change group settings or membership",
      );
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
      throw new Error("Use group leave to leave your own group");
    if (!group.snapshot.members.includes(pubkey))
      throw new Error("The recipient is not a group member");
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
      if (!adminPubkeys.length) throw new Error("Promote another admin first");
      proposals.push(Proposals.proposeUpdateMetadata({ adminPubkeys }));
    }
    if (proposals.length) {
      const response = await client.groups.commit(groupId, {
        expectedParent,
        extraProposals: proposals,
      });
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
      const pkg = await client.keyPackages.ensurePublished({ relays });
      return {
        ref: bytesToHex(pkg.keyPackageRef),
        identifier: pkg.identifier,
        relays: pkg.publicationRelays,
      };
    },
    "group.create": async ({ name }: { name: string }) => {
      if (typeof name !== "string" || !name.trim())
        throw new Error("Expected a group name");
      const { client, relays } = await getLive();
      return groupDto(await client.groups.create(name, { relays }));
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
      const { client, pubkey } = await getLive();
      const group = await client.groups.get(groupId);
      const expectedParent = group.session.parentToken;
      const policy = group.snapshot.groupData;
      if (!policy?.adminPubkeys.includes(pubkey))
        throw new Error("Only group admins can change relays");
      const matches = () => {
        const actual = group.relays;
        return (
          actual?.length === relays.length &&
          relays.every((r) => actual.includes(r))
        );
      };
      if (!matches()) {
        const response = await client.groups.commit(groupId, {
          expectedParent,
          extraProposals: [Proposals.proposeUpdateMetadata({ relays })],
        });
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
    "group.admins": async (params: { groupId: string }) =>
      (await getGroup(params)).snapshot.groupData?.adminPubkeys ?? [],
    "group.relays": async (params: { groupId: string }) =>
      (await getGroup(params)).relays ?? [],
    "group.self-update": async (params: { groupId: string }) =>
      (await getGroup(params)).selfUpdate(),
    "group.enable-disbanding": async (params: { groupId: string }) => {
      const result = await (await getGroup(params)).enableDisbanding();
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
      if (!confirm) throw new Error("Pass --confirm to disband permanently");
      const result = await (await getGroup({ groupId })).disband();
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
      return client.groups.leave(groupId);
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
        throw new Error("Supply at least one group metadata field");
      if (retention !== undefined && !/^\d{1,20}$/.test(retention))
        throw new Error("Expected retention in whole seconds");
      const messageRetention =
        retention === undefined ? undefined : BigInt(retention);
      if (
        messageRetention !== undefined &&
        messageRetention > 0xffffffffffffffffn
      )
        throw new Error("Retention exceeds the maximum duration");
      if (name !== undefined && !name.trim())
        throw new Error("Expected a group name");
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
        const response = await client.groups.commit(groupId, {
          expectedParent,
          extraProposals: [
            Proposals.proposeUpdateMetadata({
              name,
              description,
              avatarUrl,
              messageRetention,
            }),
          ],
        });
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
    }: {
      groupId: string;
      pubkey: string;
    }) => {
      const { client, network, pubkey: actorPubkey } = await getLive();
      const candidates = await network.getKeyPackages(requirePubkey(pubkey));
      if (!candidates.length)
        throw new Error("No published key package found for recipient");
      const group = await client.groups.get(groupId);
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
      const [result] = await client.groups.send(groupId, intent);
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
      return {
        groupId,
        pubkey,
        keyPackageEventId,
        relays: Object.values(recipient.response)
          .filter((r) => r.ok)
          .map((r) => r.from),
      };
    },
    "invite.preview": async ({ inviteId }: { inviteId: string }) => {
      const { client } = await getLive();
      const preview = await client.previewWelcome(
        await unread(client, inviteId),
      );
      return { ...preview, inviteId, epoch: preview.epoch?.toString() };
    },
    "invite.accept": async ({ inviteId }: { inviteId: string }) => {
      const { client } = await getLive();
      const welcomeRumor = await unread(client, inviteId);
      const { group } = await client.joinGroupFromWelcome({ welcomeRumor });
      await client.invites.markAsRead(inviteId);
      return groupDto(group);
    },
    "profile.set": async ({ name }: { name: string }) => {
      if (typeof name !== "string" || !name.trim())
        throw new Error("Expected a profile name");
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
        throw new Error("Expected a message");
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
      const results = await client.groups.send(
        groupId,
        createApplicationMessageIntent(rumor),
      );
      const acknowledged = results
        .flatMap((r) => Object.values(r.response))
        .filter((r) => r.ok)
        .map((r) => r.from);
      if (!acknowledged.length)
        throw new Error("No relay acknowledged the message");
      return { groupId, messageId: rumor.id, relays: acknowledged };
    },
    "message.list": async ({
      groupId,
      limit = 50,
    }: {
      groupId: string;
      limit?: number;
    }) => {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
        throw new Error("Expected a limit between 1 and 1000");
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
      return rows
        .sort(
          (a, b) => chatTimeMs(b) - chatTimeMs(a) || a.id.localeCompare(b.id),
        )
        .slice(0, limit)
        .map((row) => ({
          groupId,
          messageId: row.id,
          author: row.pubkey,
          createdAt: row.createdAt,
          createdAtMs: chatTimeMs(row),
          content: row.content,
        }));
    },
  };
}
