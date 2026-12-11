import { bytesToHex } from "@noble/hashes/utils.js";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  defaultCryptoProvider,
  defaultProposalTypes,
  getCiphersuiteImpl,
  joinGroup,
} from "ts-mls";
import { marmotAuthService } from "../../../core/auth-service.js";
import { encryptedMediaBlossomDefault } from "../../../core/components/encrypted-media-v2.js";
import { createCredential } from "../../../core/credential.js";
import { createSimpleGroup } from "../../../core/group.js";
import { generateKeyPackage } from "../../../core/key-package.js";
import {
  memoryDatabase,
  memoryGroupDatabase,
} from "../../../__tests__/helpers/database.js";
import { MockNetwork } from "../../../__tests__/helpers/mock-network.js";
import { testAccount } from "../../../__tests__/helpers/test-accounts.js";
import { MarmotGroup } from "../../group/marmot-group.js";
import {
  prepareMediaMessage,
  type MediaBlobTransport,
} from "../../group/media-transfer.js";
import {
  confirmPublicationRetention,
  linkPublicationRetention,
} from "../../runtime/publication-retention.js";
import { getEventHash } from "applesauce-core/helpers/event";
import type { Rumor } from "applesauce-common/helpers/gift-wrap";
import { createApplicationMessageIntent } from "../../group/application-message.js";
import { testMediaManager } from "../../../__tests__/helpers/media-manager.js";
import { RumorDatabase } from "../../storage/database/message-database.js";
import { GroupRegistry } from "../../storage/group-registry.js";
import { MEDIA_SECRET_COMPONENT_ID as C } from "../../storage/media-secrets.js";

const files = [
  {
    blob: new Blob(["hello"], { type: "text/plain" }),
    metadata: { filename: "hello.txt" },
  },
];

async function setup() {
  const account = testAccount(6);
  const ciphersuite = await getCiphersuiteImpl(
    "MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519",
    defaultCryptoProvider,
  );
  const kp = await generateKeyPackage({
    credential: createCredential(account.pubkey),
    signer: account.signer,
    ciphersuiteImpl: ciphersuite,
  });
  const { clientState } = await createSimpleGroup(kp, ciphersuite, "Media", {
    relays: ["wss://relay.test"],
    encryptedMedia: encryptedMediaBlossomDefault([
      "http://localhost:1234/blobs",
    ]),
  });
  let now = 0;
  const options = {
    now: () => now,
    settlementQuiescenceMs: 1,
    database: memoryDatabase(),
    signer: account.signer,
    ciphersuite,
    network: new MockNetwork(),
    scheduler: { setTimer: () => 1, clearTimer() {} },
  };
  const { database } = await new GroupRegistry(options).prepare(clientState);
  const group = new MarmotGroup(clientState, { ...options, database });
  const blobs = new Map<string, Uint8Array>();
  const transport: MediaBlobTransport = {
    async upload({ data, ciphertextSha256 }) {
      const url = "http://localhost:1234/blobs/" + ciphertextSha256;
      blobs.set(url, data);
      return url;
    },
    async fetch({ url }) {
      const data = blobs.get(url);
      if (!data) throw new Error("Missing");
      return data;
    },
  };
  const advance = async (target = group) => {
    const effects = await target.session.send({ kind: "selfUpdate" });
    const work = effects.publish[0]!;
    if (work.kind !== "selfUpdate") throw new Error("Expected update");
    target.session.confirmPublished(work.pending);
  };
  const sendMedia = async (target = group) => {
    const prepared = await prepareMediaMessage(target, files, { transport });
    const effects = await target.session.send(prepared.intent);
    // Mark the message published so its state is no longer pinned.
    const runtime = {};
    linkPublicationRetention(runtime, target.session);
    for (const work of effects.publish)
      if (work.kind === "applicationMessage")
        confirmPublicationRetention(runtime, work.envelope.id);
    return { prepared, effects };
  };
  const settle = async (target = group) => {
    now += 100;
    await target.session.driveConvergence();
    await target.save(true);
  };
  const reopen = async () => new GroupRegistry(options).get(group.id);
  return { group, options, transport, advance, settle, sendMedia, reopen };
}

