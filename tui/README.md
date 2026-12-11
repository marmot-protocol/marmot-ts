# marmot-opentui

A terminal chat client for `@internet-privacy/marmot-ts`, rendered with the
[OpenTUI](https://opentui.com) **React** reconciler. It speaks the same
darkmatter **Marmot v2** wire format and interoperates with the Rust reference
crates on the happy path:

> publish KeyPackage → discover peer → invite → welcome → join → exchange text

The app is a live chat client: a chat list
with invites, a sticky-scrolling conversation, and slash commands — all
updating reactively as protocol state changes.

## Why this example exists

It is a testbed for the library's **React / async-generator integration**. The
UI is driven by three of the library's own async surfaces:

| Library surface                  | Type            | Consumed by                                                                    |
| -------------------------------- | --------------- | ------------------------------------------------------------------------------ |
| `client.groups.watch()`          | async generator | controller → `useChat()` → the sidebar group list                              |
| `client.invites.watchUnread()`   | async generator | `useWatchedInvites()` → the pending-invite list (filtered to held KeyPackages) |
| `group.ingest(events)`           | async generator | the controller, to decrypt incoming relay events                               |
| `group.on("applicationMessage")` | event emitter   | the controller, to append to the message timeline                              |

The generic [`useAsyncIterable`](src/hooks/use-async-iterable.ts) hook is the
bridge: it pumps each value an `async *` generator yields into React state and
`return()`s the generator on unmount so the library's internal listeners are
detached. That hook is the thing this example is really here to exercise.

## Architecture

- **`src/marmot/controller.ts`** — `MarmotController`, a headless driver for the
  marmot-ts lifecycle (publish identity, restore groups, subscribe to relays,
  drain `ingest`, local echo). It exposes an immutable snapshot for React via
  `useSyncExternalStore`. This is the imperative half the async generators can't
  express.
- **`src/hooks/`** — `useAsyncIterable` (the generator → state bridge),
  `useChat` / `useWatchedInvites` (the React entry points),
  and `useProfile` / `useDisplayName` (applesauce's `castUser(...).profile$`
  cast + the `use$` hook, so member/author display names auto-load and stay
  reactive instead of being prefetched and threaded through the controller).
- **`src/components/`** — the OpenTUI React tree: `App` lays out the
  `Sidebar` (chats + invites), the `ChatView` (header, timeline, `Composer`) and
  the `StatusBar`; `ModalHost` renders whichever dialog is open.
  `hooks/use-commands.ts` defines every action once, shared by the slash
  commands and the Ctrl+K `MenuModal`; `hooks/use-navigation.tsx` holds focus,
  selection, unread counts and the composer draft.
- **`src/helpers/`** — `RelayPool`, `Directory` (imperative relay-list/profile
  lookups that read from the shared `EventStore`, whose loader auto-fetches and
  de-duplicates — the same cache the reactive UI casts read). Storage is the
  library's `sqliteDatabase` adapter over a `bun:sqlite` connection (see
  `src/marmot/setup.ts`).

## Try it without cloning

The `@internet-privacy/marmots-tui` package provides the `marmots-tui` command
for Bun 1.3.14 and later.

