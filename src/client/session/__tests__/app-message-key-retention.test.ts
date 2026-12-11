import type { Rumor } from "applesauce-common/helpers/gift-wrap";
import { getEventHash } from "applesauce-core/helpers/event";
import {
  CiphersuiteImpl,
  appDataUpdateProposalType,
  createCommit,
  defaultCryptoProvider,
  defaultProposalTypes,
  getCiphersuiteImpl,
  joinGroup,
  unsafeTestingAuthenticationService,
} from "ts-mls";
import { describe, expect, it, vi } from "vitest";
import { messageRetentionEntry } from "../../../core/components/dictionary.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { GroupHistoryTree } from "../../../engine/history-tree.js";
import { groupTreeStore } from "../../storage/database/group-batch.js";
import { deserializeClientState } from "../../../core/client-state.js";

import { testAccount } from "../../../__tests__/helpers/test-accounts.js";
import { createCredential } from "../../../core/credential.js";
import { createSimpleGroup } from "../../../core/group.js";
import { serializeApplicationRumor } from "../../../core/group-message.js";
import { deserializeApplicationData } from "../../../core/application-rumor.js";
import { RumorDatabase } from "../../storage/database/message-database.js";
import { generateKeyPackage } from "../../../core/key-package.js";
import { memoryGroupDatabase } from "../../../__tests__/helpers/database.js";
import { GroupSession } from "../group-session.js";
import type { GroupSessionOptions } from "../group-session.js";
import { instrumentedDatabase } from "./instrumented-database.js";

// Receiver-side MLS secret retention. Both rows were seen live against an MDK
// (wn) sender: a message sent five commits before the marmot-ts member read
// it failed with "Cannot process message, epoch too old", and a 30-message
// burst fetched newest-first lost 19 messages to "Desired gen in the past".
// MDK delivers both (max_past_epochs 5, out_of_order_tolerance 100).

const ADMIN_ACCOUNT = testAccount(6);
const MEMBER_ACCOUNT = testAccount(9);
const ADMIN = ADMIN_ACCOUNT.pubkey;
const MEMBER = MEMBER_ACCOUNT.pubkey;

function chat(content: string, created_at = 1000): Uint8Array {
  const rumor: Rumor = {
    id: "",
    kind: 9,
    pubkey: MEMBER,
    created_at,
    content,
    tags: [],
  };
  rumor.id = getEventHash(rumor);
  return serializeApplicationRumor(rumor);
}

async function setup(
  adminOptions: Partial<
    Pick<GroupSessionOptions, "database" | "onApplicationMessage">
  > = {},
) {
  const impl: CiphersuiteImpl = await getCiphersuiteImpl(
    "MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519",
    defaultCryptoProvider,
  );
  const adminKp = await generateKeyPackage({
    credential: createCredential(ADMIN),
    ciphersuiteImpl: impl,
    signer: ADMIN_ACCOUNT.signer,
  });
  const { clientState } = await createSimpleGroup(adminKp, impl, "Test", {
    adminPubkeys: [ADMIN],
    relays: ["wss://relay.test"],
  });
  const memberKp = await generateKeyPackage({
    credential: createCredential(MEMBER),
    ciphersuiteImpl: impl,
    signer: MEMBER_ACCOUNT.signer,
  });
  const { newState: adminState, welcome } = await createCommit({
    context: {
      cipherSuite: impl,
      authService: unsafeTestingAuthenticationService,
    },
    state: clientState,
    wireAsPublicMessage: false,
    extraProposals: [
      {
        proposalType: defaultProposalTypes.add,
        add: { keyPackage: memberKp.publicPackage },
      },
    ],
    ratchetTreeExtension: true,
  });
  const memberState = await joinGroup({
    context: {
      cipherSuite: impl,
      authService: unsafeTestingAuthenticationService,
    },
    welcome: welcome!.welcome,
    keyPackage: memberKp.publicPackage,
    privateKeys: memberKp.privatePackage,
    ratchetTree: undefined,
  });
  const session = (
    state: typeof adminState,
    options: typeof adminOptions = {},
  ) =>
    new GroupSession({
      state,
      ciphersuite: impl,
      database: memoryGroupDatabase(),
      ...options,
    });
  return {
    admin: session(adminState, adminOptions),
    member: session(memberState),
  };
}

async function advanceEpochs(admin: GroupSession, count: number) {
  for (let i = 0; i < count; i++) {
    const effects = await admin.send({
      kind: "commit",
      actorPubkey: ADMIN,
      extraProposals: [],
    });
    const work = effects.publish[0];
    if (work.kind !== "groupEvolution") throw new Error("expected commit");
    admin.confirmPublished(work.pending);
  }
}

