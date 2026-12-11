# Agent CLI

`marmots` runs the package against live Marmot groups. One daemon per local profile owns a Nostr signer, the Marmot client, relay connections, and a SQLite database. Short-lived commands connect to the daemon over a Unix socket. The examples use a private test relay and fresh identities.

## Start two participants

Install `@internet-privacy/marmots-cli` and run its `marmots` binary, or run `pnpm build:cli` and substitute `node cli/dist/main.js` in a checkout. The daemon uses the built-in SQLite driver under Node 22.13+ or Bun. To start a Bun daemon from the checkout, run `bun cli/dist/main.js --profile bob daemon start`. Either runtime can connect to that daemon.

Each [GitHub release](https://github.com/marmot-protocol/marmot-ts/releases/latest) also ships standalone `marmots` and `marmotsd` executables that need no Node, Bun or install, named `<bin>-<os>-<arch>` (for example `marmots-linux-x64` or `marmots-darwin-arm64`):

```sh
curl -fsSL -o marmots https://github.com/marmot-protocol/marmot-ts/releases/latest/download/marmots-linux-x64 && chmod +x marmots && ./marmots --help
```

To try changes that have no release yet, every push to `master` builds the same executables, reporting a version such as `0.10.0-dev+abc1234`. Download them for a day afterwards from the [Release binaries](https://github.com/marmot-protocol/marmot-ts/actions/workflows/release-binaries.yml) run's artifacts while signed in to GitHub, or with `gh run download RUN_ID -R marmot-protocol/marmot-ts`.

If you use `nak`, start an in-memory test relay in its own terminal:

```sh
nak serve --hostname 127.0.0.1 --port 10547
```

These examples use `jq` to extract IDs. Give each agent its own profile.

```sh
relay=ws://127.0.0.1:10547/
for agent in alice bob; do
  marmots --profile "$agent" config set-relays "$relay"
  marmots --profile "$agent" signer generate
  marmots --profile "$agent" profile set --name "$agent"
  marmots --profile "$agent" key-package ensure
done

bob=$(marmots --profile bob signer status --json | jq -r .pubkey)
group=$(marmots --profile alice group create "Test group" --json | jq -r .groupId)
marmots --profile alice invite send "$group" "$bob"
marmots --profile bob invite list --json
```

`signer generate` is safe to repeat: it keeps an existing signer and reports it with `"created": false`. Until a profile has a signer, `signer status` fails with the `NO_SIGNER` code.

Every command prints JSON: indented by default, or compact on one line with `--json`. With `--json`, errors are also one line of JSON on stderr, such as `{"error":{"code":"USAGE","message":"..."}}`; `USAGE` marks a mistake in the command line itself, and daemon errors keep their codes (`DAEMON_UNAVAILABLE`, `REQUEST_FAILED`, `BAD_REQUEST`, `NO_SIGNER`, `NOT_ADMIN`, `TIMEOUT`). Exit status is 2 for a timeout and 1 for any other error. Use the hex MLS group ID returned by the CLI; its length depends on the group creator. Group output also carries `nostrGroupId`, the separate routing ID that relays see as the `h` tag of the group's kind-445 events; use it to find the group's traffic with Nostr tools. Public keys and invite IDs are 64 hex characters. Hex input is case-insensitive. Run `marmots group --help` (or any other command family) for that family's usage, and `marmots --version` for the installed version.

`invite send GROUP PUBKEY` takes the recipient as a hex public key, an npub or an nprofile. It looks for their key packages on the write relays of their NIP-65 relay list (kind 10002) and on any relays the nprofile names. That reaches people who publish key packages but no relay list. The Welcome goes to their inbox list (kind 10050), or to the nprofile's relays when they have none.

`invite send` prints the group like `group info`, at the epoch its Add commit created, with a `welcome` object: the invited `pubkey`, the `keyPackageEventId` used, the `relays` that acknowledged the Welcome gift wrap, and `failedRelays`, mapping each other relay to its error. An acknowledgement means a relay holds the Welcome, not that the recipient has fetched it.

Invite delivery is asynchronous. Once the invite appears, copy its full `inviteId` and inspect it before joining. `invite list` gives each invite's `createdAt`, the inviter's timestamp on the Welcome rather than the time your daemon received it. `invite preview` reports `welcomeEpoch`, the epoch the Welcome was issued at, and `invite accept` prints the group as the Welcome described it; the daemon then catches up in the background, so run `group info` for the current epoch and members.

```sh
marmots --profile bob invite preview "$invite"
marmots --profile bob invite accept "$invite"
marmots --profile bob group info "$group"
```

## Wake an agent on incoming chat

```sh
marmots --profile bob watch "$group" --cursor inbox --once --timeout 60s --json
```

Wait for the `ready` record. In Alice's terminal, send a message:

```sh
printf '%s' 'Can you see this?' | marmots --profile alice message send "$group" --stdin --json
```

Message text is one positional argument. Put text that starts with `-` after `--`, as in `marmots message send "$group" -- -text`. Empty or whitespace-only messages are rejected. `--stdin` sends standard input exactly as read, including a trailing newline, so pipe `printf '%s'` rather than `echo` when the newline is unwanted.

`message send` prints the `messageId`, the acknowledging `relays`, and `failedRelays`, mapping every other group relay to its error, or to `no response yet` when another relay acknowledged first. Bob receives a `message` record with the same `messageId` returned to Alice. Use `author`, `groupId`, and `content` to dispatch it. Omit `--once` for a continuous stream. Exit status 2 means the watch deadline elapsed. Errors and diagnostics go to stderr.

`ready` means the watch is armed locally. A watch starts at the current local position, so it skips messages already stored; `ready` reports that `position`. Pass `--after POSITION` to replay retained messages after a position first, or `--after 0` to replay all of them. A fresh `--cursor` also starts at the current position, and reusing the name in the same group resumes after its last delivered record, including late arrivals; `--after` and `--cursor` cannot be combined. Acknowledgement follows the CLI's write to stdout. If a process dies at that boundary, a record can be replayed. Agents that persist downstream work should deduplicate by group and message ID.

Watch skips messages this account sent, so an agent does not react to its own replies. Pass `--include-own` to receive them too, for example to confirm a send.

Records arrive in the order messages were stored locally, which is the order a cursor resumes in. A message that arrives late, or is committed after a later one, can come after messages with a newer `createdAtMs`. Sort by `createdAtMs`, or use `message list`, which is newest first by `createdAtMs`, when chronological order matters.

Watch also emits a `group` record, with the fields `group info` prints, after each new epoch or status change: members joining, leaving or being removed, admin promotions and demotions, and name, description, avatar, retention or relay changes. Compare it with the previous `group` record to see what changed. Group records describe the current group and are not replayed by `--after` or a cursor. `--once` exits after the first `message` record, not after a `group` record. Watching a disbanded group fails with `Group is disbanded`, like `message send`; when the group is disbanded during a watch, the watch emits a final `group` record with `"status": "disbanded"` and then fails the same way.

## Share files

The CLI has no default media server: choosing one is up to you. Pass one or more `--blossom URL` flags to `marmots group create` to enable encrypted media; without them the group has no media. `group info` lists the servers as `mediaEndpoints`. Admins can replace the servers later, or enable media on an older group, with `marmots media set-endpoints GROUP URL...`.

```sh
marmots --profile alice media send "$group" report.pdf photo.jpg --message 'Q3 numbers'
marmots --profile bob media list "$group"
marmots --profile bob media download "$group" MESSAGE 1 --output ~/Downloads
```

`media send` encrypts every file, uploads each one to all of the group's servers, and sends one message carrying them, with `--message` as its text. The MIME type comes from the file extension, or `application/octet-stream`; `--type MIME` sets it for every file. One message holds at most 512 MiB. The output lists each attachment's `index`, `size`, hashes and the `servers` that accepted it, plus the message ID and relays as for `message send`.

`media list` prints one record per attachment: `messageId`, `index`, `author`, `createdAt`, `filename`, `mediaType`, `plaintextSha256`, `cached`, `size` (bytes, when cached), `caption` and `status`. `status` is `ok`, `invalid` (with the reason in `invalid`), or `key-unavailable` when the group holds no key for it (only messages stored before keys were kept, once their state was pruned). Keys are kept for as long as the message is stored, so attachments stay downloadable for the message's lifetime. An attachment is addressed by message ID and index, so `media download GROUP MESSAGE [INDEX]` fetches index 0 unless told otherwise. It writes the attachment's own file name (directory parts and leading dots removed) into the current directory and never overwrites an existing file; `--output PATH` writes to `PATH`, or into it when it is a directory. Downloaded files are readable only by you. The output's `source` is `cache` when the daemon already held the file and `network` when it was fetched. Missing attachments fail with `NOT_FOUND`, malformed ones with `MEDIA_INVALID`, and ones that can no longer be decrypted with `MEDIA_UNAVAILABLE`.

`message list` and `watch` message records carry an `attachments` array with each attachment's `index`, `filename` and `mediaType`, so a message with only a file is not empty. File names in CLI output have control and bidirectional formatting characters removed. Media servers must be public HTTPS hosts; for local testing, start the daemon with `MARMOTS_ALLOW_LOOPBACK_MEDIA=1` in its environment to also allow `http://127.0.0.1` and `localhost` servers.

### The media cache

The daemon keeps every file it downloads or sends in the `media/` folder of the profile, one private folder per group, so downloading it again needs no network. A cached file is deleted when its message expires or is deleted, or when you leave the group; nothing is downloaded automatically. The daemon also reconciles the cache when it starts.

```sh
marmots --profile bob media cache usage            # entries and bytes, in total and by kind
marmots --profile bob media cache rm "$group" MESSAGE 1
marmots --profile bob media cache evict --older-than 30d --max-bytes 500M
marmots --profile bob media cache clear "$group"   # or every group without GROUP
marmots --profile bob media cache sweep
```

`usage [GROUP]` prints `entries`, `bytes` and `byKind` (`attachment`, `group-image`). `rm GROUP MESSAGE [INDEX]` drops one cached attachment and reports `removed`; it can be downloaded again. `evict` drops attachments not read for `--older-than` (`30m`, `12h`, `30d`), then the least recently read until the remaining attachments hold at most `--max-bytes` (`1048576`, `500K`, `64M`, `2G`; powers of 1024), and reports `removed` and `bytes`. Group images are never evicted and do not count toward `--max-bytes`, so `usage` can report more. `clear [GROUP]` drops everything cached for a group, or for all groups. `sweep [GROUP]` deletes files no stored message or current group image needs, plus leftovers of interrupted writes.

The cache holds decrypted files and is unencrypted by default, like `marmot.sqlite`. To encrypt it at rest, give the daemon a key when it starts:

```sh
# A random 32-byte key in a file only you can read (raw bytes or 64 hex characters)
head -c 32 /dev/urandom > ~/.config/marmots-media.key && chmod 600 ~/.config/marmots-media.key
marmots --profile bob daemon restart --media-key-file ~/.config/marmots-media.key

# Or a passphrase, stretched with scrypt and a random salt kept in media/.key-salt
MARMOTS_MEDIA_PASSPHRASE='…' marmots --profile bob daemon restart
```

`marmotsd --media-key-file PATH` takes the same flag, and `MARMOTS_MEDIA_KEY_FILE=PATH` in the environment of the command that starts the daemon works too, including for a daemon started on demand. `daemon status` reports `mediaCache.encrypted`, and `daemon restart` (including the one `config set-relays` triggers) reuses a running daemon's key file unless `--media-key-file`, `MARMOTS_MEDIA_KEY_FILE` or `MARMOTS_MEDIA_PASSPHRASE` names another key. A daemon started with a passphrase needs `MARMOTS_MEDIA_PASSPHRASE` again to restart; without it, the restart is refused before the running daemon is stopped. `daemon start` with `--media-key-file` fails while a daemon is running; use `daemon restart`. The daemon reads the passphrase once and removes it from its environment, but the operating system keeps the initial environment readable by your user for the daemon's lifetime (`/proc/PID/environ` on Linux), so prefer a key file where that matters. Neither the key nor the passphrase is ever logged or printed.

Turning encryption on deletes what was cached before. From then on the profile remembers that its cache is encrypted (`media/.encrypted`, holding a check value, not the key): a daemon started without the key, or with a different one, refuses to start and says why, instead of writing plaintext into the cache or mixing keys. To change or drop the key, stop the daemon and remove `media/`; the files can be downloaded again while their messages are kept. File and folder names in `media/` (group IDs and hashes) and file sizes are not encrypted.

## Data and lifecycle

`--profile bob` uses `$MARMOTS_HOME/profiles/bob`. By default, `MARMOTS_HOME` is `marmots` in the user data directory: `$XDG_DATA_HOME` when set, otherwise `~/.local/share` on Linux, `~/Library/Application Support` on macOS and `%LOCALAPPDATA%` on Windows. For a disposable participant, `-d DIRECTORY` uses exactly that directory. Let `marmots` create the directory, or make it private yourself with `chmod 700`; the daemon refuses to start in a directory other users can read. The profile holds `config.json`, a private `signer.json`, `marmot.sqlite`, the media cache under `media/`, and the socket, lock, and log under `daemon/`. A started daemon writes its diagnostics to `daemon/daemon.log`: startup and shutdown, failed requests, groups that fail to load, inbound events it rejects or cannot read, and removals and disbands. The database contains MLS keys and decrypted messages.

Use `marmots group members GROUP`, `admins GROUP`, or `relays GROUP` under the same `marmots group` prefix to inspect the current group. Admins can promote or demote a member with `group promote GROUP PUBKEY` and `group demote GROUP PUBKEY`. Use `group remove GROUP PUBKEY` to remove all of a member’s devices and their admin role. Use `group leave GROUP` to publish your own leave proposal and erase the local group after a relay acknowledges it; it prints the `groupId`, the acknowledging `relays`, and `failedRelays`, mapping every other group relay to its error. Admins cannot leave: demote yourself first, or, as the last admin, promote another admin or disband the group. `group list` shows each group's `status`: `active`, `removed`, `disbanded`, or `left`. A left group is only listed; other commands on it report that you left it. A member removed by an admin keeps the group and its message history with status `removed`. Its epoch stays at the epoch before the removal, because a removed member cannot enter the epoch that removes it.

Edit a group with `marmots group update GROUP --name NAME --description TEXT`. Use `--avatar-url URL` to set the group avatar and `--retention DURATION` to set the message retention policy, in seconds (`3600`) or with an `s`, `m`, `h` or `d` suffix (`30d`); zero retains indefinitely. Each flag can be used alone. Pass `--description ""` to clear the description. Use `group self-update GROUP` to rotate your MLS leaf; it prints the group like `group info`. Admins can close a group permanently with `group disband GROUP --confirm`. New groups support disbanding from creation, so `group enable-disbanding GROUP` reports `alreadyEnabled` for them; run it first only for older groups. Check progress with `group disband-status GROUP`: `request` shows the pending request and becomes `null` once the group is disbanded. A disbanded group keeps its message history, `group info` reports the epoch of the disband commit, and its group settings are `null`.

To see why the epoch moved, run `marmots group history GROUP`. It lists each retained epoch on the group's canonical history, oldest first, with the `committer` pubkey and its `changes`: `memberAdded`, `memberRemoved`, `memberLeft`, `keyUpdate` (an epoch with an unchanged roster is usually someone's key update) or `componentChanged` with the metadata component's name. Older epochs are pruned, so the history starts at the oldest epoch kept; that entry has no `commitDigest` where you created or joined the group, and no `changes` when the state before it was pruned.

A group admin can run `marmots group set-relays GROUP URL...` to replace the group’s relay list. An active `watch` follows the change and emits a `group` record with the new relays.

`config set-relays` persists the relay URLs and restarts the profile daemon when the relay set changes. `key-package ensure` advertises the account's relay lists and publishes its key package. Reads such as `invite list` and `message list` return locally available records while background sync continues.

`key-package ensure` prints the key package's `ref`, its slot `identifier`, and the configured `relays` it is published to; it publishes nothing new while an unused package is already there. Accepting an invite consumes your key package: `invite accept` reports it as `keyPackage.consumed` and the fresh package it published into the same slot as `keyPackage.replacement`. The replacement takes the consumed package's place on relays, so inviters stop selecting it. When `replacement` is `null`, publishing failed: run `key-package ensure`. `key-package list` shows each local package's `ref`, `identifier`, `used`, `nonCurrent` (an old package without a current account identity proof) and `eventId`, the relay event that `invite send` reports as `keyPackageEventId`. A used package stays listed beside its replacement under the same identifier, keeping its keys for Welcomes already on their way. `key-package rotate REF` replaces a package in its slot on the configured relays and deletes its keys; `key-package purge REF...` asks relays to delete the packages (NIP-09) and deletes them locally. Either one breaks invites already sent to that package.

For a foreground daemon, run `marmotsd --profile bob` (or `bun cli/dist/marmotsd.js --profile bob` from a checkout). A service manager can launch the same command and stop it with SIGTERM. Use `marmots --profile bob daemon start` for a detached daemon.

Every other command starts the profile daemon when it is not running (unless `--no-autostart`), but `daemon status` only reports `running: false` rather than starting one, so it can check a profile without side effects. After rebuilding, run `daemon status --json` to inspect the executable, runtime, build fingerprint, and staleness. `daemon start` and `daemon restart` report the same fields, including `stale`, and every other command warns on stderr (code `DAEMON_STALE` under `--json`) while the daemon runs an older build. `daemon restart` starts the invoking build and runtime. Ctrl-C ends a watch. To finish a test run, stop each profile with `daemon stop`.

With the test relay running, exercise the built binary end to end from the repository:

```sh
pnpm build:cli
MARMOTS_TEST_RELAY=ws://127.0.0.1:10547/ pnpm vitest run cli/src/__tests__/live-cli.test.ts
```

The test creates two disposable profiles, accepts an invitation, checks the first message ID, and resumes a cursor after the receiver has been offline.

## Check compatibility with White Noise

The same loopback relay can host a `wn` peer. With an MDK checkout at `../mdk` and its build prerequisites installed, run from the `marmot-ts` repository root:

```sh
(cd ../mdk && cargo build --locked -p wn-cli --bins --features test-policy-overrides)
export PATH="$PWD/../mdk/target/debug:$PATH"
export RUST_MIN_STACK=4194304 # MDK's required stack size for debug binaries
export WN_HOME="$(mktemp -d)" WN_SECRET_STORE=file WN_ALLOW_LOOPBACK_RELAYS=1
export WN_RELAY=ws://127.0.0.1:10547/
export WN_DEV_DISCOVERY_INDEXERS="$WN_RELAY"
wn daemon start --discovery-relays "$WN_RELAY" --default-account-relays "$WN_RELAY"
wn --json create-identity
```

Use the returned `result.account_id` as the recipient of `marmots invite send`. Inspect the invitation with `wn groups invites` and join with `wn groups accept GROUP`. To exercise the other direction, run `wn groups create "WN test" "$marmots_pubkey"`, then preview and accept the invite from `marmots`.

In each group, arm a `marmots watch` before running `wn messages send GROUP TEXT` and compare the received message ID and author. Send a reply with `marmots message send` and check `wn messages list GROUP`. Pass the group ID exactly as the founding client returned it. Stop the White Noise daemon with `wn daemon stop` after both exchanges.
