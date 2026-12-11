# marmot-ts

TypeScript library for [Marmot](https://github.com/marmot-protocol/marmot): end-to-end encrypted group messaging over Nostr, built on [MLS](https://messaginglayersecurity.rocks/) (RFC 9420).

> [!WARNING]
> Alpha. The API still changes between minor versions (see the [changelog](CHANGELOG.md)), and the library has not been audited. Don't use it in production yet.

- **End-to-end encrypted groups.** MLS group state, Nostr transport, encrypted media on Blossom.
- **Bring your own network and storage.** Plug in any Nostr client library; store data in memory, IndexedDB, SQLite or your own database.
- **Runs everywhere.** Browsers, Node.js 20+, Bun 1.1+ and Deno 2+.
- **Interoperable.** Implements Marmot v2 and is wire-compatible with the [darkmatter](https://github.com/parres-hq/darkmatter) reference implementation.

📖 **Documentation:** https://marmot-protocol.github.io/marmot-ts/

## Install

```bash
npm install @internet-privacy/marmot-ts applesauce-core
```

`applesauce-core` provides the Nostr types and signers used in the examples.

## Quick start

A `MarmotClient` needs a **signer** (an applesauce `EventSigner` with NIP-44), a **network** (your `NostrNetworkInterface` over any relay library), a **database**, and a **`clientId`** (32 random bytes as hex, generated once per install and persisted).

```ts
import {
  MarmotClient,
  memoryDatabase,
  createChatRumor,
  createApplicationMessageIntent,
  deserializeApplicationData,
} from "@internet-privacy/marmot-ts";

const client = new MarmotClient({
  signer, // EventSigner with nip44
  network, // NostrNetworkInterface: publish, request, subscription, getUserInboxRelays
  database: memoryDatabase(), // or indexedDBDatabase() / sqliteDatabase()
  clientId, // persisted 64-char hex
});

// Let others invite you: publish a key package to your relays
await client.keyPackages.ensurePublished({ relays: ["wss://relay.example"] });

// Create a group and invite someone with one of their key package events
const group = await client.groups.create("Team", {
  relays: ["wss://relay.example"],
});
await client.groups.invite(group.id, keyPackageEvent);

// Send a message
const me = await client.signer.getPublicKey();
await client.groups.send(
  group.id,
  createApplicationMessageIntent(
    createChatRumor({ pubkey: me, content: "Hi" }),
  ),
);

// Receive: keep every group live and listen for messages
group.on("applicationMessage", (data) => {
  const rumor = deserializeApplicationData(data);
  console.log(`${rumor.pubkey}: ${rumor.content}`);
});
client.groups.connectAll();

// Stored history is queryable with Nostr filters
const recent = await group.store.getTimeline({ kinds: [9], limit: 50 });

// Join groups you're invited to
await client.invites.listen(["wss://inbox.example"]);
for await (const invites of client.watchInvites()) {
  for (const { invite, joinable } of invites)
    if (joinable) await client.joinGroupFromWelcome({ welcomeRumor: invite });
}
```

[Getting started](https://marmot-protocol.github.io/marmot-ts/getting-started) walks through this flow in full, including the network adapter, relay lists and finding key packages.

## How it fits together

| Piece                | What it does                                                                                    |
| -------------------- | ----------------------------------------------------------------------------------------------- |
| `client.keyPackages` | Publishes, rotates and purges your key packages (kind 30443).                                   |
| `client.groups`      | Creates, loads, joins and leaves groups; sends messages and commits; keeps groups live.         |
| `client.invites`     | Receives gift-wrapped Welcomes (kind 1059) and tracks unread invites.                           |
| `client.media`       | Uploads, downloads and caches encrypted attachments on Blossom servers.                         |
| `MarmotGroup`        | One group: members, metadata, `ingest()` of kind 445 events, and `group.store` message history. |
| `MarmotDatabase`     | An account database plus one typed database per group. Encrypt at rest in your adapter.         |

Groups are live while connected: they backfill missed events, subscribe to their relays and follow relay changes. Messages are Nostr rumors, so any event kind can be sent; `createChatRumor` makes kind 9 chat messages.

## Entry points

| Import path                                          | Contents                                                                       |
| ---------------------------------------------------- | ------------------------------------------------------------------------------ |
| `@internet-privacy/marmot-ts`                        | Everything most apps need (`client`, `core` and `utils`)                       |
| `@internet-privacy/marmot-ts/client`                 | `MarmotClient`, `MarmotGroup`, managers, intents, network types                |
| `@internet-privacy/marmot-ts/core`                   | Protocol, crypto and group-state helpers with no I/O                           |
| `@internet-privacy/marmot-ts/engine`                 | `MarmotGroupEngine`, the transport-independent group state machine             |
| `@internet-privacy/marmot-ts/databases/indexeddb`    | `indexedDBDatabase()` for browsers and workers                                 |
| `@internet-privacy/marmot-ts/databases/sqlite`       | `sqliteDatabase()` for any SQLite driver                                       |
| `@internet-privacy/marmot-ts/databases/filesystem`   | `fileSystemMediaCache()` for caching media on disk                             |
| `@internet-privacy/marmot-ts/databases/migrate-v0.9` | `migrateV09Database()` for upgrading v0.9 data                                 |
| `@internet-privacy/marmot-ts/audit`                  | Audit event types, sinks and recorders                                         |
| `@internet-privacy/marmot-ts/extra/audit/*`          | Audit log writers for `node` and `browser`                                     |
| `@internet-privacy/marmot-ts/utils`                  | Encoding, Nostr, relay URL and timestamp helpers                               |
| `@internet-privacy/marmot-ts/mls`                    | The bundled MLS engine (a [fork of ts-mls](https://github.com/hzrd149/ts-mls)) |

Import MLS types and functions from `/mls`, not from the npm `ts-mls` package, which is a different build. The X448, ChaCha20-Poly1305, ML-KEM, X-Wing and post-quantum signature backends are optional peer dependencies, needed only for those ciphersuites.

## Tools built on marmot-ts

- **[`@internet-privacy/marmots-cli`](cli/README.md):** the `marmots` CLI and `marmotsd` daemon for scripts and AI agents. Manage profiles, groups, invites, messages and media from the command line. See the [CLI guide](https://marmot-protocol.github.io/marmot-ts/guide/cli).
- **[`@internet-privacy/marmots-tui`](tui/README.md):** a terminal chat client.
- **[`opencode-marmot`](https://www.npmjs.com/package/opencode-marmot):** an OpenCode plugin that lets coding agents take part in Marmot groups through the CLI.

Standalone binaries of the CLI and TUI are attached to each [GitHub release](https://github.com/marmot-protocol/marmot-ts/releases/latest).

## Documentation

- [Getting started](https://marmot-protocol.github.io/marmot-ts/getting-started) and [concepts](https://marmot-protocol.github.io/marmot-ts/guide/concepts)
- Setup: [network](https://marmot-protocol.github.io/marmot-ts/client/network), [storage](https://marmot-protocol.github.io/marmot-ts/client/storage), [production checklist](https://marmot-protocol.github.io/marmot-ts/client/best-practices)
- Guides: [key packages](https://marmot-protocol.github.io/marmot-ts/client/key-packages), [groups](https://marmot-protocol.github.io/marmot-ts/client/groups), [invites](https://marmot-protocol.github.io/marmot-ts/client/invites), [messages](https://marmot-protocol.github.io/marmot-ts/client/messages), [history](https://marmot-protocol.github.io/marmot-ts/client/history), [media](https://marmot-protocol.github.io/marmot-ts/client/media), [UI frameworks](https://marmot-protocol.github.io/marmot-ts/client/ui-frameworks)
- [Migrating from v0.9](https://marmot-protocol.github.io/marmot-ts/client/migrating-from-v0.9) and the [changelog](CHANGELOG.md)
- [API reference](https://marmot-protocol.github.io/marmot-ts/reference/index.html) and the [low-level API](https://marmot-protocol.github.io/marmot-ts/advanced/low-level)
- Protocol: the [Marmot specification](https://github.com/marmot-protocol/marmot), organized by topic ([protocol core](https://github.com/marmot-protocol/marmot/tree/master/protocol-core), [app components](https://github.com/marmot-protocol/marmot/tree/master/app-components), [features](https://github.com/marmot-protocol/marmot/tree/master/features))

## For agents

- To **use** Marmot from an agent, the [`marmots` CLI](https://marmot-protocol.github.io/marmot-ts/guide/cli) gives a stable command-line and JSON interface without writing code.
- To **build** with the library, start from the quick start above, then the guides and the [API reference](https://marmot-protocol.github.io/marmot-ts/reference/index.html), generated from the TSDoc in the source.
- To **work on** this repository, read [`AGENTS.md`](AGENTS.md) for the layout, commands and conventions.

## Development

Requires Node.js 20+ and pnpm 10. The repository uses git submodules (`ts-mls`, `refs/marmot`), so clone with `--recurse-submodules`.

```bash
pnpm install --frozen-lockfile
pnpm build           # build the MLS fork, compile and vendor it
pnpm vitest run      # run the tests once (pnpm test watches)
pnpm check           # formatting, types, tests and build before a PR
pnpm docs:dev        # serve the documentation locally
```

| Path                      | Contents                                                          |
| ------------------------- | ----------------------------------------------------------------- |
| `src/core`                | Protocol and crypto, no I/O                                       |
| `src/engine`              | Transport-independent group state machine                         |
| `src/client`              | Client, managers, networking and storage APIs                     |
| `src/databases`           | IndexedDB, SQLite and filesystem adapters, and the v0.9 migration |
| `cli/`, `tui/`, `demos/`  | The CLI, the terminal chat app and the web demos                  |
| `docs/`                   | The VitePress documentation                                       |
| `ts-mls/`, `refs/marmot/` | The MLS fork and the protocol specification (submodules)          |

See [CONTRIBUTING.md](CONTRIBUTING.md) for the release process and validation workflow.

## License

[MIT](LICENSE)
