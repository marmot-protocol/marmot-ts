import { marmotAuthService } from "../../../core/auth-service.js";
import {
  proposeSetEncryptedMediaPolicy,
  proposeSetMediaEndpoints,
} from "../proposals/update-metadata.js";
import { getEncryptedMediaPolicy } from "../../../core/components/dictionary.js";
import { MediaUnavailableError } from "../../media-manager.js";
import { testMediaManager } from "../../../__tests__/helpers/media-manager.js";
import type { GroupSessionSendIntent } from "../../session/group-effects.js";
import {
  createApplicationMessageIntent,
  createChatRumor,
} from "../application-message.js";
import { describe, it, expect } from "vitest";
import {
  defaultCryptoProvider,
  getCiphersuiteImpl,
  defaultProposalTypes,
  joinGroup,
} from "ts-mls";
import { testAccount } from "../../../__tests__/helpers/test-accounts.js";
import { MockNetwork } from "../../../__tests__/helpers/mock-network.js";
import { createSimpleGroup } from "../../../core/group.js";
import { createCredential } from "../../../core/credential.js";
import { generateKeyPackage } from "../../../core/key-package.js";
import { encryptedMediaBlossomDefault } from "../../../core/components/encrypted-media-v2.js";
import {
  StaleMediaPreparationError,
  encodeMediaImetaTag,
  mediaSourceStateToken,
} from "../../../core/media.js";
import {
  memoryDatabase,
  memoryGroupDatabase,
} from "../../../__tests__/helpers/database.js";
import { GroupRegistry } from "../../storage/group-registry.js";
import { MarmotGroup } from "../marmot-group.js";
import {
  prepareMediaMessage,
  downloadMessageMedia,
  MAX_MEDIA_BLOB_BYTES,
  mediaTransferTimeoutMs,
  type MediaBlobTransport,
} from "../media-transfer.js";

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
  const options = {
    database: memoryDatabase(),
    signer: account.signer,
    ciphersuite,
    network: new MockNetwork(),
    scheduler: { setTimer: () => 1, clearTimer() {} },
  };
  const { database: groupDatabase } = await new GroupRegistry(options).prepare(
    clientState,
  );
  const group = new MarmotGroup(clientState, {
    ...options,
    database: groupDatabase,
  });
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
  const advance = async () => {
    const effects = await group.session.send({ kind: "selfUpdate" });
    const work = effects.publish[0]!;
    if (work.kind !== "selfUpdate") throw new Error("Expected update");
    group.session.confirmPublished(work.pending);
  };
  return { group, transport, advance, blobs, options };
}
const files = [
  {
    blob: new Blob(["hello"], { type: "text/plain" }),
    metadata: { filename: "hello.txt" },
  },
];

