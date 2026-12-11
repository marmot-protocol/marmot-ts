# Terminal Chat

`marmots-tui` is a terminal chat client for Marmot groups. It keeps your chats and invites in a list on the left, the open conversation on the right, and a status bar at the bottom that shows the keys that matter right now or the latest notice. Everything updates as messages, invites and group changes arrive.

```
 Chats          ctrl+n new   Weekend plans · 3 members
▌Weekend plans          1m   ── Today ──
 Alice: Perfect, I'll…       Bob  10:07 AM
 Book club              2    Yes! What time?
 Alice: Chapter 4 was…
                             You  10:47 AM
 Invites                     Let's meet at 9 at the trailhead
 ✉ Carol                      👍 2
 invited you · enter to view
                            ╭──────────────────────────────╮
 Robin                      │ Message… (/ for commands)    │
 ● online · 3/3 relays      ╰──────────────────────────────╯
 enter send   ↑ select a message   / commands   tab chats   ctrl+k menu
```

## Install

Install `@internet-privacy/marmots-tui` with Bun 1.3.14 or later. The `marmots-tui` command runs under Bun, so an npm install also needs Bun on your PATH.

```sh
bun add --global @internet-privacy/marmots-tui
marmots-tui --version
```

Each [GitHub release](https://github.com/marmot-protocol/marmot-ts/releases/latest) also ships a standalone executable that needs no Bun, Node or install, named `marmots-tui-<os>-<arch>`: `linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64` and `windows-x64.exe`. Check downloads against the release's `SHA256SUMS`.

```sh
curl -fsSL -o marmots-tui https://github.com/marmot-protocol/marmot-ts/releases/latest/download/marmots-tui-linux-x64 && chmod +x marmots-tui && ./marmots-tui
```

Fixes between library releases ship as `marmots-tui-v<version>` releases with the same asset names, downloaded from `releases/download/marmots-tui-v<version>/<asset>`. To try changes that have no release yet, every push to `master` builds the same executables; download them for a day afterwards from the [Release binaries](https://github.com/marmot-protocol/marmot-ts/actions/workflows/release-binaries.yml) run's artifacts while signed in to GitHub, or with `gh run download`.

From a checkout of the repository, run `pnpm install` and then `pnpm tui --profile alice`, which compiles the library before starting the app. `pnpm --dir tui compile` builds a standalone executable for your own platform in `tui/dist/`.

## Start a chat between two profiles

Open two terminals with different profiles:

```sh
marmots-tui --profile alice
marmots-tui --profile bob
```

Each profile generates an account the first time it opens. If it finds no published relay lists, it asks you to set them up with `/mailboxes`, since publishing a key package needs both lists.

1. In Bob's terminal, type `/share` to show his npub and a QR code.
2. In Alice's terminal, type `/new Test`, confirm the chat's relays and optionally its media servers, then type `/invite npub1…` with Bob's npub and press **Enter** to send the invite.
3. In Bob's terminal the invite appears under **Invites** in the chat list. Select it and press **Enter** to see who sent it, then **Enter** again to join.

Many public relays reject the Marmot event kinds (443, 30443, 444, 445 and 1059). For reliable testing, run a permissive local relay such as `nak serve`, `strfry` or `nostr-rs-relay`, and add `ws://127.0.0.1:<port>` to both profiles' lists with `/mailboxes`.

## Options

| Option                     | Meaning                                                                                                                                                                                                              |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--profile <name>`         | Profile to use (default: `default`). See [Data and profiles](#data-and-profiles).                                                                                                                                    |
| `-d`, `--directory <path>` | Use this data directory instead of a named profile. Can't be combined with `--profile`.                                                                                                                              |
| `--sec <hex>`              | Use a specific 32-byte hex Nostr secret key.                                                                                                                                                                         |
| `--ephemeral`              | Keep chats, invites and messages in memory only. Audit logs can still be written.                                                                                                                                    |
| `--audit`                  | Record a Marmot forensic audit log (JSONL) for this account and device.                                                                                                                                              |
| `--audit-path <path>`      | Write the audit log to this path instead of the profile directory. Implies `--audit`.                                                                                                                                |
| `--audit-upload [url]`     | Upload the audit log to a [Goggles](https://goggles.ipf.dev/) tracker on quit and with `/audit`. Implies `--audit`. A bare flag uses `https://goggles.ipf.dev/`; falls back to `$MARMOT_AUDIT_LOG_TRACKER_ENDPOINT`. |
| `--audit-token <token>`    | Bearer token for the tracker, required for non-loopback endpoints. Falls back to `$MARMOT_AUDIT_LOG_TRACKER_TOKEN`.                                                                                                  |
| `--debug`                  | Include full stack traces and cause chains in status errors.                                                                                                                                                         |
| `--logs <path>`            | Enable debug logging and append status and debug lines to this file.                                                                                                                                                 |
| `-V`, `--version`          | Print the version and exit.                                                                                                                                                                                          |
| `-h`, `--help`             | Print the options and exit.                                                                                                                                                                                          |

An unknown option exits with an error instead of starting the app.

## Keys

Press **?** in the chat list, or type `/help`, to see every shortcut and command in the app.

| Where            | Key                      | Does                                                                                                       |
| ---------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Anywhere         | **Ctrl+K**               | Open the menu of every command                                                                             |
|                  | **Ctrl+N**               | Start a new chat                                                                                           |
|                  | **Page Up / Page Down**  | Scroll the conversation; paging past the top loads older messages                                          |
|                  | **Ctrl+C**               | Quit                                                                                                       |
| Chat list        | **↑ / ↓** (or **k / j**) | Choose a chat or invite; the conversation previews the chosen chat                                         |
|                  | **Enter**                | Open the chat, or show the invite with **Join** and **Decline**                                            |
|                  | **d**                    | Dismiss the selected invite                                                                                |
|                  | **Tab**                  | Go to the message box                                                                                      |
|                  | **n** / **?** / **q**    | New chat / help / quit                                                                                     |
| Message box      | **Enter**                | Send                                                                                                       |
|                  | **Tab**                  | Complete a command, a file path after `/attach`, or an `@name` mention; otherwise go back to the chat list |
|                  | **↑** in an empty box    | Select a message                                                                                           |
|                  | **Ctrl+O**               | Send files                                                                                                 |
|                  | **Esc**                  | Cancel a reply, clear the draft, or go back to the chat list                                               |
| Selected message | **Enter** or **r**       | Reply (sent with a NIP-C7 `q` tag)                                                                         |
|                  | **1**–**6**              | React with 👍 ❤️ 😂 🎉 😮 😢 (NIP-25)                                                                      |
|                  | **c**                    | Copy the message as it was written                                                                         |
|                  | **s**                    | Save its files to disk                                                                                     |
|                  | **Esc**                  | Go back to the message box                                                                                 |

## Commands

Type commands in the message box, where suggestions appear as you type, or pick them from the **Ctrl+K** menu. Start a message with `//` to send text that begins with a slash.

| Command                         | Does                                                                        |
| ------------------------------- | --------------------------------------------------------------------------- |
| `/new [name]`                   | Start a new chat: choose its relays and optional media servers              |
| `/invite [who]`                 | Find someone by name, or invite by npub, nprofile, hex key or `name@domain` |
| `/mention [name]`               | Put a mention in your message, even of someone outside the chat             |
| `/attach [paths…] [-- caption]` | Send encrypted files (also `/file` or **Ctrl+O**)                           |
| `/members`                      | See members; admins can promote (**a**) or remove (**x**) people            |
| `/settings`                     | Rename the chat, or change its description or relays (admins)               |
| `/leave`                        | Leave the chat (asks first)                                                 |
| `/disband`                      | Permanently close the chat for everyone (admins; asks first)                |
| `/profile`                      | Edit your name, bio, picture and NIP-05                                     |
| `/share`                        | Show your npub and a QR code so others can invite you                       |
| `/mailboxes`                    | Choose the relays you publish to and receive on (also `/relays`)            |
| `/ranking`                      | Choose the Open Ranking service that finds people                           |
| `/help`                         | Every shortcut and command                                                  |
| `/details`                      | Advanced: the chat's MLS state                                              |
| `/keys`                         | Advanced: inspect or rotate your key package                                |
| `/audit`                        | Upload the audit log (only with `--audit-upload`)                           |
| `/quit`                         | Close the app                                                               |

Group admins can't leave a chat: another admin has to remove your admin role under `/members` first, or you can `/disband` it. A disbanded chat disappears from every member's chat list; its stored history is kept.

## Relays

`/mailboxes` edits the two relay lists your account publishes:

- **Mailboxes:** your NIP-65 relay list (kind 10002), the relays you publish to and read from. People inviting you look for your key packages here.
- **Invite inbox:** your kind 10050 list, where gift-wrapped invitations (Welcomes) arrive.

Each relay is its own row. Highlight one and press **Delete** to remove it, or type an address in the box below the list and press **Enter** to add it; `relay.example.com` is enough, `wss://` is added for you. **Ctrl+S** saves. Until it finds your lists, the app discovers them through `wss://relay.damus.io` and `wss://nos.lol`.

Each chat also has its own relays, where its messages are sent. A new chat starts on your mailbox relays (or those two defaults when none are known), and an admin can change them under `/settings`. Members follow the change once they receive it. When you open a chat, messages sent while you were offline are backfilled from its relays.

The app answers a relay's NIP-42 AUTH challenge only after that relay refuses a request or publish with `auth-required`, never on a bare challenge. Authenticating reveals your public key to that relay, so relays that don't demand it never receive a signed AUTH event.

## Find and mention people

`/invite max`, `/mention max` and `@max` + **Tab** open the same picker:

- **Chat members** are searched on this device first, by display name, name, NIP-05, npub or hex key. A name with one wrong character still matches once it has four letters, and a member without a profile is still found by key.
- **Everyone else** comes from an [Open Ranking](https://github.com/Open-Ranking/protocol) service. Set its address with `/ranking` (or **Find people** in the Ctrl+K menu), then choose how it ranks. Both are saved with the profile and apply at once; an empty address turns ranked search off.
- An npub, nprofile, hex key or `name@domain` given to `/invite` skips the search. An nprofile's relays are searched for the person's key packages too, which reaches people who publish no relay list.

For an invite, members already in the chat are listed last as **in this chat** and can't be chosen; **Enter** goes on to the invite confirmation. For a mention, members come first, and choosing someone replaces the `@name` with a `nostr:npub…` link. The sent message carries a `p` tag for each person mentioned, which is how other clients and chat agents tell who is addressed. A mention never invites anyone or changes who is in the chat.

In the timeline, a mention is shown as `@name`: the person's display name, else their name, else a short npub, highlighted when it names you. **c** still copies the message with its original links.

Names you search for are sent to the ranking service, unsigned. A personalized ranking method also sends your public key.

## Share files

`/attach` (also `/file` or **Ctrl+O**) opens a dialog to pick several files, with an optional caption and media type. You can also type `/attach PATH… -- caption`, with **Tab** completing paths. Files are encrypted and uploaded to the chat's media (Blossom) servers; an "Uploading…" line shows until the message appears. When a chat has no media servers yet, an admin chooses them in the same dialog.

Received images download when they appear. Other files show "not downloaded" until you select the message and press **s**, which saves its files to disk. Saving cleans the sender's file name and never overwrites an existing file.

Downloaded and sent files are kept in the profile's `media/` folder, one folder per chat, and deleted with their message, so images show again after a restart without another download.

## Data and profiles

Each `--profile` is a directory under `marmots-tui/profiles/` in the user data directory: `~/.local/share` on Linux, `~/Library/Application Support` on macOS and `%LOCALAPPDATA%` on Windows. `$XDG_DATA_HOME` replaces the user data directory on any platform, and `$MARMOTS_TUI_HOME` sets the `marmots-tui` directory itself. A profile left in `~/.marmot-opentui/` by the old `examples/opentui` app moves there the first time you open it.

A profile directory holds:

- `identity.key`: the account's raw secret key, generated on first run.
- `state.db`: a SQLite database with chats, key packages, invites and message history. `--ephemeral` keeps this state in memory instead.
- `media/`: the attachment cache.
- `open-ranking.json`: the ranking service and method.
- With `--audit`, `audit-<engine id>.jsonl` and the `audit-device-id` file the engine ID is derived from.

To use another identity, start the app with a different `--profile`, or point `-d` at any directory.

### Audit logs

`--audit` appends forensic rows, with sensitive values obfuscated, to the profile's audit log. To ship it to the Marmot [Goggles](https://goggles.ipf.dev/) tracker, add `--audit-upload` and, for any non-loopback endpoint, `--audit-token <token>`. The app then uploads the log on quit and whenever you type `/audit`, as a `POST` of the raw NDJSON (`Content-Type: application/x-ndjson`); the account identity travels in the rows, not the headers. For local testing, point `--audit-upload` at a loopback `http://127.0.0.1:<port>/…` endpoint, where the token is optional.
