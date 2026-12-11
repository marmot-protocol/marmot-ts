import type { NostrEvent } from "applesauce-core/helpers/event";
import type { Filter } from "applesauce-core/helpers/filter";
import { relaySet } from "applesauce-core/helpers/relays";
import type { RelayPool as AsRelayPool } from "applesauce-relay/pool";
import type { AuthSigner, RelayRequestOptions } from "applesauce-relay/types";

import type {
  NostrNetworkInterface,
  BackfillOptions,
  BackfillResult,
  PublishResponse,
  Subscribable,
} from "@internet-privacy/marmot-ts/client";

import { createRelayAuthHandler } from "./relay-auth.js";
import type { Directory } from "./discovery.js";
import { syncBackfill } from "./sync-backfill.js";

function resolveRelays(relays: string[], fallback: string[]): string[] {
  return relays.length ? relays : fallback;
}

export interface RelayPoolOptions {
  /**
   * When set, relays that refuse a REQ/EVENT with `auth-required` are
   * answered with a NIP-42 AUTH signed by this signer (see relay-auth.ts).
   */
  authSigner?: AuthSigner;
}

/**
 * Thin adapter over `applesauce-relay`'s {@link AsRelayPool} that implements
 * marmot-ts's {@link NostrNetworkInterface} for the TUI demo. The pool is shared
 * with the {@link Directory} so relay-list/profile discovery reuses the same
 * connections, and `getUserInboxRelays` delegates to the Directory's loader.
 * When constructed with an `authSigner` it also answers NIP-42 AUTH challenges
 * for relays that demand auth (see relay-auth.ts).
 */
export class RelayPool implements NostrNetworkInterface {
  /** Relays used when a call passes an empty relay list. Mutable: startup may
   * adopt the user's published NIP-65 relays after construction. */
  defaultRelays: string[];

  readonly #pool: AsRelayPool;
  readonly #directory: Directory;
  /** Relay hints per pubkey, from {@link addRelayHints}. */
  readonly #hints = new Map<string, string[]>();
  #onAuthRequired?: ReturnType<typeof createRelayAuthHandler>;
  #closed = false;
  readonly #backfillAbort = new AbortController();

  constructor(
    pool: AsRelayPool,
    defaultRelays: string[],
    directory: Directory,
    options: RelayPoolOptions = {},
  ) {
    this.#pool = pool;
    this.defaultRelays = defaultRelays;
    this.#directory = directory;
    if (options.authSigner) {
      this.#onAuthRequired = createRelayAuthHandler(options.authSigner);
    }
  }

  async publish(
    relays: string[],
    event: NostrEvent,
  ): Promise<Record<string, PublishResponse>> {
    if (this.#closed) return {};
    const targets = resolveRelays(relays, this.defaultRelays);
    const results: Record<string, PublishResponse> = {};
    // Start every permitted target before releasing the first ACK. Outstanding
    // attempts continue independently and cannot undo a successful publication.
    return new Promise((resolve) => {
      const targetsLeft = new Set(targets);
      if (!targetsLeft.size) resolve({});
      for (const url of targetsLeft) {
        void Promise.resolve()
          .then(() =>
            this.#pool.relay(url).publish(event, {
              onAuthRequired: this.#onAuthRequired,
            }),
          )
          .then(
            (response) => finish(url, response),
            (error: unknown) =>
              finish(url, {
                from: url,
                ok: false,
                uncertain: true,
                message: error instanceof Error ? error.message : String(error),
              }),
          );
      }
      function finish(url: string, response: PublishResponse): void {
        results[url] = response;
        targetsLeft.delete(url);
        if (response.ok || !targetsLeft.size) resolve({ ...results });
      }
    });
  }

  async request(
    relays: string[],
    filters: Filter | Filter[],
    /**
     * Set `waitForAuth: false` for public lookups that should fail rather
     * than authenticate when a relay refuses them. Authentication in v7 is
     * scoped to each operation; unrelated public requests remain independent.
     */
    options?: Pick<RelayRequestOptions, "waitForAuth">,
  ): Promise<NostrEvent[]> {
    if (this.#closed) return [];
    const targets = resolveRelays(relays, this.defaultRelays);
    const collected: NostrEvent[] = [];
    await new Promise<void>((resolve, reject) => {
      this.#pool
        .request(targets, filters, {
          onAuthRequired: this.#onAuthRequired,
          ...options,
        })
        .subscribe({
          next: (event) => collected.push(event),
          error: reject,
          complete: () => resolve(),
        });
    });
    return collected;
  }

  backfill(
    relays: string[],
    filter: Filter,
    options: BackfillOptions = {},
  ): Promise<BackfillResult> {
    const signal = options.signal
      ? AbortSignal.any([options.signal, this.#backfillAbort.signal])
      : this.#backfillAbort.signal;
    return syncBackfill(
      this.#pool,
      resolveRelays(relays, this.defaultRelays),
      filter,
      {
        signal,
        getSyncPairs: options.getSyncPairs,
        negotiate: (url, store, range) =>
          this.#pool.relay(url).negentropy(store, range, { signal }),
        onAuthRequired: this.#onAuthRequired
          ? (context) =>
              this.#onAuthRequired!({
                relay: this.#pool.relay(context.url),
              })
          : undefined,
      },
    );
  }

  subscription(
    relays: string[],
    filters: Filter | Filter[],
  ): Subscribable<NostrEvent> {
    if (this.#closed) {
      return {
        subscribe: (observer) => {
          observer.complete?.();
          return { unsubscribe: () => {} };
        },
      };
    }
    const targets = resolveRelays(relays, this.defaultRelays);
    return this.#pool.subscription(targets, filters, {
      onAuthRequired: this.#onAuthRequired,
    });
  }

  /**
   * Remembers relays learned for `pubkey` outside its relay lists (an
   * nprofile's or NIP-05's relay hints), for finding its inbox list and as the
   * Welcome destination when it publishes none.
   */
  addRelayHints(pubkey: string, relays: string[]): void {
    if (!relays.length) return;
    this.#hints.set(pubkey, relaySet(this.#hints.get(pubkey), relays));
  }

  /**
   * The recipient's kind 10050 inbox relays; without that list, the relay
   * hints remembered for it (the spec's contextual hints), else the default
   * relays.
   */
  async getUserInboxRelays(pubkey: string): Promise<string[]> {
    const hints = this.#hints.get(pubkey) ?? [];
    const fallback = hints.length ? hints : this.defaultRelays;
    if (this.#closed) return fallback;
    const relays = await this.#directory.welcomeInboxes(
      pubkey,
      relaySet(hints, this.defaultRelays),
    );
    return relays.length ? relays : fallback;
  }

  get relayCount(): number {
    return this.#pool.relays.size;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#backfillAbort.abort();
    this.#directory.close();
    this.#pool.close();
  }
}