describe("source-bound v2 transfer", () => {
  it("uploads, sends a real MLS message, and decrypts with delivery evidence", async () => {
    const { group, transport } = await setup();
    try {
      const prepared = await prepareMediaMessage(group, files, {
        transport,
        caption: "caption",
      });
      const effects = await group.session.send(prepared.intent);
      expect(effects.publish[0]?.kind).toBe("applicationMessage");
      expect(await group.session.mediaSourceForRumor(prepared.rumor.id)).toBe(
        prepared.intent.expectedParent,
      );
      const outcomes = await downloadMessageMedia(
        group,
        prepared.rumor.tags,
        prepared.intent.expectedParent,
        { transport },
      );
      expect(outcomes[0]).toMatchObject({
        status: "ready",
        data: new TextEncoder().encode("hello"),
      });
      expect(prepared.rumor.content).toBe("caption");
    } finally {
      group.dispose();
    }
  });
  it("rejects an epoch advance during upload", async () => {
    const { group, transport, advance } = await setup();
    try {
      await expect(
        prepareMediaMessage(group, files, {
          transport: {
            ...transport,
            async upload(request) {
              await advance();
              return transport.upload(request);
            },
          },
        }),
      ).rejects.toBeInstanceOf(StaleMediaPreparationError);
    } finally {
      group.dispose();
    }
  });
  it("rejects stale prepared sends and same-epoch fork replacement", async () => {
    const { group, transport } = await setup();
    try {
      const prepared = await prepareMediaMessage(group, files, { transport });
      group.state = {
        ...group.state,
        confirmationTag: new Uint8Array(32).fill(93),
      };
      expect(mediaSourceStateToken(group.state)).not.toBe(
        prepared.intent.expectedParent,
      );
      await expect(group.session.send(prepared.intent)).rejects.toBeInstanceOf(
        StaleMediaPreparationError,
      );
    } finally {
      group.dispose();
    }
  });
  it("keeps captions and valid siblings when one blob is corrupt", async () => {
    const { group, transport, blobs } = await setup();
    try {
      const prepared = await prepareMediaMessage(group, [...files, ...files], {
        transport,
        caption: "two files",
      });
      blobs.set(prepared.attachments[0].locators[0].value, new Uint8Array([1]));
      const outcomes = await downloadMessageMedia(
        group,
        prepared.rumor.tags,
        prepared.intent.expectedParent,
        { transport },
      );
      expect(outcomes.map((o) => o.status)).toEqual(["unavailable", "ready"]);
      expect(prepared.rumor.content).toBe("two files");
    } finally {
      group.dispose();
    }
  });
  it("resolves delayed media provenance and retained keys after a durable restart", async () => {
    const { group, transport, advance, options } = await setup();
    let restarted: MarmotGroup | undefined;
    try {
      const prepared = await prepareMediaMessage(group, files, { transport });
      await group.session.send(prepared.intent);
      await advance();
      await group.save(true);
      group.dispose();
      const registry = new GroupRegistry(options);
      restarted = await registry.get(group.id);
      const source = await restarted.session.mediaSourceForRumor(
        prepared.rumor.id,
      );
      expect(source).toBe(prepared.intent.expectedParent);
      const outcomes = await downloadMessageMedia(
        restarted,
        prepared.rumor.tags,
        source!,
        { transport },
      );
      expect(outcomes[0]).toMatchObject({
        status: "ready",
        data: new TextEncoder().encode("hello"),
      });
    } finally {
      group.dispose();
      restarted?.dispose();
    }
  });
  it("removes policy and requirement atomically, then refuses new attachment sends", async () => {
    const { group, transport } = await setup();
    try {
      const effects = await group.session.send({
        kind: "commit",
        actorPubkey: await group.signer.getPublicKey(),
        extraProposals: [proposeSetEncryptedMediaPolicy(null)],
      });
      const work = effects.publish[0]!;
      if (work.kind !== "groupEvolution")
        throw new Error("Expected policy update");
      group.session.confirmPublished(work.pending);
      expect(group.groupData?.encryptedMedia).toBeUndefined();
      await expect(
        prepareMediaMessage(group, files, { transport }),
      ).rejects.toThrow(/not enabled/);
    } finally {
      group.dispose();
    }
  });

  it("retains an inbound delayed message's exact source through restart", async () => {
    const { group, transport, advance, options } = await setup();
    const member = testAccount(9);
    const kp = await generateKeyPackage({
      credential: createCredential(member.pubkey),
      signer: member.signer,
      ciphersuiteImpl: options.ciphersuite,
    });
    let peer: MarmotGroup | undefined, restarted: MarmotGroup | undefined;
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
      const prepared = await prepareMediaMessage(peer, files, {
        transport,
        caption: "delayed",
      });
      const sent = await peer.session.send(prepared.intent);
      const message = sent.publish[0]!;
      if (message.kind !== "applicationMessage")
        throw new Error("Expected attachment");
      await advance();
      for await (const result of group.ingest([message.envelope])) {
        if (result.kind === "processed")
          expect(result.sourceParent).toBe(prepared.intent.expectedParent);
      }
      await group.save(true);
      group.dispose();
      const registry = new GroupRegistry(options);
      restarted = await registry.get(group.id);
      const source = await restarted.session.mediaSourceForRumor(
        prepared.rumor.id,
      );
      expect(source).toBe(prepared.intent.expectedParent);
      expect(
        (
          await downloadMessageMedia(restarted, prepared.rumor.tags, source!, {
            transport,
          })
        )[0].status,
      ).toBe("ready");
    } finally {
      group.dispose();
      peer?.dispose();
      restarted?.dispose();
    }
  });
  it("honors cancellation after upload before admitting the prepared send", async () => {
    const { group, transport } = await setup();
    const controller = new AbortController();
    try {
      const prepared = await prepareMediaMessage(group, files, {
        transport,
        signal: controller.signal,
      });
      controller.abort(new Error("cancelled by caller"));
      await expect(group.session.send(prepared.intent)).rejects.toThrow(
        /cancelled by caller/,
      );
    } finally {
      group.dispose();
    }
  });
  it("re-evaluates current group policy before retrying a failed fetch", async () => {
    const { group, transport } = await setup();
    let contacts = 0;
    try {
      const prepared = await prepareMediaMessage(group, files, { transport });
      // Force an explicit URL different from the fallback so a stale snapshot
      // would contact a second destination after removal.
      prepared.attachments[0].locators[0].value =
        "https://example.com/explicit";
      const outcomes = await downloadMessageMedia(
        group,
        prepared.attachments.map((attachment) =>
          encodeMediaImetaTag(attachment),
        ),
        prepared.intent.expectedParent,
        {
          transport: {
            ...transport,
            async fetch() {
              contacts++;
              const effects = await group.session.send({
                kind: "commit",
                actorPubkey: await group.signer.getPublicKey(),
                extraProposals: [proposeSetEncryptedMediaPolicy(null)],
              });
              const work = effects.publish[0]!;
              if (work.kind !== "groupEvolution")
                throw new Error("Expected policy removal");
              group.session.confirmPublished(work.pending);
              throw new Error("first fetch failed");
            },
          },
        },
      );
      expect(outcomes[0].status).toBe("unavailable");
      expect(contacts).toBe(1);
    } finally {
      group.dispose();
    }
  });
  it("times out an adapter that does not settle", async () => {
    const { group, transport } = await setup();
    try {
      await expect(
        prepareMediaMessage(group, files, {
          timeoutMs: 10,
          transport: { ...transport, upload: () => new Promise(() => {}) },
        }),
      ).rejects.toThrow();
    } finally {
      group.dispose();
    }
  });
});

