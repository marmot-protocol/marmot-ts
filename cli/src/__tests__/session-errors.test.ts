import { describe, expect, it, vi } from "vitest";

vi.mock("@internet-privacy/marmot-ts/client", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createInviteIntent: vi.fn(() => ({ kind: "commit" })),
}));
import { relayFailures } from "../network.js";
import {
  NOT_ADMIN_MESSAGE,
  protocolMethods,
  type LiveSession,
} from "../protocol-session.js";

const me = "a".repeat(64);
const member = "d".repeat(64);
const outsider = "e".repeat(64);
const groupId = "1".repeat(64);

function setup({ admin = true } = {}) {
  const group = {
    idStr: groupId,
    relays: ["wss://relay.example"],
    session: { parentToken: "parent" },
    snapshot: {
      members: [me, member],
      groupData: { adminPubkeys: admin ? [me] : [member] },
    },
  };
  const client = {
    groups: {
      get: vi.fn(async () => group),
      send: vi.fn(),
      commit: vi.fn(),
    },
    invites: { getUnread: vi.fn(async () => []) },
    keyPackages: { ensurePublished: vi.fn() },
  };
  const network = {
    advertiseInbox: vi.fn(async () => undefined),
    getKeyPackages: vi.fn(async () => []),
    addRelayHints: vi.fn(),
  };
  const live = {
    client,
    network,
    pubkey: me,
    relays: ["wss://relay.example"],
  } as unknown as LiveSession;
  return {
    methods: protocolMethods(async () => live),
    group,
    client,
    network,
  };
}

