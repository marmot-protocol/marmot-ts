import {
  ADDRESSABLE_KEY_PACKAGE_KIND,
  createInboxRelayListEvent,
  createNip65RelayListEvent,
  filterDeletedKeyPackages,
  getInboxRelays,
  getNip65Relays,
  INBOX_RELAY_LIST_KIND,
  NIP65_RELAY_LIST_KIND,
} from "@internet-privacy/marmot-ts/core";
import type {
  NostrNetworkInterface,
  PublishResponse,
} from "@internet-privacy/marmot-ts/client";
import { ProfileFactory, type EventSigner } from "applesauce-core/factories";
import {
  isEvent,
  type NostrEvent,
  type VerifiedEvent,
  verifyEvent,
} from "applesauce-core/helpers/event";
import { compileFilters, type Filter } from "applesauce-core/helpers/filter";
import {
  getProfileContent,
  type ProfileContent,
} from "applesauce-core/helpers/profile";
import { relaySet } from "applesauce-core/helpers/relays";
import { RelayPool } from "applesauce-relay/pool";
import type { RelayAuthHandler } from "applesauce-relay/types";
import { filter, firstValueFrom, toArray } from "rxjs";

function newest(events: NostrEvent[]): NostrEvent | undefined {
  return events.sort(
    (a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id),
  )[0];
}

function accepted(filters: Filter | Filter[]) {
  const matches = compileFilters(Array.isArray(filters) ? filters : [filters]);
  return filter(
    (event: NostrEvent): event is VerifiedEvent =>
      isEvent(event) && matches(event) && verifyEvent(event),
  );
}

/** The daemon supplies a relay transport; all MLS delivery and storage run in MarmotClient. */
export class CliNetwork implements NostrNetworkInterface {
  readonly #pool = new RelayPool({
    keepAlive: 0,
    subscriptionReconnect: { count: Infinity, delay: 1000 },
  });
  readonly #authenticate: RelayAuthHandler = async ({ relay }) => {
    const response = await relay.authenticate(this.signer);
    if (!response.ok)
      throw new Error(response.message || "Relay authentication failed");
  };

  constructor(
    readonly relays: string[],
    readonly signer: EventSigner,
  ) {}

  close() {
    this.#pool.close();
  }

  async publish(
    relays: string[],
    event: NostrEvent,
  ): Promise<Record<string, PublishResponse>> {
    const results: Record<string, PublishResponse> = {};
    const pending = new Set(relays);
    // Start every copy, then return as soon as any relay acknowledges. A slow relay
    // must not hold a successful group operation open.
    return new Promise((resolve) => {
      if (!pending.size) resolve({});
      for (const url of pending) {
        const finish = (response: PublishResponse) => {
          results[url] = response;
          pending.delete(url);
          if (response.ok || !pending.size) resolve({ ...results });
        };
        void Promise.resolve()
          .then(() =>
            this.#pool
              .relay(url)
              .publish(event, { onAuthRequired: this.#authenticate }),
          )
          .then(finish, (err: unknown) =>
            finish({
              ok: false,
              from: url,
              uncertain: true,
              message: err instanceof Error ? err.message : String(err),
            }),
          );
      }
    });
  }

  request(relays: string[], filters: Filter | Filter[]) {
    if (!relays.length) return Promise.resolve([]);
    return firstValueFrom(
      this.#pool
        .request(relays, filters, { onAuthRequired: this.#authenticate })
        .pipe(accepted(filters), toArray()),
    );
  }

  subscription(relays: string[], filters: Filter | Filter[]) {
    return this.#pool
      .subscription(relays, filters, { onAuthRequired: this.#authenticate })
      .pipe(accepted(filters));
  }

  private async outboxes(pubkey: string) {
    const list = newest(
      await this.request(this.relays, {
        kinds: [NIP65_RELAY_LIST_KIND],
        authors: [pubkey],
      }),
    );
    return list ? getNip65Relays(list, "write") : [];
  }

  private async metadataRelays(pubkey: string) {
    return relaySet(this.relays, await this.outboxes(pubkey));
  }

  async getUserInboxRelays(pubkey: string) {
    const list = newest(
      await this.request(await this.metadataRelays(pubkey), {
        kinds: [INBOX_RELAY_LIST_KIND],
        authors: [pubkey],
      }),
    );
    return list ? getInboxRelays(list) : [];
  }

  async getKeyPackages(pubkey: string) {
    const relays = await this.outboxes(pubkey);
    const events = await this.request(relays, [
      { kinds: [ADDRESSABLE_KEY_PACKAGE_KIND], authors: [pubkey] },
      {
        kinds: [5],
        authors: [pubkey],
        "#k": [String(ADDRESSABLE_KEY_PACKAGE_KIND)],
      },
    ]);
    return filterDeletedKeyPackages(events);
  }

  private async publishOwn(event: NostrEvent) {
    const responses = Object.values(await this.publish(this.relays, event));
    if (!responses.some((r) => r.ok))
      throw new Error(
        responses.map((r) => r.message || r.from).join(", ") ||
          "Configure relays first",
      );
  }

  async advertiseInbox(): Promise<void> {
    const pubkey = await this.signer.getPublicKey();
    // Preserve any previously advertised relays. Publish the signed lists to
    // the configured relays so other agents can discover this device there.
    const previous = await this.request(this.relays, {
      kinds: [NIP65_RELAY_LIST_KIND, INBOX_RELAY_LIST_KIND],
      authors: [pubkey],
    });
    for (const create of [
      createNip65RelayListEvent,
      createInboxRelayListEvent,
    ]) {
      const draft = create({ pubkey, relays: this.relays });
      const existing = newest(
        previous.filter((event) => event.kind === draft.kind),
      );
      if (existing) {
        const available =
          draft.kind === INBOX_RELAY_LIST_KIND
            ? getInboxRelays(existing)
            : getNip65Relays(existing, "write");
        const missing = draft.tags.filter(
          (tag) => !available.includes(tag[1]!),
        );
        if (!missing.length) continue;
        draft.tags = [...existing.tags, ...missing];
        draft.content = existing.content;
        draft.created_at = Math.max(draft.created_at, existing.created_at + 1);
      }
      await this.publishOwn(await this.signer.signEvent(draft));
    }
  }

  async getProfile(pubkey: string) {
    const event = newest(
      await this.request(await this.metadataRelays(pubkey), {
        kinds: [0],
        authors: [pubkey],
      }),
    );
    return {
      pubkey,
      eventId: event?.id ?? null,
      profile: event ? (getProfileContent(event) ?? null) : null,
    };
  }

  async setProfile(update: Pick<ProfileContent, "name" | "about" | "picture">) {
    const pubkey = await this.signer.getPublicKey();
    const previous = newest(
      await this.request(await this.metadataRelays(pubkey), {
        kinds: [0],
        authors: [pubkey],
      }),
    );
    const factory = ProfileFactory.create()
      .override(previous ? (getProfileContent(previous) ?? {}) : {})
      .update(update);
    const event = await factory
      .created(
        Math.max(
          Math.floor(Date.now() / 1000),
          (previous?.created_at ?? 0) + 1,
        ),
      )
      .sign(this.signer);
    await this.publishOwn(event);
    return { pubkey, eventId: event.id, profile: getProfileContent(event) };
  }
}