describe("media secret retention in the session", () => {
  it("references own media on send and keeps the secret across restarts", async () => {
    const { group, advance, settle, sendMedia, reopen } = await setup();
    let restarted: MarmotGroup | undefined;
    try {
      const sendTag = bytesToHex(group.state.confirmationTag);
      const { prepared } = await sendMedia();
      const refs = await group.database.mediaSecretRefs.byRumor(
        prepared.rumor.id,
      );
      expect(refs).toHaveLength(1);
      expect(refs[0]).toMatchObject({
        attachmentIndex: 0,
        epoch: Number(group.state.groupContext.epoch),
        ciphertextSha256: prepared.attachments[0]!.ciphertextSha256,
      });
      expect(refs[0]!.stateTag).toBe(sendTag);
      const secret = await group.database.mediaSecrets.get(
        C,
        refs[0]!.stateTag,
      );
      expect(secret?.secret).toHaveLength(32);
      // Past maxRewindCommits (5): the MLS state is pruned, the secret is not.
      for (let i = 0; i < 7; i++) {
        await advance();
        await settle();
      }
      expect(
        group.session
          .retainedStates()
          .some(
            (state) => bytesToHex(state.confirmationTag) === refs[0]!.stateTag,
          ),
      ).toBe(false);
      group.dispose();
      restarted = await reopen();
      expect(
        await restarted.database.mediaSecrets.get(C, refs[0]!.stateTag),
      ).toBeDefined();
    } finally {
      group.dispose();
      restarted?.dispose();
    }
  });

  it("references a received message to its delivery state", async () => {
    const { group, options, advance, sendMedia } = await setup();
    const member = testAccount(9);
    const kp = await generateKeyPackage({
      credential: createCredential(member.pubkey),
      signer: member.signer,
      ciphersuiteImpl: options.ciphersuite,
    });
    let peer: MarmotGroup | undefined;
    try {
      const effects = await group.session.send({
        kind: "commit",
        actorPubkey: await group.signer.getPublicKey(),
        extraProposals: [
          {
            proposalType: defaultProposalTypes.add,
            add: { keyPackage: kp.publicPackage },
          },
        ],
      });
      const add = effects.publish[0]!;
      if (add.kind !== "groupEvolution" || !add.welcome)
        throw new Error("Expected Welcome");
      group.session.confirmPublished(add.pending);
      const joined = await joinGroup({
        context: {
          cipherSuite: options.ciphersuite,
          authService: marmotAuthService,
        },
        welcome: add.welcome.welcome,
        keyPackage: kp.publicPackage,
        privateKeys: kp.privatePackage,
      });
      peer = new MarmotGroup(joined, {
        ...options,
        database: memoryGroupDatabase(),
        signer: member.signer,
      });
      const peerTag = bytesToHex(peer.state.confirmationTag);
      const { prepared, effects: sent } = await sendMedia(peer);
      const message = sent.publish[0]!;
      if (message.kind !== "applicationMessage")
        throw new Error("Expected attachment");
      // Delivered one commit late, from a retained state.
      await advance();
      for await (const _ of group.ingest([message.envelope]));
      await group.save(true);
      const refs = await group.database.mediaSecretRefs.byRumor(
        prepared.rumor.id,
      );
      expect(refs.map((ref) => ref.stateTag)).toEqual([peerTag]);
      const ours = await group.database.mediaSecrets.get(C, peerTag);
      const theirs = await peer.database.mediaSecrets.get(C, peerTag);
      expect(ours?.secret).toEqual(theirs?.secret);
    } finally {
      group.dispose();
      peer?.dispose();
    }
  });

  it("releases references when a message is removed or expires", async () => {
    const { group, sendMedia, reopen } = await setup();
    let restarted: MarmotGroup | undefined;
    try {
      const first = await sendMedia();
      const second = await sendMedia();
      const [ref] = await group.database.mediaSecretRefs.byRumor(
        first.prepared.rumor.id,
      );
      expect(
        await group.database.mediaSecretRefs.countByState(ref!.stateTag),
      ).toBe(2);
      await new RumorDatabase(group.database).remove(first.prepared.rumor.id);
      expect(
        await group.database.mediaSecretRefs.byRumor(first.prepared.rumor.id),
      ).toEqual([]);
      expect(
        await group.database.mediaSecrets.get(C, ref!.stateTag),
      ).toBeDefined();

      // The second message expires while the group is closed.
      await group.database.transaction(async (tx) => {
        const row = await tx.messages.get(second.prepared.rumor.id);
        await tx.messages.put({ ...row!, expiresAt: "1" });
      });
      group.dispose();
      restarted = await reopen();
      await restarted.session.readyForHistory();
      expect(
        await restarted.database.messages.get(second.prepared.rumor.id),
      ).toBeUndefined();
      expect(await restarted.database.mediaSecretRefs.all!()).toEqual([]);
      expect(
        await restarted.database.mediaSecrets.get(C, ref!.stateTag),
      ).toBeUndefined();
      expect(
        (await restarted.database.group()).mediaSecretsRetiredThroughEpoch,
      ).toBe(ref!.epoch);
    } finally {
      group.dispose();
      restarted?.dispose();
    }
  });

  it("retires every secret when local state is destroyed", async () => {
    const { group, sendMedia } = await setup();
    const database = group.database;
    await sendMedia();
    expect(await database.mediaSecrets.list()).toHaveLength(1);
    const retired: string[] = [];
    const original = database.transaction.bind(database);
    // Observe the purge before the database is dropped.
    (database as { transaction: typeof original }).transaction = (fn) =>
      original(async (tx) => {
        const result = await fn(tx);
        if ((await tx.group()).mediaSecretsRetiredThroughEpoch !== undefined)
          retired.push(
            String((await tx.group()).mediaSecretsRetiredThroughEpoch),
          );
        return result;
      });
    await group.session.destroyLocalState();
    expect(retired).toContain(String(Number.MAX_SAFE_INTEGER));
    group.dispose();
  });

  it("references retained messages once on the first open after upgrading", async () => {
    const { group, sendMedia, reopen } = await setup();
    let restarted: MarmotGroup | undefined;
    try {
      const { prepared } = await sendMedia();
      await group.save(true);
      // Simulate a database written before media secrets were kept.
      await group.database.transaction(async (tx) => {
        await tx.mediaSecretRefs.clear();
        for (const info of await tx.mediaSecrets.list())
          await tx.mediaSecrets.delete(info.componentId, info.stateTag);
        await tx.updateGroup({ mediaSecretsBackfilled: null });
      });
      group.dispose();
      restarted = await reopen();
      await restarted.session.readyForHistory();
      expect(
        await restarted.database.mediaSecretRefs.byRumor(prepared.rumor.id),
      ).toHaveLength(1);
      expect((await restarted.database.group()).mediaSecretsBackfilled).toBe(
        true,
      );
    } finally {
      group.dispose();
      restarted?.dispose();
    }
  });
});