describe("CLI session errors", () => {
  it("rejects empty and blank group names with BAD_REQUEST", async () => {
    const { methods } = setup();
    for (const name of ["", "   "])
      await expect(methods["group.create"]({ name })).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "Expected a group name",
      });
  });

  it("explains the UTF-8 byte limit for group names", async () => {
    const { methods, client } = setup();
    // 200 two-byte characters fit the character count but not the byte limit.
    const name = "é".repeat(200);
    await expect(methods["group.create"]({ name })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Group name is too long: 400 bytes, maximum 256 bytes (UTF-8)",
    });
    await expect(
      methods["group.update"]({ groupId, name: "x".repeat(300) }),
    ).rejects.toThrow("Group name is too long: 300 bytes");
    expect(client.groups.commit).not.toHaveBeenCalled();
  });

  it("rejects malformed and non-https avatar URLs cleanly", async () => {
    const { methods, client } = setup();
    await expect(
      methods["group.update"]({ groupId, avatarUrl: "not-a-url" }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Avatar URL must be a valid https:// URL",
    });
    await expect(
      methods["group.update"]({
        groupId,
        avatarUrl: "http://example.com/a.png",
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Avatar URL scheme must be https",
    });
    expect(client.groups.commit).not.toHaveBeenCalled();
  });

  it("says the recipient is already a member before looking up key packages", async () => {
    const { methods, network } = setup();
    await expect(
      methods["invite.send"]({ groupId, pubkey: member }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "The recipient is already a group member",
    });
    expect(network.getKeyPackages).not.toHaveBeenCalled();
  });

  it("refuses every admin-only command with the same message and code", async () => {
    const { methods, network } = setup({ admin: false });
    const refusals = [
      methods["invite.send"]({ groupId, pubkey: outsider }),
      methods["group.update"]({ groupId, name: "renamed" }),
      methods["group.promote"]({ groupId, pubkey: member }),
      methods["group.remove"]({ groupId, pubkey: member }),
      methods["group.set-relays"]({ groupId, relays: ["wss://other"] }),
    ];
    for (const refusal of refusals)
      await expect(refusal).rejects.toMatchObject({
        code: "NOT_ADMIN",
        message: NOT_ADMIN_MESSAGE,
      });
    expect(network.getKeyPackages).not.toHaveBeenCalled();
  });

  it("translates the engine's non-admin refusal", async () => {
    const { methods, client } = setup();
    client.groups.commit.mockRejectedValue(
      new Error(
        "Not a group admin. Non-admins may only commit a self-update-only or self_remove-only commit.",
      ),
    );
    await expect(
      methods["group.update"]({ groupId, name: "renamed" }),
    ).rejects.toMatchObject({ code: "NOT_ADMIN", message: NOT_ADMIN_MESSAGE });
  });

  it("keeps every group info key, as null, for a disbanded group", async () => {
    const { methods, group } = setup();
    Object.assign(group.snapshot, {
      status: "disbanded",
      groupData: null,
      members: [],
      epoch: 25n,
    });
    expect(await methods["group.info"]({ groupId })).toMatchObject({
      groupId,
      nostrGroupId: null,
      name: null,
      description: null,
      avatarUrl: null,
      retentionSeconds: null,
      status: "disbanded",
      members: [],
      adminPubkeys: null,
      relays: null,
      epoch: "25",
    });
  });

  it("points the last admin's self-demotion at disbanding", async () => {
    const { methods } = setup();
    await expect(
      methods["group.demote"]({ groupId, pubkey: me }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Promote another admin first, or disband the group",
    });
  });

  it("returns group state from self-update and the acknowledging relays from leave", async () => {
    const { methods, group, client } = setup();
    const ok = { ok: true, from: "wss://relay.example" };
    const refused = { ok: false, from: "wss://down.example" };
    Object.assign(group.snapshot.groupData, {
      nostrGroupId: new Uint8Array(32).fill(0xab),
    });
    Object.assign(group, {
      selfUpdate: vi.fn(async () => ({
        [ok.from]: ok,
        [refused.from]: refused,
      })),
    });
    Object.assign(client.groups, {
      leave: vi.fn(async () => ({ [ok.from]: ok, [refused.from]: refused })),
    });
    await expect(
      methods["group.self-update"]({ groupId }),
    ).resolves.toMatchObject({
      groupId,
      nostrGroupId: "ab".repeat(32),
      members: [me, member],
    });
    await expect(methods["group.leave"]({ groupId })).resolves.toEqual({
      groupId,
      relays: [ok.from],
      failedRelays: { [refused.from]: "rejected" },
    });
    (
      group as unknown as { selfUpdate: ReturnType<typeof vi.fn> }
    ).selfUpdate.mockResolvedValue({ [refused.from]: refused });
    await expect(methods["group.self-update"]({ groupId })).rejects.toThrow(
      "Self-update is pending",
    );
  });

  it("reports every relay's outcome for message send", async () => {
    const { methods, client } = setup();
    client.groups.send.mockResolvedValue([
      {
        response: {
          "wss://relay.example": { ok: true, from: "wss://relay.example" },
          "ws://127.0.0.1:9/": {
            ok: false,
            from: "ws://127.0.0.1:9/",
            uncertain: true,
            message: "no response yet",
          },
        },
      },
    ]);
    await expect(
      methods["message.send"]({ groupId, content: "hi" }),
    ).resolves.toMatchObject({
      groupId,
      relays: ["wss://relay.example"],
      failedRelays: { "ws://127.0.0.1:9/": "no response yet" },
    });
  });

  it("returns the group after an invite and the relays holding its Welcome", async () => {
    const { methods, client, network, group } = setup();
    const keyPackageEvent = { id: "k".repeat(64), created_at: 1 };
    network.getKeyPackages.mockResolvedValue([keyPackageEvent] as never);
    Object.assign(group, { evaluateKeyPackage: () => ({ eligible: true }) });
    Object.assign(group.snapshot, { epoch: 3n });
    client.groups.send.mockImplementation(async () => {
      group.snapshot.members.push(outsider);
      Object.assign(group.snapshot, { epoch: 4n });
      return [
        {
          response: {},
          welcomeDelivery: {
            kind: "attempted",
            outcomes: [
              {
                kind: "succeeded",
                recipient: { pubkey: outsider },
                response: {
                  "wss://relay.example": {
                    ok: true,
                    from: "wss://relay.example",
                  },
                  "wss://down.example": {
                    ok: false,
                    from: "wss://down.example",
                    message: "connection refused",
                  },
                },
              },
            ],
          },
        },
      ];
    });
    await expect(
      methods["invite.send"]({ groupId, pubkey: outsider }),
    ).resolves.toMatchObject({
      groupId,
      epoch: "4",
      members: [me, member, outsider],
      welcome: {
        pubkey: outsider,
        keyPackageEventId: keyPackageEvent.id,
        relays: ["wss://relay.example"],
        failedRelays: { "wss://down.example": "connection refused" },
      },
    });
  });

  it("labels the preview epoch as the Welcome's", async () => {
    const { methods, client } = setup();
    const inviteId = "f".repeat(64);
    client.invites.getUnread.mockResolvedValue([{ id: inviteId }] as never);
    Object.assign(client, {
      previewWelcome: vi.fn(async () => ({
        relays: [],
        group: null,
        epoch: 2n,
      })),
    });
    const preview = await methods["invite.preview"]({ inviteId });
    expect(preview).toMatchObject({ inviteId, welcomeEpoch: "2" });
    expect(preview).not.toHaveProperty("epoch");
  });

  it("names an unknown invite without invite-state jargon", async () => {
    const { methods } = setup();
    const inviteId = "f".repeat(64);
    for (const method of ["invite.preview", "invite.accept"] as const) {
      const error = await methods[method]({ inviteId }).catch((e) => e);
      expect(error.message).toBe(
        `Invite ${inviteId} not found. Run invite list to see pending invites`,
      );
      expect(error.message).not.toMatch(/unread/i);
    }
  });

  it("lists each relay and its reason when no relay takes the key package", async () => {
    const { methods, client } = setup();
    const error = Object.assign(
      new Error("No requested relay acknowledged the key package event"),
      {
        name: "KeyPackagePublishError",
        responses: {
          "wss://a.example": {
            ok: false,
            from: "wss://a.example",
            message: "connection refused",
          },
          "wss://b.example": {
            ok: false,
            from: "wss://b.example",
            message: "blocked: pow",
          },
        },
      },
    );
    client.keyPackages.ensurePublished.mockRejectedValue(error);
    await expect(methods["key-package.ensure"]()).rejects.toThrow(
      "No requested relay acknowledged the key package event: wss://a.example (connection refused), wss://b.example (blocked: pow)",
    );
  });
});

describe("relayFailures", () => {
  it("formats publish responses and request errors", () => {
    expect(
      relayFailures({
        "wss://a": { message: "timeout" },
        "wss://b": { error: new Error("connection refused") },
        "wss://c": {},
      }),
    ).toBe("wss://a (timeout), wss://b (connection refused), wss://c");
  });
});
