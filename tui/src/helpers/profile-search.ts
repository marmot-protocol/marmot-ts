import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  normalizeToProfilePointer,
  normalizeToPubkey,
  npubEncode,
} from "applesauce-core/helpers/pointers";
import {
  OpenRanking,
  type OpenRankingAlgorithm,
  type OpenRankingRequestOptions,
} from "applesauce-extra/open-ranking";

import { normalizeServerInput } from "../marmot/format.js";

/** Where the service's address and ranking method are saved, in the app's data directory. */
const SETTING_FILE = "open-ranking.json";

/** The Open Ranking endpoint that searches for people (ORE-05). */
const SEARCH_ENDPOINT = "/search/pubkeys";

/** How many people one search asks the service for. */
const SEARCH_LIMIT = 12;

/** A service that takes longer than this counts as unreachable. */
const SEARCH_TIMEOUT_MS = 10_000;

const INVALID_ADDRESS =
  "Enter an http(s) address without a password, query or fragment.";
const UNREACHABLE = "The search service didn't respond.";

/** A NIP-05 internet identifier, `name@domain`. */
const NIP05 = /^[^@\s/]+@[^@\s/]+$/;

const isPubkey = (text: string) => /^[0-9a-f]{64}$/.test(text);

/** Whether `value` is shaped like a NIP-05 internet identifier, `name@domain`. */
export function isNip05(value: string): boolean {
  return NIP05.test(value);
}

/** A ranking method: one of the algorithms a service offers for an endpoint. */
export type RankingMethod = OpenRankingAlgorithm;

/** What the setting file holds. An empty `url` means no service, an empty `method` the service's default. */
type Setting = { url: string; method: string };

/** The part of Applesauce's Open Ranking client this app uses. */
export type RankingClient = Pick<
  OpenRanking,
  "provider" | "userSearch" | "discover"
>;

export type ProfileSearchOptions = {
  /** Directory the setting is saved in. Left out, the setting isn't saved. */
  directory?: string;
  /** Creates the client for a service address. Tests substitute a fake. */
  createClient?: (provider: string) => RankingClient;
  /** How long a request may take before the service counts as unreachable. */
  timeoutMs?: number;
  /**
   * This account's pubkey. A personalized method ranks from the account's
   * point of view, and needs it; without one such a method can't be used.
   */
  pubkey?: string;
};

/**
 * Turns what someone typed into an Open Ranking service address, or null
 * when it can't be one. `ranking.example.com` becomes
 * `https://ranking.example.com` and a trailing slash is dropped. Only http(s)
 * addresses without a password, query or fragment are accepted.
 */
export function parseRankingUrl(text: string): string | null {
  const url = normalizeServerInput(text);
  if (!url) return null;
  // The URL parser drops an empty `user@`, so look for a password in what was
  // typed rather than in the normalized address.
  const typed = text.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  const { search, hash } = new URL(url);
  if (typed.split(/[/?#]/)[0]?.includes("@") || search || hash) return null;
  return url;
}

/**
 * The methods a service's capability document lists for searching people, in
 * the service's order (its default first). The document arrives over the
 * network, so anything malformed is ignored; `name` and `description` are
 * optional in the protocol.
 */
export function searchMethods(capabilities: unknown): RankingMethod[] {
  const document =
    typeof capabilities === "object" && capabilities !== null
      ? (capabilities as Record<string, unknown>)
      : {};
  const listed: unknown = document[SEARCH_ENDPOINT];
  if (!Array.isArray(listed)) return [];
  return listed.flatMap((entry: unknown) => {
    if (typeof entry !== "object" || entry === null) return [];
    const { id, name, description, pov } = entry as Record<string, unknown>;
    if (typeof id !== "string" || !id) return [];
    return [
      {
        id,
        name: typeof name === "string" ? name : "",
        description: typeof description === "string" ? description : "",
        pov: pov === true,
      },
    ];
  });
}

/** `promise`'s result, or a rejection once `ms` passes. */
function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(UNREACHABLE)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(new Error(UNREACHABLE, { cause: error }));
      },
    );
  });
}

/**
 * Finds people through an Open Ranking service, and remembers which one and
 * how it should rank.
 *
 * The service's address and the ranking method chosen on it are saved in the
 * app's data directory and read back on the next start. An empty address means
 * there is no service: nothing is searched and nothing leaves the app.
 * Searches are unsigned, so the service learns only the names typed into the
 * profile picker (and the account's pubkey, for a personalized method).
 */
export class ProfileSearch {
  readonly #file?: string;
  readonly #createClient: (provider: string) => RankingClient;
  readonly #timeoutMs: number;
  readonly #pubkey?: string;
  #setting: Setting;
  #client?: RankingClient;
  /**
   * The methods each service address offers. Only an answer is kept, so a
   * service that couldn't be asked is asked again next time.
   */
  readonly #methods = new Map<string, Promise<RankingMethod[]>>();

  constructor(options: ProfileSearchOptions = {}) {
    this.#file = options.directory
      ? join(options.directory, SETTING_FILE)
      : undefined;
    this.#createClient =
      options.createClient ?? ((provider) => new OpenRanking(provider));
    this.#timeoutMs = options.timeoutMs ?? SEARCH_TIMEOUT_MS;
    this.#pubkey = options.pubkey;
    // A damaged or hand-edited file only leaves search off. It must never
    // keep the app from starting.
    this.#setting = this.#read();
    if (this.#setting.url) {
      this.#client = this.#createClient(this.#setting.url);
    }
  }

  /** The service's address, or "" while ranked search is off. */
  get providerUrl(): string {
    return this.#setting.url;
  }