/** Adds a member and returns their group, joined from the Welcome. */
async function addPeer(ctx: Awaited<ReturnType<typeof setup>>) {
  const { group, options } = ctx;
  const member = testAccount(9);
  const kp = await generateKeyPackage({
    credential: createCredential(member.pubkey),
    signer: member.signer,
    ciphersuiteImpl: options.ciphersuite,
  });
  const effects = await group.session.send({
    kind: "commit",
    actorPubkey: await group.signer.getPublicKey(),
    extraProposals: [
      {
        proposalType: defaultProposalTypes.add,
        add: { keyPackage: kp.publicPackage },
      },
    ],
  });
  const add = effects.publish[0]!;
  if (add.kind !== "groupEvolution" || !add.welcome)
    throw new Error("Expected Welcome");
  group.session.confirmPublished(add.pending);
  const joined = await joinGroup({
    context: {
      cipherSuite: options.ciphersuite,
      authService: marmotAuthService,
    },
    welcome: add.welcome.welcome,
    keyPackage: kp.publicPackage,
    privateKeys: kp.privatePackage,
  });
  return new MarmotGroup(joined, {
    ...options,
    database: memoryGroupDatabase(),
    signer: member.signer,
  });
}

describe("MediaManager with retained media secrets", () => {
  function manager(ctx: Awaited<ReturnType<typeof setup>>) {
    return testMediaManager({
      group: ctx.group,
      database: ctx.options.database,
      transport: ctx.transport,
    });
  }

  it("downloads an attachment received more than maxRewindCommits commits ago, after a restart", async () => {
    const ctx = await setup();
    const { group, advance, settle, sendMedia, reopen } = ctx;
    const { holder, media } = manager(ctx);
    let peer: MarmotGroup | undefined, restarted: MarmotGroup | undefined;
    try {
      peer = await addPeer(ctx);
      const { prepared, effects } = await sendMedia(peer);
      const message = effects.publish[0]!;
      if (message.kind !== "applicationMessage")
        throw new Error("Expected attachment");
      for await (const _ of group.ingest([message.envelope]));
      await group.save(true);
      for (let i = 0; i < 7; i++) {
        await advance();
        await settle();
      }
      // The MLS state it was sent in is gone: the old source path fails.
      expect(
        await group.session.mediaSourceForRumor(prepared.rumor.id),
      ).toBeUndefined();
      group.dispose();
      restarted = await reopen();
      holder.group = restarted;
      expect(await media.list(restarted.idStr)).toEqual([
        expect.objectContaining({
          messageId: prepared.rumor.id,
          kind: 9,
          outcome: "ok",
        }),
      ]);
      const file = await media.download(restarted.idStr, prepared.rumor.id, 0);
      expect(new TextDecoder().decode(file.data)).toBe("hello");
    } finally {
      group.dispose();
      peer?.dispose();
      restarted?.dispose();
    }
  });

  it("lists and downloads attachments on any message kind", async () => {
    const ctx = await setup();
    const { group, transport } = ctx;
    const { media } = manager(ctx);
    try {
      const prepared = await prepareMediaMessage(group, files, { transport });
      const reaction: Rumor = {
        id: "",
        kind: 7,
        pubkey: prepared.rumor.pubkey,
        created_at: prepared.rumor.created_at,
        content: "+",
        tags: [["e", "0".repeat(64)], ...prepared.rumor.tags],
      } as Rumor;
      reaction.id = getEventHash(reaction);
      await group.session.send(
        createApplicationMessageIntent(reaction, {
          expectedParent: prepared.intent.expectedParent,
        }),
      );
      expect(
        await group.database.mediaSecretRefs.byRumor(reaction.id),
      ).toHaveLength(1);
      expect(await media.list(group.idStr)).toEqual([
        expect.objectContaining({
          messageId: reaction.id,
          kind: 7,
          outcome: "ok",
        }),
      ]);
      expect(await media.list(group.idStr, { kinds: [9] })).toEqual([]);
      const file = await media.download(group.idStr, reaction.id, 0);
      expect(new TextDecoder().decode(file.data)).toBe("hello");
    } finally {
      group.dispose();
    }
  });

  it("reports key-unavailable for a message with no retained key", async () => {
    const ctx = await setup();
    const { group, transport } = ctx;
    const { media } = manager(ctx);
    try {
      const prepared = await prepareMediaMessage(group, files, { transport });
      // Stored without any delivery or reference (as by an app import).
      await group.database.transaction((tx) =>
        tx.messages.put({
          id: prepared.rumor.id,
          kind: 9,
          pubkey: prepared.rumor.pubkey,
          createdAt: prepared.rumor.created_at,
          content: "",
          tags: prepared.rumor.tags,
        }),
      );
      expect(await media.list(group.idStr)).toEqual([
        expect.objectContaining({ outcome: "key-unavailable" }),
      ]);
      await expect(
        media.download(group.idStr, prepared.rumor.id, 0),
      ).rejects.toMatchObject({ reason: "key-unavailable" });
    } finally {
      group.dispose();
    }
  });
});

describe("message row deletion", () => {
  it("goes through deleteMessageRow everywhere in the client", () => {
    const root = join(import.meta.dirname, "../..");
    const allowed = new Set([
      // The helper itself, and the observable wrapper it calls through.
      join(root, "storage/media-secrets.ts"),
      join(root, "storage/database/observable-messages.ts"),
    ]);
    const stray: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) {
          if (name !== "__tests__") walk(path);
        } else if (
          path.endsWith(".ts") &&
          !allowed.has(path) &&
          /messages\.delete\(/.test(readFileSync(path, "utf8"))
        )
          stray.push(path);
      }
    };
    walk(root);
    expect(stray).toEqual([]);
  });
});
