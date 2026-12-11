import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ProfileSearch } from "../../helpers/profile-search.js";
import {
  launch,
  people,
  rankingService,
  SERVICE,
  type TestApp,
} from "./test-app.js";

const [ME, MAX, GIGI] = await Promise.all(
  [people.me, people.max, people.gigi].map((who) => who.signer.getPublicKey()),
);

const apps: TestApp[] = [];
const directories: string[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/** The app with its ranking setting saved in a fresh directory. */
async function start(
  options: {
    service?: ReturnType<typeof rankingService>;
    /** Start with the service configured, optionally with a method it doesn't offer. */
    saved?: "address" | "unknown method";
  } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "marmot-ranking-ui-"));
  directories.push(directory);
  const service =
    options.service ?? rankingService({ results: { max: [MAX, GIGI] } });
  const search = new ProfileSearch({
    directory,
    createClient: service.createClient,
    pubkey: ME,
    timeoutMs: 500,
  });
  if (options.saved) search.configure(SERVICE);
  if (options.saved === "unknown method") search.chooseMethod("retired");
  const app = await launch({ search });
  apps.push(app);
  return {
    app,
    service,
    search,
    /** What the app has saved in its data directory. */
    setting: () =>
      JSON.parse(readFileSync(join(directory, "open-ranking.json"), "utf8")),
  };
}

describe("/ranking", () => {
  test("lists the service's methods; the chosen one ranks the next search and is saved", async () => {
    const { app, service, search, setting } = await start();
    await app.type("/ranking");
    await app.press.enter();
    await app.see("Find people");

    await app.type("ranking.example.com");
    await app.press.enter();
    const methods = await app.see("Ranking method");
    expect(methods).toContain("Global PageRank");
    expect(methods).toContain("default");
    expect(methods).toContain("Web of Trust");
    expect(methods).toContain("personalized");
    expect(methods).toContain("sends your public key");

    // Enter takes the highlighted method, the service's default.
    await app.press.enter();
    expect(app.frame()).not.toContain("Ranking method");
    expect(search.method).toBe("global");
    expect(setting()).toEqual({ url: SERVICE, method: "global" });

    // It applies to the next search without a restart.
    await app.type("/invite max");
    await app.press.enter();
    await app.see("2 ranked results");
    expect(service.calls).toEqual([
      { client: SERVICE, query: "max", algorithm: "global" },
    ]);
  });

  test("a personalized method is chosen the same way, and sends the account's key", async () => {
    const { app, service, search } = await start();
    await app.type("/ranking");
    await app.press.enter();
    await app.type(SERVICE);
    await app.press.enter();
    await app.see("Ranking method");

    await app.press.down();
    await app.press.enter();
    expect(search.method).toBe("wot");

    await app.type("/invite max");
    await app.press.enter();
    await app.see("2 ranked results");
    expect(service.calls).toEqual([
      { client: SERVICE, query: "max", algorithm: "wot", pov: ME },
    ]);
  });

  test("an address that isn't allowed keeps the dialog open and changes nothing", async () => {
    const { app, service, search } = await start();
    await app.type("/ranking");
    await app.press.enter();
    await app.type("wss://relay.example.com");
    await app.press.enter();

    const frame = await app.see("Enter an http(s) address without a password");
    expect(frame).toContain("Find people");
    expect(search.providerUrl).toBe("");
    expect(service.calls).toEqual([]);
  });

  test("an empty address turns ranked search off, without asking for a method", async () => {
    const { app, service, search } = await start({ saved: "address" });
    await app.type("/ranking");
    await app.press.enter();
    await app.see("Find people");

    await app.press.backspace(SERVICE.length);
    await app.press.enter();
    expect(app.frame()).not.toContain("Find people");
    expect(app.frame()).not.toContain("Ranking method");
    expect(search.providerUrl).toBe("");
    expect(service.calls).toEqual([]);
  });

  test("a saved method the service doesn't offer says so, and its default is offered", async () => {
    const { app, search } = await start({ saved: "unknown method" });
    await app.type("/ranking");
    await app.press.enter();
    // Saving the same address keeps the saved method, then asks about it.
    await app.press.enter();

    const frame = await app.see("isn't offered by this service");
    expect(frame).toContain("“retired” isn't offered by this service");
    // The service's default is what's highlighted.
    expect(frame).toContain("› Global PageRank");
    await app.press.enter();
    expect(search.method).toBe("global");
  });

  test("Esc in the method step keeps the saved method", async () => {
    const { app, search } = await start({ saved: "address" });
    search.chooseMethod("wot");
    await app.type("/ranking");
    await app.press.enter();
    await app.press.enter();
    const frame = await app.see("Ranking method");
    // The saved method is the one highlighted.
    expect(frame).toContain("› Web of Trust");

    await app.press.escape();
    expect(search.method).toBe("wot");
    expect(app.frame()).not.toContain("Ranking method");
  });

  test("a service that can't be asked says so, and keeps the saved service and method", async () => {
    const { app, search } = await start({
      saved: "address",
      service: rankingService({ unreachable: true }),
    });
    search.chooseMethod("wot");
    await app.type("/ranking");
    await app.press.enter();
    await app.press.enter();

    const frame = await app.see("Couldn't load this service's methods");
    expect(frame).toContain("instead of “wot”");
    // Not knowing the service's methods is not the same as it not offering one.
    expect(frame).not.toContain("isn't offered by this service");
    await app.press.escape();
    expect(app.frame()).not.toContain("Ranking method");
    expect(search.providerUrl).toBe(SERVICE);
    expect(search.method).toBe("wot");
  });
});
