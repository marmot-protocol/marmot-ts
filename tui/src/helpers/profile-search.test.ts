import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { nprofileEncode, npubEncode } from "applesauce-core/helpers/pointers";

import {
  ProfileSearch,
  directProfileTarget,
  insertMention,
  parseRankingUrl,
  searchMethods,
  trailingMention,
  type RankingClient,
  type RankingMethod,
} from "./profile-search.js";

const ME = "01".repeat(32);
const ALICE = "a1".repeat(32);
const BOB = "b2".repeat(32);
const CAROL = "c3".repeat(32);
const SERVICE = "https://ranking.example.com";
const OTHER = "https://other.example.com";

const GLOBAL: RankingMethod = {
  id: "global",
  name: "Global PageRank",
  description: "Ranks the whole network.",
  pov: false,
};
const WOT: RankingMethod = {
  id: "wot",
  name: "Web of Trust",
  description: "Ranks from your point of view.",
  pov: true,
};

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/** A fresh directory, and the path of the saved setting inside it. */
function settings(): { directory: string; file: string } {
  const directory = mkdtempSync(join(tmpdir(), "marmot-ranking-"));
  directories.push(directory);
  return { directory, file: join(directory, "open-ranking.json") };
}

/**
 * A stand-in for the Open Ranking client. It records what it is asked and
 * answers searches from a table. It publishes two methods for searching
 * people: a global one, which is the default, and a personalized one. No
 * request leaves the process.
 */
function fakeService(
  options: {
    results?: Record<string, string[]>;
    fail?: "search" | "methods" | "all";
    /** Never answer a search. */
    hang?: boolean;
  } = {},
) {
  const searches: {
    client: string;
    query: string;
    limit: number | undefined;
    algorithm?: string;
    pov?: string;
  }[] = [];
  const asked: string[] = [];
  const createClient = (provider: string): RankingClient => ({
    provider,
    discover: async () => {
      asked.push(provider);
      if (options.fail === "methods" || options.fail === "all") {
        throw new Error("connection refused");
      }
      return { "/search/pubkeys": [GLOBAL, WOT] };
    },
    userSearch: async (query, limit, requestOptions = {}) => {
      searches.push({ client: provider, query, limit, ...requestOptions });
      if (options.hang) return new Promise(() => {});
      if (options.fail === "search" || options.fail === "all") {
        throw new Error("connection refused");
      }
      return (options.results?.[query] ?? []).map((pubkey, rank) => ({
        pubkey,
        rank,
      }));
    },
  });
  return { searches, asked, createClient };
}

/** A `ProfileSearch` over a fake service, backed by `directory` when given. */
function open(
  options: Parameters<typeof fakeService>[0] = {},
  directory?: string,
) {
  const service = fakeService(options);
  const search = new ProfileSearch({
    directory,
    createClient: service.createClient,
    pubkey: ME,
    timeoutMs: 50,
  });
  return { search, service };
}

const savedSetting = (file: string) => JSON.parse(readFileSync(file, "utf8"));

describe("parseRankingUrl", () => {
  test("accepts an http(s) address, adding https:// and dropping a trailing slash", () => {
    expect(parseRankingUrl("ranking.example.com")).toBe(SERVICE);
    expect(parseRankingUrl(" https://ranking.example.com/api/ ")).toBe(
      "https://ranking.example.com/api",
    );
    expect(parseRankingUrl("http://localhost:3000")).toBe(
      "http://localhost:3000",
    );
  });

  test("rejects anything but a plain http(s) base address", () => {
    const rejected = [
      "",
      "wss://relay.example.com",
      "ftp://ranking.example.com",
      "not an address",
      "https://user:pw@ranking.example.com",
      "https://bob@ranking.example.com",
      "user:pw@ranking.example.com",
      "https://@ranking.example.com",
      "ranking.example.com?query=1",
      "https://ranking.example.com/?a=1",
      "https://ranking.example.com/#top",
      "ranking.example.com/#top",
    ].filter((text) => parseRankingUrl(text) !== null);
    expect(rejected).toEqual([]);
  });
});

