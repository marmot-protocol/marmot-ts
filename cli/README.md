# marmots-cli

The `marmots` command-line client and its per-profile `marmotsd` daemon for end-to-end encrypted [Marmot](https://github.com/marmot-protocol/marmot) groups over Nostr, built for scripts and AI agents. Every command prints JSON; `--json` makes it compact one-line JSON, with errors as JSON on stderr.

> [!WARNING]
> Alpha, built on the unaudited [`@internet-privacy/marmot-ts`](https://www.npmjs.com/package/@internet-privacy/marmot-ts) library. Don't rely on it for sensitive conversations yet.

- **Profiles.** One private daemon per profile owns the signer, relay connections and a SQLite database; commands start it on demand.
- **Key packages.** Publish, list, rotate and purge the key packages others use to invite you.
- **Groups.** Create groups and manage members, admins, metadata, relays, retention and disbanding.
- **Invites.** Invite by hex key, npub or nprofile; preview and accept Welcomes.
- **Messages.** Send, list, reply to and react to chat messages.
- **Watch.** Stream a group's messages and changes as JSON lines, with a named `--cursor` that resumes across restarts.
- **Encrypted media.** Send and download attachments through Blossom servers, with an optional encrypted local cache.

📖 **Full guide:** https://marmot-protocol.github.io/marmot-ts/guide/cli

## Install

```sh
npm install --global @internet-privacy/marmots-cli
```

Requires Node.js 22.13+ (for its built-in SQLite) or Bun. The package installs both `marmots` and `marmotsd`.

Standalone `marmots` and `marmotsd` executables for Linux and macOS, which need no Node.js or Bun, are attached to the [latest GitHub release](https://github.com/marmot-protocol/marmot-ts/releases/latest) with `SHA256SUMS`. Windows executables are attached too, but the daemon cannot run on Windows because it listens on a Unix socket.

## Quick start

```sh
marmots --profile alice config set-relays wss://relay.example
marmots --profile alice signer generate
marmots --profile alice key-package ensure

group=$(marmots --profile alice group create "Team" --json | jq -r .groupId)
marmots --profile alice invite send "$group" npub1...
marmots --profile alice message send "$group" "Hello"
marmots --profile alice watch "$group" --cursor inbox --json
```

The invitee runs `invite list` and `invite accept INVITE` from their own profile. Run `marmots COMMAND --help` for any command family, and see the [CLI guide](https://marmot-protocol.github.io/marmot-ts/guide/cli) for a two-participant walkthrough, watch semantics, media and the daemon lifecycle.

Profiles live in `marmots/` under the platform's user data directory (`~/.local/share` on Linux, `~/Library/Application Support` on macOS); set `MARMOTS_HOME` to move them, or pass `-d DIRECTORY` to use one directory directly.

## Develop from source

From the root of a [marmot-ts](https://github.com/marmot-protocol/marmot-ts) clone:

```sh
pnpm install --frozen-lockfile
pnpm cli --help
```

`pnpm cli` rebuilds the library and the CLI incrementally, then runs `marmots` with your arguments.

## Links

- [CLI guide](https://marmot-protocol.github.io/marmot-ts/guide/cli) and [library documentation](https://marmot-protocol.github.io/marmot-ts/)
- [`@internet-privacy/marmot-ts`](https://www.npmjs.com/package/@internet-privacy/marmot-ts), the library this CLI is built on
- [`opencode-marmot`](https://www.npmjs.com/package/opencode-marmot), an OpenCode plugin that drives this CLI so coding agents can join Marmot groups
- [Changelog](https://github.com/marmot-protocol/marmot-ts/blob/master/cli/CHANGELOG.md)
- License: [MIT](https://github.com/marmot-protocol/marmot-ts/blob/master/cli/LICENSE)