describe("media limits and multi-endpoint upload", () => {
  async function withEndpoints(baseUrls: string[]) {
    const ctx = await setup();
    const effects = await ctx.group.session.send({
      kind: "commit",
      actorPubkey: await ctx.group.signer.getPublicKey(),
      extraProposals: [proposeSetMediaEndpoints(baseUrls)],
    });
    const work = effects.publish[0]!;
    if (work.kind !== "groupEvolution") throw new Error("Expected update");
    ctx.group.session.confirmPublished(work.pending);
    return ctx;
  }

  it("enables media at creation from Blossom endpoint URLs", async () => {
    const { options } = await setup();
    const account = testAccount(6);
    const kp = await generateKeyPackage({
      credential: createCredential(account.pubkey),
      signer: account.signer,
      ciphersuiteImpl: options.ciphersuite,
    });
    const { clientState } = await createSimpleGroup(
      kp,
      options.ciphersuite,
      "Media",
      { mediaEndpoints: ["https://blossom.example"] },
    );
    expect(
      getEncryptedMediaPolicy(clientState.groupContext.extensions),
    ).toEqual(encryptedMediaBlossomDefault(["https://blossom.example"]));
    await expect(
      createSimpleGroup(kp, options.ciphersuite, "Media", {
        mediaEndpoints: ["https://blossom.example"],
        encryptedMedia: encryptedMediaBlossomDefault(["https://x.example"]),
      }),
    ).rejects.toThrow(/either/);
  });

  it("replaces the group's endpoints and keeps allowed locator kinds", async () => {
    const { group } = await withEndpoints([
      "https://a.example",
      "https://b.example/media",
    ]);
    try {
      expect(group.groupData?.encryptedMedia).toEqual({
        mediaFormat: "encrypted-media-v2",
        allowedLocatorKinds: ["blossom-v1"],
        defaultBlobEndpoints: [
          { locatorKind: "blossom-v1", baseUrl: "https://a.example/" },
          { locatorKind: "blossom-v1", baseUrl: "https://b.example/media" },
        ],
      });
      expect(() => proposeSetMediaEndpoints([])).toThrow();
      expect(() => proposeSetMediaEndpoints(["ftp://x.example"])).toThrow();
    } finally {
      group.dispose();
    }
  });

  it("uploads each blob to every endpoint and lists every accepted locator", async () => {
    const { group, transport } = await withEndpoints([
      "https://a.example",
      "https://down.example",
      "https://b.example",
    ]);
    try {
      const contacted: string[] = [];
      const prepared = await prepareMediaMessage(group, files, {
        transport: {
          ...transport,
          async upload(request) {
            contacted.push(request.baseUrl);
            if (request.baseUrl.includes("down")) throw new Error("down");
            return request.baseUrl + request.ciphertextSha256;
          },
        },
      });
      expect(contacted).toEqual([
        "https://a.example/",
        "https://down.example/",
        "https://b.example/",
      ]);
      const hash = prepared.attachments[0]!.ciphertextSha256;
      expect(prepared.attachments[0]!.locators).toEqual([
        { kind: "blossom-v1", value: "https://a.example/" + hash },
        { kind: "blossom-v1", value: "https://b.example/" + hash },
      ]);
    } finally {
      group.dispose();
    }
  });

  it("fails when no endpoint accepts the blob", async () => {
    const { group, transport } = await setup();
    try {
      await expect(
        prepareMediaMessage(group, files, {
          transport: {
            ...transport,
            upload: async () => {
              throw new Error("refused");
            },
          },
        }),
      ).rejects.toThrow("refused");
    } finally {
      group.dispose();
    }
  });

  it("applies the timeout per transfer so a stalled endpoint does not sink the batch", async () => {
    const { group, transport } = await withEndpoints([
      "https://stall.example",
      "https://ok.example",
    ]);
    try {
      const prepared = await prepareMediaMessage(
        group,
        [files[0]!, files[0]!],
        {
          timeoutMs: 30,
          transport: {
            ...transport,
            async upload(request) {
              if (request.baseUrl.includes("stall"))
                return new Promise(() => {});
              await new Promise((r) => setTimeout(r, 20));
              return request.baseUrl + request.ciphertextSha256;
            },
          },
        },
      );
      // Four transfers of up to 30 ms each exceed one 30 ms budget.
      expect(prepared.attachments).toHaveLength(2);
      for (const attachment of prepared.attachments)
        expect(attachment.locators).toHaveLength(1);
    } finally {
      group.dispose();
    }
  });

  it("bounds the summed plaintext of a batch and rejects empty files before uploading", async () => {
    const { group, transport } = await setup();
    let uploads = 0;
    const counting = {
      ...transport,
      async upload(request: Parameters<MediaBlobTransport["upload"]>[0]) {
        uploads++;
        return transport.upload(request);
      },
    };
    try {
      const file = (size: number) => ({
        blob: new Blob([new Uint8Array(size)], { type: "text/plain" }),
        metadata: { filename: "f.txt" },
      });
      await expect(
        prepareMediaMessage(group, [file(40), file(40)], {
          transport: counting,
          maxBytes: 95,
        }),
      ).rejects.toThrow("exceeds 79 plaintext bytes");
      await expect(
        prepareMediaMessage(group, [file(0)], { transport: counting }),
      ).rejects.toThrow("empty");
      expect(uploads).toBe(0);
      await prepareMediaMessage(group, [file(40), file(39)], {
        transport: counting,
        maxBytes: 95,
      });
      expect(uploads).toBe(2);
    } finally {
      group.dispose();
    }
  });

  it("scales the default transfer deadline with size like MDK", () => {
    expect(MAX_MEDIA_BLOB_BYTES).toBe(512 * 1024 * 1024);
    expect(mediaTransferTimeoutMs()).toBe(15 * 60 * 1000);
    expect(mediaTransferTimeoutMs(1024)).toBe(15 * 60 * 1000);
    expect(mediaTransferTimeoutMs(900 * 1024 * 1024)).toBeGreaterThanOrEqual(
      3600 * 1000,
    );
  });
});