describe("searchMethods", () => {
  test("keeps the well-formed methods for searching people, filling in what they leave out", () => {
    expect(
      searchMethods({
        "/stats/pubkey": [GLOBAL],
        "/search/pubkeys": [
          { id: "swift", pov: false, name: "Swift", description: "Fast." },
          { id: "bare" },
        ],
      }),
    ).toEqual([
      { id: "swift", pov: false, name: "Swift", description: "Fast." },
      { id: "bare", pov: false, name: "", description: "" },
    ]);
  });

  test("ignores malformed entries, and a service without the search endpoint", () => {
    expect(searchMethods({})).toEqual([]);
    expect(searchMethods({ "/search/pubkeys": "global" })).toEqual([]);
    expect(
      searchMethods({
        "/search/pubkeys": [
          null,
          "global",
          { name: "no id" },
          { id: "" },
          GLOBAL,
        ],
      }),
    ).toEqual([GLOBAL]);
  });
});

describe("ProfileSearch", () => {
  test("starts with search off, saving nothing and asking nothing", async () => {
    const { directory, file } = settings();
    const { search, service } = open({}, directory);

    expect(search.providerUrl).toBe("");
    expect(search.method).toBe("");
    expect(await search.search("max")).toEqual([]);
    expect(service.searches).toEqual([]);
    expect(existsSync(file)).toBe(false);
  });

  test("saves the service address with the profile and uses it from then on", async () => {
    const { directory, file } = settings();
    const { search, service } = open(
      { results: { max: [ALICE, BOB] } },
      directory,
    );

    search.configure(` ${SERVICE}/ `);
    // The change applies at once ...
    expect(search.providerUrl).toBe(SERVICE);
    expect(await search.search(" max ")).toEqual([ALICE, BOB]);
    // ... and is what the next start finds.
    expect(savedSetting(file)).toEqual({ url: SERVICE, method: "" });
    expect(open({}, directory).search.providerUrl).toBe(SERVICE);
    expect(service.searches).toEqual([
      { client: SERVICE, query: "max", limit: 12 },
    ]);
  });

  test("an empty address turns search off, and stays off after a restart", async () => {
    const { directory, file } = settings();
    const { search, service } = open({ results: { max: [ALICE] } }, directory);
    search.configure(SERVICE);
    search.chooseMethod(GLOBAL.id);
    await search.search("max");

    search.configure("   ");
    expect(search.providerUrl).toBe("");
    expect(search.method).toBe("");
    expect(await search.search("max")).toEqual([]);
    expect(savedSetting(file)).toEqual({ url: "", method: "" });
    expect(open({}, directory).search.providerUrl).toBe("");
    expect(service.searches).toHaveLength(1);
  });

  test("refuses an invalid address, leaving the service and the file as they were", async () => {
    const { directory, file } = settings();
    const { search } = open({ results: { max: [ALICE] } }, directory);
    search.configure(SERVICE);
    await search.search("max");

    expect(() => search.configure("wss://relay.example.com")).toThrow(
      "Enter an http(s) address without a password, query or fragment.",
    );
    expect(() =>
      search.configure("https://bob:secret@ranking.example.com"),
    ).toThrow();
    expect(search.providerUrl).toBe(SERVICE);
    expect(savedSetting(file)).toEqual({ url: SERVICE, method: "" });
  });

  test("a damaged settings file only leaves search off", () => {
    const { directory, file } = settings();
    writeFileSync(file, "{ someone edited this");

    expect(open({}, directory).search.providerUrl).toBe("");
  });

  test("keeps the service's ranking, dropping repeats and keys that aren't pubkeys", async () => {
    const { directory } = settings();
    const { search } = open(
      {
        results: {
          gigi: [BOB, ALICE, "not-a-pubkey", BOB, CAROL, ALICE.toUpperCase()],
        },
      },
      directory,
    );
    search.configure(SERVICE);

    expect(await search.search("gigi")).toEqual([BOB, ALICE, CAROL]);
  });

  test("drops results that aren't pubkeys at all", async () => {
    const { directory } = settings();
    const search = new ProfileSearch({
      directory,
      createClient: (provider) => ({
        provider,
        discover: async () => ({}),
        userSearch: async () =>
          [{ pubkey: null }, {}, { pubkey: ALICE }] as never,
      }),
      pubkey: ME,
      timeoutMs: 50,
    });
    search.configure(SERVICE);

    expect(await search.search("max")).toEqual([ALICE]);
  });

  test("rejects when the service can't be reached", async () => {
    const { directory } = settings();
    const { search } = open({ fail: "all" }, directory);
    search.configure(SERVICE);

    await expect(search.search("max")).rejects.toThrow(
      "The search service didn't respond.",
    );
  });

  test("rejects when the service never answers", async () => {
    const { directory } = settings();
    const { search } = open({ hang: true }, directory);
    search.configure(SERVICE);

    await expect(search.search("max")).rejects.toThrow(
      "The search service didn't respond.",
    );
  });

  test("without a directory the setting lasts only for the session", async () => {
    const { search, service } = open({ results: { max: [ALICE] } });

    search.configure(SERVICE);
    search.chooseMethod(GLOBAL.id);
    expect(await search.search("max")).toEqual([ALICE]);
    const next = new ProfileSearch({
      createClient: service.createClient,
      pubkey: ME,
    });
    expect(next.providerUrl).toBe("");
    expect(next.method).toBe("");
  });
});