  /** The id of the ranking method chosen for the service; "" is its default. */
  get method(): string {
    return this.#setting.method;
  }

  /**
   * Saves `text` as the service's address and starts using it at once. An
   * empty `text` turns ranked search off. Throws, changing nothing, when the
   * text isn't a valid address.
   *
   * Methods belong to the service that offers them, so a different address
   * starts over on that service's default; saving the same address keeps the
   * chosen method.
   */
  configure(text: string): void {
    const url = text.trim() ? parseRankingUrl(text) : "";
    if (url === null) throw new Error(INVALID_ADDRESS);
    const method = url === this.#setting.url ? this.#setting.method : "";
    this.#save({ url, method });
    // A new client leaves everything the old service cached behind.
    this.#client = url ? this.#createClient(url) : undefined;
  }

  /** Chooses `id` among the service's ranking methods; "" chooses its default. */
  chooseMethod(id: string): void {
    this.#save({ ...this.#setting, method: id });
  }

  /**
   * The ranking methods `url` (the configured service by default) offers for
   * searching people, its default first. Rejects when the service can't be
   * asked; the next call tries again.
   */
  methods(url = this.#setting.url): Promise<RankingMethod[]> {
    if (!url) return Promise.resolve([]);
    let found = this.#methods.get(url);
    if (!found) {
      // A fresh client each time: Applesauce's remembers a failed request for
      // as long as it lives.
      found = within(this.#createClient(url).discover(), this.#timeoutMs).then(
        searchMethods,
      );
      this.#methods.set(url, found);
      found.catch(() => this.#methods.delete(url));
    }
    return found;
  }

  /**
   * The people the service ranks highest for `term`, best first, as hex
   * pubkeys. Resolves to an empty list while ranked search is off. Rejects
   * when the service can't be reached, so the picker can say so.
   */
  async search(term: string): Promise<string[]> {
    const client = this.#client;
    const query = term.trim();
    if (!client || !query) return [];
    const method = await this.#chosenMethod();
    const options: OpenRankingRequestOptions = method
      ? { algorithm: method.id }
      : {};
    if (method?.pov && this.#pubkey) options.pov = this.#pubkey;
    const results = await within(
      client.userSearch(query, SEARCH_LIMIT, options),
      this.#timeoutMs,
    );
    const pubkeys = new Set<string>();
    for (const { pubkey } of results) {
      if (typeof pubkey !== "string") continue;
      const key = pubkey.toLowerCase();
      if (isPubkey(key)) pubkeys.add(key);
    }
    return [...pubkeys];
  }

  /**
   * The saved method as the configured service describes it, or undefined to
   * let the service rank by its own default: when no method is saved, when
   * the service doesn't offer the saved one, or when it can't be asked. A
   * service answers `422` to a method it doesn't offer, so the saved one is
   * only sent once the service has listed it.
   */
  async #chosenMethod(): Promise<RankingMethod | undefined> {
    const id = this.#setting.method;
    if (!id) return undefined;
    const offered = await this.methods().then(
      (list) => list.find((method) => method.id === id),
      () => undefined,
    );
    return offered?.pov && !this.#pubkey ? undefined : offered;
  }

  #read(): Setting {
    const empty: Setting = { url: "", method: "" };
    if (!this.#file) return empty;
    let text: string;
    try {
      text = readFileSync(this.#file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty;
      throw error;
    }
    try {
      const saved: unknown = JSON.parse(text);
      if (typeof saved !== "object" || saved === null) return empty;
      const { url, method } = saved as Record<string, unknown>;
      const address = parseRankingUrl(typeof url === "string" ? url : "") ?? "";
      return {
        url: address,
        method: address && typeof method === "string" ? method : "",
      };
    } catch {
      return empty;
    }
  }

  /** Replaces the saved setting in one step, so a crash can't leave half of it. */
  #save(setting: Setting): void {
    this.#setting = setting;
    if (!this.#file) return;
    const temporary = `${this.#file}.${randomUUID()}`;
    try {
      writeFileSync(temporary, JSON.stringify(setting));
      renameSync(temporary, this.#file);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
}

/**
 * The identity `text` names directly (a hex key, npub or nprofile, with or
 * without `nostr:`) as a hex pubkey, or null when it names none. With
 * `forInvite`, `name@domain` and an nprofile carrying relay hints are returned
 * as typed (minus `nostr:`), so the invite lookup can resolve the address and
 * search the hinted relays for KeyPackages.
 */
export function directProfileTarget(
  text: string,
  forInvite: boolean,
): string | null {
  const value = text.trim();
  if (forInvite && isNip05(value)) return value;
  const code = value.replace(/^nostr:/i, "");
  if (forInvite && normalizeToProfilePointer(code)?.relays?.length) return code;
  return normalizeToPubkey(code);
}

/**
 * The name typed after the `@` a message ends with ("" for a bare `@`), or
 * undefined when it doesn't end in a mention. A slash command such as
 * `/invite @max` is never a mention.
 */
export function trailingMention(draft: string): string | undefined {
  if (draft.startsWith("/")) return undefined;
  return /(?:^|\s)@([^\s@]*)$/.exec(draft)?.[1];
}

/**
 * `draft` with the `@name` it ends with replaced by a `nostr:npub…` mention
 * of `pubkey`, followed by a space so the message can carry on. A draft
 * without a trailing mention has the mention appended.
 */
export function insertMention(draft: string, pubkey: string): string {
  const name = trailingMention(draft);
  const before =
    name === undefined ? draft : draft.slice(0, -(name.length + 1));
  const gap = before && !/\s$/.test(before) ? " " : "";
  return `${before}${gap}nostr:${npubEncode(pubkey)} `;
}
