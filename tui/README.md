# marmots-tui

A terminal chat client for [Marmot](https://github.com/marmot-protocol/marmot): end-to-end encrypted group chats over Nostr, built on [marmot-ts](https://github.com/marmot-protocol/marmot-ts) and rendered with [OpenTUI](https://opentui.com).

> [!WARNING]
> Alpha, like the library it is built on. Don't rely on it for sensitive conversations yet.

- **Chats.** Create encrypted group chats, choose the relays that carry them, and keep up with unread counts.
- **Invites.** Invite people by npub, nprofile or `name@domain`, or search for them by name; join or decline incoming invites from the chat list.
- **Mentions, replies and reactions.** `@name` + Tab mentions someone; select a message to reply, react or copy it.
- **Attachments.** Send encrypted files through Blossom servers. A local media cache keeps images and files available after a restart.
- **History.** Messages sent while you were offline are backfilled from the chat's relays.
- **Admin tools.** Manage members and chat settings, or disband a chat for everyone.
- **Profiles.** Keep several accounts apart with `--profile`, each with its own key and data.

📖 **Guide:** https://marmot-protocol.github.io/marmot-ts/guide/tui

## Install

The package needs [Bun](https://bun.sh) 1.3.14 or later:

```bash
bun add --global @internet-privacy/marmots-tui
```

`npm install --global @internet-privacy/marmots-tui` also works when Bun is installed, since the `marmots-tui` command runs under Bun.

Or download a standalone binary that needs no Bun or Node from the [latest GitHub release](https://github.com/marmot-protocol/marmot-ts/releases/latest): `marmots-tui-linux-x64`, `marmots-tui-linux-arm64`, `marmots-tui-darwin-arm64`, `marmots-tui-darwin-x64` or `marmots-tui-windows-x64.exe`, checked against the release's `SHA256SUMS`.

```bash
curl -fsSL -o marmots-tui https://github.com/marmot-protocol/marmot-ts/releases/latest/download/marmots-tui-linux-x64
chmod +x marmots-tui
```

## Quick start

```bash
marmots-tui                  # open the default profile
marmots-tui --profile work   # open (or create) another profile
marmots-tui --help           # list every option
```

An account is generated the first time a profile opens. Type `/share` to show your npub, `/new` to start a chat, `/invite` to add someone, and `/help` for every shortcut and command.

Profiles live in `marmots-tui/profiles/` in the platform's user data directory (`~/.local/share` on Linux, `~/Library/Application Support` on macOS, `%LOCALAPPDATA%` on Windows); set `MARMOTS_TUI_HOME` to use another directory.

## Develop from source

The app lives in the `tui/` workspace of the [marmot-ts repository](https://github.com/marmot-protocol/marmot-ts). It is a React app on OpenTUI that drives the library's `MarmotClient`, with SQLite storage through `bun:sqlite`. From a checkout with Bun on your PATH:

```bash
pnpm install
pnpm tui --profile alice     # compiles the library, then starts the app
pnpm --dir tui compile       # builds a standalone binary in tui/dist/
```

## Links

- [Terminal chat guide](https://marmot-protocol.github.io/marmot-ts/guide/tui)
- [marmot-ts library](https://github.com/marmot-protocol/marmot-ts) and its [documentation](https://marmot-protocol.github.io/marmot-ts/)
- [Changelog](https://github.com/marmot-protocol/marmot-ts/blob/master/tui/CHANGELOG.md)

## License

[MIT](https://github.com/marmot-protocol/marmot-ts/blob/master/LICENSE)