describe("ProfileSearch ranking method", () => {
  test("the saved method is saved with the address and sent with every search", async () => {
    const { directory, file } = settings();
    const { search, service } = open({ results: { max: [ALICE] } }, directory);
    search.configure(SERVICE);
    search.chooseMethod(WOT.id);
    // Saving the same address again keeps the method.
    search.configure(SERVICE);

    expect(await search.search("max")).toEqual([ALICE]);
    expect(service.searches).toEqual([
      {
        client: SERVICE,
        query: "max",
        limit: 12,
        algorithm: "wot",
        pov: ME,
      },
    ]);
    expect(savedSetting(file)).toEqual({ url: SERVICE, method: "wot" });

    // The next start finds it, and asks the service about it only once.
    const restarted = open({ results: { max: [ALICE] } }, directory);
    expect(restarted.search.method).toBe("wot");
    await restarted.search.search("max");
    await restarted.search.search("gigi");
    expect(restarted.service.searches.map((s) => s.algorithm)).toEqual([
      "wot",
      "wot",
    ]);
    expect(restarted.service.asked).toEqual([SERVICE]);
  });

  test("a global method is asked for without a point of view", async () => {
    const { directory } = settings();
    const { search, service } = open({}, directory);
    search.configure(SERVICE);
    search.chooseMethod(GLOBAL.id);
    await search.search("max");

    expect(service.searches[0]).toEqual({
      client: SERVICE,
      query: "max",
      limit: 12,
      algorithm: "global",
    });
  });

  test("a method the service doesn't offer falls back to its default", async () => {
    const { directory } = settings();
    const { search, service } = open({ results: { max: [ALICE] } }, directory);
    search.configure(SERVICE);
    search.chooseMethod("retired");
    await search.search("max");

    expect(service.searches[0]).toEqual({
      client: SERVICE,
      query: "max",
      limit: 12,
    });
    // The choice stays saved, so it applies again if the service offers it.
    expect(search.method).toBe("retired");
  });

  test("a personalized method needs the account's pubkey", async () => {
    const { directory } = settings();
    const service = fakeService();
    const search = new ProfileSearch({
      directory,
      createClient: service.createClient,
      pubkey: ME,
      timeoutMs: 50,
    });
    search.configure(SERVICE);
    search.chooseMethod(WOT.id);

    // Without the pubkey it falls back to the default.
    const keyless = new ProfileSearch({
      directory,
      createClient: service.createClient,
      timeoutMs: 50,
    });
    await keyless.search("max");
    await search.search("max");
    expect(service.searches.map((s) => s.algorithm)).toEqual([
      undefined,
      "wot",
    ]);
  });

  test("a different address starts over on that service's default method", async () => {
    const { directory } = settings();
    const { search, service } = open({}, directory);
    search.configure(SERVICE);
    search.chooseMethod(WOT.id);

    search.configure(OTHER);
    expect(search.method).toBe("");
    await search.search("max");
    expect(service.searches[0]?.client).toBe(OTHER);
    expect(service.searches[0]?.algorithm).toBeUndefined();
  });

  test("lists a service's methods, its default first, asking it only once", async () => {
    const { directory } = settings();
    const { search, service } = open({}, directory);
    search.configure(SERVICE);

    expect(await search.methods()).toEqual([GLOBAL, WOT]);
    expect(await search.methods()).toEqual([GLOBAL, WOT]);
    expect(await search.methods(OTHER)).toEqual([GLOBAL, WOT]);
    expect(service.asked).toEqual([SERVICE, OTHER]);
    expect(await new ProfileSearch().methods()).toEqual([]);
  });

  test("while the service can't be asked for its methods, searches use its default and each call asks again", async () => {
    const { directory } = settings();
    const { search, service } = open(
      { results: { max: [ALICE] }, fail: "methods" },
      directory,
    );
    search.configure(SERVICE);
    search.chooseMethod(WOT.id);

    await expect(search.methods()).rejects.toThrow(
      "The search service didn't respond.",
    );
    expect(await search.search("max")).toEqual([ALICE]);
    expect(service.searches[0]?.algorithm).toBeUndefined();
    expect(service.asked).toHaveLength(2);
  });
});