describe("MediaManager", () => {
  async function managed() {
    const ctx = await setup();
    const groups = {
      send: async (_id: unknown, intent: GroupSessionSendIntent) => {
        const effects = await ctx.group.session.send(intent);
        return effects.publish.map(() => ({}));
      },
    };
    const { media } = testMediaManager({
      group: ctx.group,
      database: ctx.options.database,
      transport: ctx.transport,
      send: groups.send,
    });
    return { ...ctx, media, groups };
  }

  it("sends, lists by message and index, and downloads an attachment", async () => {
    const { group, media } = await managed();
    try {
      const sent = await media.send(
        group.idStr,
        [
          {
            data: new TextEncoder().encode("one"),
            filename: "a.txt",
            type: "text/plain",
          },
          { data: new Blob(["two"], { type: "image/png" }), filename: "b.png" },
        ],
        { caption: "hi" },
      );
      const pubkey = await group.signer.getPublicKey();
      const listed = await media.list(group.idStr);
      expect(listed).toEqual([
        expect.objectContaining({
          messageId: sent.messageId,
          attachmentIndex: 0,
          sender: pubkey,
          caption: "hi",
          filename: "a.txt",
          mediaType: "text/plain",
          outcome: "ok",
          plaintextSha256: sent.attachments[0]!.plaintextSha256,
        }),
        expect.objectContaining({
          attachmentIndex: 1,
          filename: "b.png",
          mediaType: "image/png",
          outcome: "ok",
        }),
      ]);
      const second = await media.download(group.idStr, sent.messageId, 1);
      expect(new TextDecoder().decode(second.data)).toBe("two");
      expect(second.size).toBe(3);
      await expect(
        media.download(group.idStr, sent.messageId, 2),
      ).rejects.toMatchObject({ reason: "not-found" });
      await expect(
        media.download(group.idStr, "0".repeat(64), 0),
      ).rejects.toBeInstanceOf(MediaUnavailableError);
    } finally {
      group.dispose();
    }
  });

  it("lists invalid references in place and skips messages without media", async () => {
    const { group, media, groups } = await managed();
    try {
      const pubkey = await group.signer.getPublicKey();
      await groups.send(
        group.idStr,
        createApplicationMessageIntent(
          createChatRumor({ pubkey, content: "plain" }),
        ),
      );
      const bad = createChatRumor({
        pubkey,
        content: "broken",
        tags: [["imeta", "v encrypted-media-v1", "m text/plain"]],
      });
      // The engine refuses to send one; a peer's stored message can carry it.
      await group.database.transaction((tx) =>
        tx.messages.put({
          id: bad.id,
          kind: 9,
          pubkey: bad.pubkey,
          createdAt: bad.created_at,
          content: bad.content,
          tags: bad.tags,
        }),
      );
      expect(await media.list(group.idStr)).toEqual([
        expect.objectContaining({
          messageId: bad.id,
          attachmentIndex: 0,
          outcome: "invalid",
          rejection: "unsupported_format",
          caption: "broken",
        }),
      ]);
      await expect(
        media.download(group.idStr, bad.id, 0),
      ).rejects.toMatchObject({ reason: "invalid" });
    } finally {
      group.dispose();
    }
  });
});