Each marmot-ts [GitHub release](https://github.com/marmot-protocol/marmot-ts/releases/latest)
ships a standalone binary for Linux, macOS and Windows; no Bun, Node or clone
needed. On Linux x64:

```bash
curl -fsSL -o marmots-tui https://github.com/marmot-protocol/marmot-ts/releases/latest/download/marmots-tui-linux-x64 && chmod +x marmots-tui && ./marmots-tui --profile alice
```

For other platforms swap the asset name for `marmots-tui-linux-arm64`,
`marmots-tui-darwin-arm64`, `marmots-tui-darwin-x64` or
`marmots-tui-windows-x64.exe`, and check downloads against the release's
`SHA256SUMS`. The same releases carry the `marmots` CLI and `marmotsd` daemon
under the same naming scheme. Fixes between library releases ship as
`marmots-tui-v<version>` releases with the same asset names; download them
from `releases/download/marmots-tui-v<version>/<asset>`. To try changes that
have no release yet, download the binaries built by each push to `master` from
the [Release binaries](https://github.com/marmot-protocol/marmot-ts/actions/workflows/release-binaries.yml)
run's artifacts (kept for a day; sign in to GitHub, or use `gh run download`).

## Runtime

OpenTUI's renderer uses native FFI. **Bun 1.3.14+ is required** (Node needs 26.4+ with
experimental FFI flags). This example's scripts run under Bun; the rest of the
repo still uses pnpm for installs.

## Prerequisites

Install workspace dependencies from the repo root and make sure
[Bun](https://bun.sh) is on your PATH:

```bash
pnpm install
```

## Run

```bash
# from the repo root
pnpm tui --profile alice
# in a second terminal
pnpm tui --profile bob
```

`pnpm tui` compiles the workspace library before launching the TUI. Run
`pnpm tui --help` to see the available options.

### Flags

| Flag                       | Default     | Meaning                                                                                                                                                                                           |
| -------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--profile <name>`         | `default`   | Profile to use; see [Where data lives](#where-data-lives). Same naming rules as the `marmots` CLI.                                                                                                |
| `-d`, `--directory <path>` | (none)      | Use this data directory instead of a named profile; can't be combined with `--profile`.                                                                                                           |
| `--sec <hex>`              | (generated) | Use a specific 32-byte hex Nostr secret key.                                                                                                                                                      |
| `--ephemeral`              | off         | Keep app state in memory; audit can still write when enabled.                                                                                                                                     |
| `--audit`                  | off         | Record Marmot forensic audit JSONL for this account/device.                                                                                                                                       |
| `--audit-path <path>`      | account dir | Write audit JSONL to a custom path; implies `--audit`.                                                                                                                                            |
| `--audit-upload [url]`     | off         | Upload the audit JSONL to a Goggles tracker on quit and on demand (`/audit`); implies `--audit`. A bare flag uses `https://goggles.ipf.dev/`; falls back to `$MARMOT_AUDIT_LOG_TRACKER_ENDPOINT`. |
| `--audit-token <tok>`      | (none)      | Bearer token for the tracker; required for non-loopback endpoints. Falls back to `$MARMOT_AUDIT_LOG_TRACKER_TOKEN`.                                                                               |
| `--debug`                  | off         | Include full stack traces (and `cause` chains) in status errors.                                                                                                                                  |
| `--logs <path>`            | off         | Enable `debug` logging and append status/debug lines to this file.                                                                                                                                |
| `--help`, `-h`             | off         | Print the options and exit without starting the OpenTUI UI.                                                                                                                                       |

Relays are no longer chosen with a flag. The app bootstraps discovery from a
default set (`wss://relay.damus.io`, `wss://nos.lol`) and then operates on the
account's own **published** mailboxes — its NIP-65 relay list (kind 10002) and
invite inbox (kind 10050). Edit them in-app with `/mailboxes`.

### Relay authentication (NIP-42)

The app answers a relay's AUTH challenge with a `kind:22242` event signed by
your account key, but only after that relay refuses a request or publish with
`auth-required` (e.g. `wss://relay.ditto.pub` for gift-wrapped welcomes) —
never on a bare challenge. The trade-off: authenticating reveals your pubkey
to that relay, while relays that never demand auth never receive a signed
AUTH. Invite KeyPackage lookups don't wait on auth, since KeyPackages are
public. Applesauce v7 handles authentication per operation, so a refused
request does not block unrelated requests on the same connection. Authentication
failures and timeouts follow the refused operation's error path.

> Many public relays reject MLS event kinds (443/30443/444/445/1059). For
> reliable testing, run a permissive local relay (e.g. `strfry`,
> `nostr-rs-relay`) and point your account's relay lists at
> `ws://localhost:<port>` with `/mailboxes`.

### Where data lives

Each `--profile` is a directory under `marmots-tui/profiles/` in the user data
directory: `~/.local/share` on Linux, `~/Library/Application Support` on macOS
and `%LOCALAPPDATA%` on Windows. `$XDG_DATA_HOME` replaces the user data
directory on any platform, and `$MARMOTS_TUI_HOME` sets the `marmots-tui` directory itself.
A profile left in `~/.marmot-opentui/` by an earlier version moves there the
first time you open it.

An account is generated on first run and persisted under the `--profile` name (or the `-d` directory).
Local state (groups, KeyPackages, invites, and message history) lives in a single
`state.db` SQLite database in that directory, alongside the raw `identity.key`;
`--ephemeral` keeps the app's group/invite/message state in memory.
With `--audit`, obfuscated-sensitive forensic rows are appended to
`audit-<engine_id>.jsonl` in the same directory by default, with a stable
`audit-device-id` file used to derive the audit engine id. Use `--audit-path` to
write the JSONL somewhere else.

To ship those logs to the IPF/Marmot [Goggles](https://goggles.ipf.dev/)
tracker, add `--audit-upload` (a bare flag targets `https://goggles.ipf.dev/`;
pass a URL to override) plus `--audit-token <token>` for any non-loopback
endpoint. The app then uploads the JSONL on quit and on demand with
`/audit` — a `POST` of the raw NDJSON body (`Content-Type: application/x-ndjson`)
with the account identity carried in the rows, not the headers. Both flags also
read `$MARMOT_AUDIT_LOG_TRACKER_ENDPOINT` / `$MARMOT_AUDIT_LOG_TRACKER_TOKEN`.
For local testing point it at a loopback `http://127.0.0.1:<port>/…` endpoint,
where the bearer token is optional.
To use another identity, start the app with a different `--profile`.

## Compile a standalone binary

```bash
pnpm --dir tui compile        # or: cd here && bun run compile
./dist/marmots-tui --profile alice
```

`compile` runs `bun build --compile` (see `scripts/compile.ts`) and produces a
single, self-contained executable in `dist/` — no Bun or `node_modules` needed
to run it. OpenTUI's native renderer (`libopentui.so`) is embedded into the
binary, so the artifact is **platform-specific**: it targets the OS/arch you
build on. The same runtime flags apply (`--profile`, `--sec`, …).

## Debug with VS Code

This repo includes VS Code debug configurations for the OpenTUI example.

To attach to a running TUI process, start Bun with the inspector enabled:

```bash
cd tui
bun --inspect=9229 run src/index.tsx --profile alice --logs ./alice.log
```

Then run **Attach: OpenTUI Bun (9229)** from VS Code's Run and Debug panel.
Use **Launch: OpenTUI Bun Inspector** if you want VS Code to start the process
for you in an integrated terminal.

## Using it

The app looks like a regular chat client: your chats on the left, the open
conversation on the right, and a one-line status bar at the bottom that shows
the keys that matter right now (or the latest notice, such as "joined
\"Weekend plans\"").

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

**Moving around**

- **Tab** switches between the chat list and the message box. After an
  `@name`, it finds someone to mention instead (see **Finding people**
  below).
- In the chat list, **↑/↓** choose a chat (the conversation previews it),
  **Enter** opens it, **n** starts a new chat, **q** quits.
- Invites appear under **Invites** in the same list. **Enter** shows who sent
  it and what the chat is, with **Join** and **Decline**.
- **Page Up/Down** scroll the conversation; paging past the top loads older
  messages.
- **Ctrl+K** opens the menu, **Ctrl+N** starts a new chat, **Ctrl+C** quits.

**Messages**

- Type and press **Enter** to send. Unread counts appear next to other chats.
- Press **↑** in an empty message box to select a message, then **Enter** to
  reply (sent with a NIP-C7 `q` tag), **1**–**6** to react (👍 ❤️ 😂 🎉 😮 😢,
  NIP-25 kind 7), **s** to save its files to disk, or **c** to copy the
  message as it was written. **Esc** goes back.

**Commands** — type them in the message box (suggestions appear as you type,
**Tab** completes), or pick them from the **Ctrl+K** menu:

| Command           | Does                                                          |
| ----------------- | ------------------------------------------------------------- |
| `/new [name]`     | Start a new chat: pick its relays and optional media servers  |
| `/invite [who]`   | Find someone by name, or invite by npub or `name@domain`      |
| `/mention [name]` | Put a mention in your message, by name, npub or key           |
| `/attach [path]`  | Send an encrypted file                                        |
| `/members`        | See members; admins can promote or remove people              |
| `/settings`       | Rename the chat, or change its description or relays (admins) |
| `/leave`          | Leave the chat (asks first)                                   |
| `/disband`        | Permanently close the chat for everyone (admins; asks first)  |
| `/profile`        | Edit your name, bio and picture                               |
| `/share`          | Show your npub and a QR code so others can invite you         |
| `/mailboxes`      | Choose the relays you publish to and receive on               |
| `/ranking`        | Choose the Open Ranking service that finds people             |
| `/help`           | Every shortcut and command                                    |
| `/details`        | Advanced: the chat's MLS state                                |
| `/keys`           | Advanced: inspect or rotate your KeyPackage                   |
| `/audit`          | Upload the audit log (only with `--audit-upload`)             |

Start a message with `//` to send text that begins with a slash.

**Mailboxes.** `/mailboxes` (or `/relays`) edits the relays this account
advertises:

- **Mailboxes** — your **NIP-65** list (kind 10002): the relays you publish to
  and receive events on. Peers fetch your KeyPackages from here when they
  invite you.
- **Invite inbox** — your **kind 10050** list, where gift-wrapped welcomes
  arrive.

Each relay is its own row: highlight one and press Delete (or click ✕) to
remove it, and type an address into the box below the list and press Enter to
add it. `relay.example.com` is enough; `wss://` is added for you. Ctrl+S saves.

The app loads whatever you've already published in the background. If no
lists are found it asks you to set them up (publishing a KeyPackage needs
both), and `/new` falls back to asking which relays the chat should use.

Each chat also has its own relays, where its messages are sent. A new chat
starts on your mailbox relays; an admin can change them under `/settings`.
Members follow the change automatically once they receive it.

**Finding people.** `/invite max` searches for people by name, and so do
`/mention` and **Tab** after an `@name`. Members of the chat are searched on
this device first, by name, NIP-05, npub or hex key. The other results come
from an [Open Ranking](https://github.com/Open-Ranking/protocol) service.
`/ranking` (or **Find people** in the Ctrl+K menu) takes its address, then
lets you choose how it ranks. Both are saved in `open-ranking.json` in the
profile's directory and apply at once; an empty address turns ranked search
off.

- **Members.** A member is found by display name, name, NIP-05, npub or hex
  key. A name with one wrong character still matches once it has four
  letters, and a member without a profile is found by key. Rows name people
  by NIP-05, else by name, else by npub, and each person's full npub sits in
  the footer of the picker. Members' profiles are asked for again when the
  picker opens, if they are over an hour old.
- **Invites.** `/invite max` lists the people the service ranks best, each
  named by NIP-05, else by name, else by npub, with the highlighted person's
  full npub underneath. ↑/↓ choose, **Enter** goes on to the usual invite
  confirmation, and **Esc** leaves nothing changed. An npub, hex key or
  `name@domain` given as `/invite`'s argument skips the search. Members of
  the chat who match are listed last as **in this chat** and can't be chosen.
- **Mentions.** Typing `@name` and pressing **Tab** (or `/mention`) opens the
  same picker. Choosing someone replaces the `@name` with `nostr:npub…`.
  Members who match come first, with the cursor on the first of them. The
  sent message carries a `p` tag for each person mentioned, which is how
  other clients and chat agents tell who is addressed. A mention only changes
  your message: it never invites or grants access.
- **Mentions in the timeline.** A mention is shown as `@name`: the person's
  display name, else their name, else a short npub. (The picker's rows start
  with a NIP-05; a mention inside a message doesn't.) It is highlighted when
  it names you. The message keeps its link: **c** copies a mention as the key
  it stands for. A mentioned person's profile is looked up the first time a
  message that names them is shown.
- **Names.** People are named from their profile, as one clean line of at
  most 32 characters. Someone whose profile is missing or filled in wrongly
  is named by a short npub.
- **Without a service**, or when it can't be reached, the picker still offers
  the chat's members by name, NIP-05 or key, and typed keys still work.
- **Privacy.** Names you search for are sent to the service, unsigned. A
  personalized ranking method also sends your public key.

**A two-person session.** In one terminal, `/share` shows your npub. In the
other, `/new Test` creates a chat and `/invite npub1…` invites the first
account — every device that can join is selected, so **Enter** sends the
invite. Back in the first terminal the invite appears in the sidebar; open it
and press **Enter** to join.

## Known-divergent — avoid in interop tests

These are inherited from the shared lifecycle (they do **not** break happy-path
turn-taking chat):

- **Concurrent commits** (two members committing at once) — convergence /
  quiescence settlement is not implemented yet (gap **B5**).
- **`/leave`** — sends a plain MLS `Remove`; spec peers expect MLS `SelfRemove`
  with a deterministic auto-committer (gap **B6**). The status bar warns you
  when `--debug` is enabled.
- **Heavy message reordering / dropped relays** — out-of-order inputs are not
  yet retried via the `deferred` disposition (gap **B7**).