describe("directProfileTarget", () => {
  test("keeps an nprofile's relay hints for an invite", () => {
    const hinted = nprofileEncode({
      pubkey: BOB,
      relays: ["wss://relay.example.com"],
    });
    expect(directProfileTarget(`nostr:${hinted}`, true)).toBe(hinted);
    expect(directProfileTarget(hinted, false)).toBe(BOB);
    expect(directProfileTarget(nprofileEncode({ pubkey: BOB }), true)).toBe(
      BOB,
    );
  });

  test("resolves hex keys, npubs and nprofiles to a hex pubkey", () => {
    expect(directProfileTarget(ALICE, false)).toBe(ALICE);
    expect(directProfileTarget(ALICE.toUpperCase(), false)).toBe(ALICE);
    expect(directProfileTarget(npubEncode(BOB), false)).toBe(BOB);
    expect(directProfileTarget(`nostr:${npubEncode(BOB)}`, false)).toBe(BOB);
    expect(directProfileTarget(nprofileEncode({ pubkey: BOB }), false)).toBe(
      BOB,
    );
  });

  test("takes a NIP-05 identifier only when invited, and never a name", () => {
    expect(directProfileTarget("bob@example.com", true)).toBe(
      "bob@example.com",
    );
    expect(directProfileTarget("bob@example.com", false)).toBeNull();
    expect(directProfileTarget("max", true)).toBeNull();
    expect(directProfileTarget("", true)).toBeNull();
  });
});

describe("trailingMention", () => {
  test("is the name after the @ a message ends with, even an empty one", () => {
    expect(trailingMention("@max")).toBe("max");
    expect(trailingMention("hey @gigi")).toBe("gigi");
    expect(trailingMention("hey @")).toBe("");
  });

  test("is undefined unless the message ends in a mention", () => {
    expect(trailingMention("hey @gigi, look")).toBeUndefined();
    expect(trailingMention("bob@example.com")).toBeUndefined();
    expect(trailingMention("hey max")).toBeUndefined();
    expect(trailingMention("/invite @max")).toBeUndefined();
  });
});

describe("insertMention", () => {
  const mention = `nostr:${npubEncode(ALICE)} `;

  test("replaces the typed @name, keeping the rest of the message", () => {
    expect(insertMention("hey @gigi", ALICE)).toBe(`hey ${mention}`);
    expect(insertMention("@gigi", ALICE)).toBe(mention);
    expect(insertMention("hey @", ALICE)).toBe(`hey ${mention}`);
  });

  test("appends the mention to a message without one", () => {
    expect(insertMention("", ALICE)).toBe(mention);
    expect(insertMention("hey", ALICE)).toBe(`hey ${mention}`);
  });
});
