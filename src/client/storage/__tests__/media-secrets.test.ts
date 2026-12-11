import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, randomBytes } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vitest";
import {
  decryptMediaFileWithKeys,
  deriveMediaFileKey,
  encodeMediaImetaTag,
  encryptMediaFile,
  type MediaAttachment,
} from "../../../core/media.js";
import { memoryGroupDatabase } from "../database/memory.js";
import type { MarmotGroupDatabase, MessageRow } from "../database/types.js";
import {
  deleteMessageRow,
  mayServeMediaSecret,
  MEDIA_SECRET_COMPONENT_ID as C,
  mediaFileKeys,
  mediaReferencesOf,
  referenceMessageMedia,
  releaseMessageMedia,
  rememberMediaSecret,
  retireAllMediaSecrets,
} from "../media-secrets.js";

async function attachmentFor(secret: Uint8Array, plaintext = randomBytes(40)) {
  const fields = {
    plaintextSha256: bytesToHex(sha256(plaintext)),
    mediaType: "text/plain",
    filename: "a.txt",
  };
  const { encrypted, attachment } = encryptMediaFile(
    plaintext,
    deriveMediaFileKey(secret, fields),
    fields,
  );
  const full: MediaAttachment = {
    ...attachment,
    locators: [
      {
        kind: "blossom-v1",
        value: `https://b.example/${attachment.ciphertextSha256}`,
      },
    ],
  };
  return { encrypted, attachment: full, plaintext };
}

function row(id: string, tags: string[][]): MessageRow {
  return {
    id,
    kind: 9,
    pubkey: "a".repeat(64),
    createdAt: 1,
    content: "",
    tags,
  };
}

const secretA = new Uint8Array(32).fill(1);
const secretB = new Uint8Array(32).fill(2);

async function setup() {
  const db: MarmotGroupDatabase = memoryGroupDatabase();
  const a = await attachmentFor(secretA);
  const m1 = row("m1", [
    encodeMediaImetaTag(a.attachment),
    encodeMediaImetaTag(a.attachment),
  ]);
  return { db, a, m1 };
}

