import { onTestFinished } from "vitest";
import type { MediaBlobTransport } from "../../client/group/media-transfer.js";
import { MarmotClient } from "../../client/marmot-client.js";
import type { MediaCacheBackend } from "../../client/media/media-cache.js";
import { memoryMediaCache } from "../../client/media/memory.js";
import type { MarmotDatabase } from "../../client/storage/database/types.js";
import {
  ADDRESSABLE_KEY_PACKAGE_KIND,
  GROUP_EVENT_KIND,
} from "../../core/protocol.js";
import { memoryDatabase } from "./database.js";
import { MockNetwork } from "./mock-network.js";
import { testAccount } from "./test-accounts.js";

const relays = ["wss://mock-relay.test"];

/**
 * Two clients, A (admin) and B (member), in one media-enabled group on a mock
 * relay network, sharing an in-memory Blossom server. Each client's database
 * and media cache survive `restartB()`.
 */
export async function mediaClients() {
  const network = new MockNetwork();
  const accountA = testAccount(1);
  const accountB = testAccount(2);
  const blobs = new Map<string, Uint8Array>();
  const fetches: string[] = [];
  /** Runs before a fetch returns, e.g. to remove the message meanwhile. */
  const hooks: { beforeFetchReturns?: () => Promise<void> } = {};
  const transport: MediaBlobTransport = {
    async upload({ baseUrl, data, ciphertextSha256 }) {
      const url = `${baseUrl.replace(/\/+$/, "")}/${ciphertextSha256}`;
      blobs.set(url, data.slice());
      return url;
    },
    async fetch({ url }) {
      fetches.push(url);
      const data = blobs.get(url);
      if (!data) throw new Error("Missing blob");
      await hooks.beforeFetchReturns?.();
      return data.slice();
    },
  };
  const client = (
    account: typeof accountA,
    id: string,
    database: MarmotDatabase,
    mediaCache: MediaCacheBackend,
  ) => {
    const c = new MarmotClient({
      database,
      signer: account.signer,
      network,
      clientId: id.repeat(32),
      mediaTransport: transport,
      mediaCache,
    });
    onTestFinished(() => c.dispose());
    return c;
  };
  const databaseA = memoryDatabase();
  const databaseB = memoryDatabase();
  const cacheA = memoryMediaCache();
  const cacheB = memoryMediaCache();
  const a = client(accountA, "aa", databaseA, cacheA);
  let b = client(accountB, "bb", databaseB, cacheB);

  const groupA = await a.groups.create("Media", {
    adminPubkeys: [accountA.pubkey],
    relays,
    mediaEndpoints: ["https://blossom.example"],
  });
  const before = network.events.length;
  await b.keyPackages.create({ relays });
  const keyPackage = network.events
    .slice(before)
    .find((event) => event.kind === ADDRESSABLE_KEY_PACKAGE_KIND)!;
  await a.groups.invite(groupA.id, keyPackage);
  const wrap = network.events
    .slice(before)
    .find((event) => event.kind === 1059)!;
  await b.invites.ingestEvent(wrap);
  const welcomeRumor = await b.invites.decryptGiftWrap(wrap.id);
  if (!welcomeRumor) throw new Error("Missing decrypted Welcome");
  const { group: groupB } = await b.joinGroupFromWelcome({ welcomeRumor });

  const f = {
    a,
    b,
    accountA,
    accountB,
    network,
    groupA,
    groupB,
    cacheA,
    cacheB,
    databaseB,
    blobs,
    fetches,
    hooks,
    transport,
    /** Delivers A's group events published since `since` to B. */
    async deliverToB(since: number) {
      const events = network.events
        .slice(since)
        .filter((event) => event.kind === GROUP_EVENT_KIND);
      const results = [];
      for await (const result of f.b.groups.ingest(groupA.id, events))
        results.push(result);
      return results;
    },
    /** A sends one attachment that B receives. */
    async sendToB(text = "picture", options: { cache?: boolean } = {}) {
      const since = network.events.length;
      const sent = await a.media.send(
        groupA.id,
        [
          {
            data: new TextEncoder().encode(text),
            filename: "p.txt",
            type: "text/plain",
          },
        ],
        options,
      );
      await f.deliverToB(since);
      return sent;
    },
    /** Disposes B and starts it again on the same database and cache. */
    restartB(cache: MediaCacheBackend = cacheB) {
      f.b.dispose();
      f.b = b = client(accountB, "bb", databaseB, cache);
      return f.b;
    },
  };
  return f;
}