async function ingestAll(
  session: GroupSession,
  envelopes: Parameters<GroupSession["ingest"]>[0],
) {
  const results = [];
  for await (const result of session.ingest(envelopes)) results.push(result);
  return results;
}

async function changeRetention(
  admin: GroupSession,
  member: GroupSession,
  duration: bigint,
) {
  const component = messageRetentionEntry(duration);
  const work = (
    await admin.send({
      kind: "commit",
      actorPubkey: ADMIN,
      extraProposals: [
        {
          proposalType: appDataUpdateProposalType,
          appDataUpdate: {
            componentId: component.componentId,
            operation: "update",
            update: component.data,
          },
        },
      ],
    })
  ).publish[0];
  if (work.kind !== "groupEvolution") throw new Error("expected commit");
  admin.confirmPublished(work.pending);
  expect(
    (await ingestAll(member, [work.envelope])).some(
      (r) => r.kind === "processed",
    ),
  ).toBe(true);
}

describe("app-message key retention", () => {
  it.each(["admission", "handoff"])(
    "does not surface a delivery when unloaded during the %s pin read",
    async (phase) => {
      const onApplicationMessage = vi.fn();
      const { admin, member } = await setup({ onApplicationMessage });
      try {
        const work = await member.send({
          kind: "applicationMessage",
          payload: chat("in flight"),
        });
        let entered!: () => void;
        let resume!: () => void;
        const waiting = new Promise<void>((resolve) => {
          entered = resolve;
        });
        const gate = new Promise<void>((resolve) => {
          resume = resolve;
        });
        const get = vi.spyOn(admin.database.messageRetention, "get");
        if (phase === "handoff") get.mockResolvedValueOnce(undefined);
        get.mockImplementationOnce(async () => {
          entered();
          await gate;
          return undefined;
        });
        const ingest = ingestAll(admin, [work.publish[0].envelope]);
        await waiting;
        admin.dispose();
        resume();
        await expect(ingest).rejects.toThrow("Group unloaded");
        expect(onApplicationMessage).not.toHaveBeenCalled();
      } finally {
        admin.dispose();
        member.dispose();
      }
    },
  );
  it("arms a single idle timer per loaded group and cancels it on disposal", async () => {
    const { admin, member } = await setup();
    await changeRetention(admin, member, 60n);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const now = Math.floor(Date.now() / 1000);
      for (const delay of [10, 0, 20])
        await member.send({
          kind: "applicationMessage",
          payload: chat(`timer ${delay}`, now + delay),
        });
      expect(vi.getTimerCount()).toBe(1);
      member.dispose();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      admin.dispose();
      member.dispose();
      vi.useRealTimers();
    }
  });
  it("withholds plaintext from callbacks and ingest results when persistence crosses the deadline", async () => {
    const store = instrumentedDatabase();
    const onApplicationMessage = vi.fn();
    const { admin, member } = await setup({
      database: store.db,
      onApplicationMessage,
    });
    try {
      await changeRetention(admin, member, 15n);
      const createdAt = Math.floor(Date.now() / 1000);
      vi.useFakeTimers({ toFake: ["Date"] });
      const work = await member.send({
        kind: "applicationMessage",
        payload: chat("slow write", createdAt),
      });
      store.onCommit((ops) => {
        if (ops.some((op) => op.key.startsWith("message:")))
          vi.setSystemTime((createdAt + 15) * 1000);
      });
      expect(
        (await ingestAll(admin, [work.publish[0].envelope]))[0],
      ).toMatchObject({ kind: "skipped", reason: "expired-message" });
      expect(onApplicationMessage).not.toHaveBeenCalled();
      await admin.readyForHistory();
      expect(await store.db.messages.all!()).toEqual([]);
    } finally {
      admin.dispose();
      member.dispose();
      vi.useRealTimers();
    }
  });
  it("pins sent and delayed deliveries to the source epoch and never resurrects a duplicate after expiry", async () => {
    const { admin, member } = await setup();
    await changeRetention(admin, member, 5n);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const createdAt = Math.floor(Date.now() / 1000);
      vi.setSystemTime(createdAt * 1000);
      const payload = chat("pinned plaintext", createdAt);
      // Optimistic local rows carry no source evidence; the first authenticated
      // delivery must pin them just as it would a newly inserted projection.
      for (const session of [admin, member]) {
        const rumor = deserializeApplicationData(payload);
        await new RumorDatabase(session.database).add(rumor);
        expect(
          await session.database.messageRetention.get(rumor.id),
        ).toBeUndefined();
      }
      const send = (data: Uint8Array) =>
        member.send({ kind: "applicationMessage", payload: data });
      const sent = await send(payload);
      const late = await send(chat("late first delivery", createdAt));
      await changeRetention(admin, member, 0n);
      expect(
        (await ingestAll(admin, [sent.publish[0].envelope]))[0]?.kind,
      ).toBe("processed");
      for (const group of [member, admin]) {
        expect(await group.database.messages.query({})).toContainEqual(
          expect.objectContaining({
            content: "pinned plaintext",
            expiresAt: String(createdAt + 5),
          }),
        );
      }
      await vi.advanceTimersByTimeAsync(5000);
      for (const group of [member, admin]) {
        expect(await group.database.messages.all!()).toEqual([]);
        expect(await group.database.deliveries.withEvidence()).toEqual([]);
        expect(await group.database.deliveries.withWitness()).not.toHaveLength(
          0,
        );
      }
      expect(
        (await ingestAll(admin, [late.publish[0].envelope]))[0],
      ).toMatchObject({ kind: "skipped", reason: "expired-message" });
      const duplicate = await send(payload);
      expect(
        duplicate.publish[0].envelope.tags.some(
          (tag) => tag[0] === "expiration",
        ),
      ).toBe(false);
      expect(
        (await ingestAll(admin, [duplicate.publish[0].envelope]))[0],
      ).toMatchObject({ kind: "skipped", reason: "expired-message" });
      for (const group of [member, admin]) {
        expect(await group.database.messages.all!()).toEqual([]);
        expect(await group.database.deliveries.withEvidence()).toEqual([]);
      }
    } finally {
      member.dispose();
      admin.dispose();
      vi.useRealTimers();
    }
  });
  it("backfills a legacy delivery from its retained source and restores only its ciphertext witness after expiry", async () => {
    const { admin, member } = await setup();
    await changeRetention(admin, member, 20n);
    const createdAt = Math.floor(Date.now() / 1000);
    const work = await member.send({
      kind: "applicationMessage",
      payload: chat("legacy", createdAt),
    });
    await ingestAll(admin, [work.publish[0].envelope]);
    await changeRetention(admin, member, 0n);
    await admin.save(true);
    const db = admin.database;
    const restart = async () =>
      new GroupSession({
        database: db,
        state: deserializeClientState((await db.group()).state!),
        ciphersuite: admin.ciphersuite,
        historyTree: await GroupHistoryTree.load(
          groupTreeStore(db),
          bytesToHex(admin.id),
        ),
      });
    admin.dispose();
    member.dispose();
    await db.transaction(async (tx) => {
      await tx.messageRetention.clear();
      for (const {
        expiresAt: _deadline,
        ...legacy
      } of await tx.messages.allForCleanup())
        await tx.messages.put(legacy);
      for (const {
        expiresAt: _deadline,
        ...legacy
      } of await tx.deliveries.withEvidence())
        await tx.deliveries.put(legacy);
    });
    vi.useFakeTimers();
    vi.setSystemTime((createdAt + 21) * 1000);
    try {
      for (let i = 0; i < 2; i++) {
        const session = await restart();
        try {
          await session.readyForHistory();
          await session.save(true);
          expect(await db.messages.all!()).toEqual([]);
          expect(await db.deliveries.withEvidence()).toEqual([]);
          const [redacted] = await db.deliveries.withWitness();
          expect(redacted?.witness?.id).toBe(work.publish[0].envelope.id);
          expect(await db.messageRetention.get(redacted!.rumorId)).toBe(
            String(createdAt + 20),
          );
        } finally {
          session.dispose();
        }
      }
    } finally {
      vi.useRealTimers();
    }
  });
  it("delivers a message from app_payload_past_epoch_limit (5) epochs back", async () => {
    const { admin, member } = await setup();
    const sent = await member.send({
      kind: "applicationMessage",
      payload: chat("sent at the old epoch"),
    });

    await advanceEpochs(admin, 5);

    const results = await ingestAll(admin, [sent.publish[0].envelope]);
    expect(results.map((r) => r.kind)).toEqual(["processed"]);
  });

  it("delivers a 30-message burst fetched newest-first", async () => {
    const { admin, member } = await setup();
    const envelopes = [];
    for (let i = 0; i < 30; i++) {
      const sent = await member.send({
        kind: "applicationMessage",
        payload: chat(`burst ${i}`),
      });
      envelopes.push(sent.publish[0].envelope);
    }
    envelopes.reverse();

    const results = [];
    for (const envelope of envelopes)
      results.push(...(await ingestAll(admin, [envelope])));
    expect(results.filter((r) => r.kind === "processed")).toHaveLength(30);
  });
});