describe("media secret store", () => {
  it("references valid v2 attachments and serves file keys", async () => {
    const { db, a, m1 } = await setup();
    await db.transaction(async (tx) => {
      await tx.messages.put(m1);
      expect(
        await referenceMessageMedia(tx, m1, {
          stateTag: "t1",
          epoch: 3,
          secret: secretA,
        }),
      ).toBe(2);
    });
    // Duplicate attachments give one secret and two references.
    expect(await db.mediaSecrets.list()).toHaveLength(1);
    expect(await db.mediaSecretRefs.countByState("t1")).toBe(2);
    const keys = await mediaFileKeys(db, "m1", 1, a.attachment);
    expect(keys).toHaveLength(1);
    expect(decryptMediaFileWithKeys(a.encrypted, keys, a.attachment)).toEqual(
      a.plaintext,
    );
    expect(await mediaFileKeys(db, "m1", 2, a.attachment)).toEqual([]);
    expect(await mediaFileKeys(db, "other", 0, a.attachment)).toEqual([]);
  });

  it("ignores malformed, v1 and missing imeta tags", async () => {
    const db = memoryGroupDatabase();
    const tags = [
      ["imeta", "url https://x.example/a", "m text/plain"],
      ["imeta", "v encrypted-media-v1", "x 00"],
      ["e", "x"],
    ];
    expect(mediaReferencesOf(tags)).toEqual([]);
    await db.transaction(async (tx) => {
      expect(
        await referenceMessageMedia(tx, row("m", tags), {
          stateTag: "t1",
          epoch: 1,
          secret: secretA,
        }),
      ).toBe(0);
    });
    expect(await db.mediaSecrets.list()).toEqual([]);
  });

  it("retires the secret with its last reference: watermark, zero, delete", async () => {
    const { db, m1 } = await setup();
    const m2 = { ...m1, id: "m2" };
    const zeroed: Uint8Array[] = [];
    await db.transaction(async (tx) => {
      for (const message of [m1, m2]) {
        await tx.messages.put(message);
        await referenceMessageMedia(tx, message, {
          stateTag: "t1",
          epoch: 4,
          secret: secretA,
        });
      }
    });
    await db.transaction((tx) => deleteMessageRow(tx, "m1"));
    expect(await db.mediaSecrets.get(C, "t1")).toBeDefined();
    expect((await db.group()).mediaSecretsRetiredThroughEpoch).toBeUndefined();

    await db.transaction(async (tx) => {
      const spy = new Proxy(tx, {
        get(target, key) {
          if (key === "mediaSecrets")
            return {
              ...target.mediaSecrets,
              put: async (r: { secret: Uint8Array }) => {
                zeroed.push(r.secret.slice());
                await target.mediaSecrets.put(r as never);
              },
            };
          return Reflect.get(target, key);
        },
      });
      await deleteMessageRow(spy, "m2");
    });
    expect(zeroed).toEqual([new Uint8Array(32)]);
    expect(await db.mediaSecrets.get(C, "t1")).toBeUndefined();
    expect(await db.messages.get("m2")).toBeUndefined();
    expect((await db.group()).mediaSecretsRetiredThroughEpoch).toBe(4);
  });

  it("keeps the watermark monotonic", async () => {
    const { db, m1 } = await setup();
    await db.transaction(async (tx) => {
      await tx.messages.put(m1);
      await referenceMessageMedia(tx, m1, {
        stateTag: "t9",
        epoch: 9,
        secret: secretA,
      });
      await tx.messages.put({ ...m1, id: "m2" });
      await referenceMessageMedia(
        tx,
        { ...m1, id: "m2" },
        {
          stateTag: "t2",
          epoch: 2,
          secret: secretB,
        },
      );
    });
    await db.transaction((tx) => deleteMessageRow(tx, "m1"));
    expect((await db.group()).mediaSecretsRetiredThroughEpoch).toBe(9);
    await db.transaction((tx) => deleteMessageRow(tx, "m2"));
    expect((await db.group()).mediaSecretsRetiredThroughEpoch).toBe(9);
  });

  it("refuses to remember a retired epoch unless a reference authorizes it", async () => {
    const { db, m1 } = await setup();
    await db.transaction((tx) =>
      tx.updateGroup({ mediaSecretsRetiredThroughEpoch: 5 }),
    );
    await db.transaction(async (tx) => {
      expect(
        await rememberMediaSecret(tx, {
          stateTag: "old",
          epoch: 5,
          secret: secretA,
        }),
      ).toBe(false);
      expect(
        await rememberMediaSecret(tx, {
          stateTag: "new",
          epoch: 6,
          secret: secretA,
        }),
      ).toBe(true);
    });
    expect(await db.mediaSecrets.get(C, "old")).toBeUndefined();
    expect(await mayServeMediaSecret(db, { stateTag: "old", epoch: 5 })).toBe(
      false,
    );
    // A newly stored message references its exact source state.
    await db.transaction(async (tx) => {
      await tx.messages.put(m1);
      await referenceMessageMedia(tx, m1, {
        stateTag: "old",
        epoch: 5,
        secret: secretA,
      });
    });
    expect(await db.mediaSecrets.get(C, "old")).toBeDefined();
    expect(await mayServeMediaSecret(db, { stateTag: "old", epoch: 5 })).toBe(
      true,
    );
  });

  it("never keeps an all-zero secret", async () => {
    const db = memoryGroupDatabase();
    await db.transaction(async (tx) => {
      expect(
        await rememberMediaSecret(tx, {
          stateTag: "t1",
          epoch: 1,
          secret: new Uint8Array(32),
        }),
      ).toBe(false);
      // A zeroed row left behind is replaced by the real secret.
      await tx.mediaSecrets.put({
        id: `${C}:t1`,
        componentId: C,
        stateTag: "t1",
        epoch: 1,
        secret: new Uint8Array(32),
        createdAt: 1,
      });
      expect(
        await rememberMediaSecret(tx, {
          stateTag: "t1",
          epoch: 1,
          secret: secretA,
        }),
      ).toBe(true);
    });
    expect((await db.mediaSecrets.get(C, "t1"))?.secret).toEqual(secretA);
  });

  it("keeps two fork states of one epoch apart", async () => {
    const db = memoryGroupDatabase();
    const a = await attachmentFor(secretA);
    const b = await attachmentFor(secretB);
    const m = row("m", [encodeMediaImetaTag(a.attachment)]);
    const n = row("n", [encodeMediaImetaTag(b.attachment)]);
    await db.transaction(async (tx) => {
      await tx.messages.put(m);
      await tx.messages.put(n);
      await referenceMessageMedia(tx, m, {
        stateTag: "forkA",
        epoch: 3,
        secret: secretA,
      });
      await referenceMessageMedia(tx, n, {
        stateTag: "forkB",
        epoch: 3,
        secret: secretB,
      });
    });
    const keysA = await mediaFileKeys(db, "m", 0, a.attachment);
    expect(decryptMediaFileWithKeys(a.encrypted, keysA, a.attachment)).toEqual(
      a.plaintext,
    );
    expect(() =>
      decryptMediaFileWithKeys(
        b.encrypted,
        keysA.length ? keysA : [new Uint8Array(32)],
        b.attachment,
      ),
    ).toThrow();
    // Releasing one fork's state leaves the other.
    await db.transaction((tx) => releaseMessageMedia(tx, "m", "forkA"));
    expect(await db.mediaSecrets.get(C, "forkA")).toBeUndefined();
    expect(await db.mediaSecrets.get(C, "forkB")).toBeDefined();
    expect(
      decryptMediaFileWithKeys(
        b.encrypted,
        await mediaFileKeys(db, "n", 0, b.attachment),
        b.attachment,
      ),
    ).toEqual(b.plaintext);
  });

  it("retires everything on purge", async () => {
    const { db, m1 } = await setup();
    await db.transaction(async (tx) => {
      await tx.messages.put(m1);
      await referenceMessageMedia(tx, m1, {
        stateTag: "t1",
        epoch: 1,
        secret: secretA,
      });
    });
    await db.transaction((tx) => retireAllMediaSecrets(tx));
    expect(await db.mediaSecrets.list()).toEqual([]);
    expect(await db.mediaSecretRefs.byRumor("m1")).toEqual([]);
    expect((await db.group()).mediaSecretsRetiredThroughEpoch).toBe(
      Number.MAX_SAFE_INTEGER,
    );
  });
});
