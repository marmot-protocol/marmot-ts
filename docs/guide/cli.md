# Agent CLI

`marmots` runs the package against live Marmot groups. One daemon per local profile owns a Nostr signer, the Marmot client, relay connections, and a SQLite database. Short-lived commands connect to the daemon over a Unix socket. The examples use a private test relay and fresh identities.

## Start two participants

Install the package and run its `marmots` binary, or run `pnpm build` and substitute `node dist/cli/main.js` in a checkout. The daemon uses the built-in SQLite driver under Node 22.13+ or Bun. To start a Bun daemon from the checkout, run `bun dist/cli/main.js --profile bob daemon start`. Either runtime can connect to that daemon.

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

Invite delivery is asynchronous. Once the invite appears, copy its full `inviteId` and inspect it before joining.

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

Bob receives a `message` record with the same `messageId` returned to Alice. Use `author`, `groupId`, and `content` to dispatch it. Omit `--once` for a continuous stream. Exit status 2 means the watch deadline elapsed. Errors and diagnostics go to stderr.

A fresh cursor starts at the current local position. `ready` means the watch is armed locally. Reusing the name in the same group replays subsequent retained incoming chat messages in the order they committed locally, including late arrivals. Acknowledgement follows the CLI's write to stdout. If a process dies at that boundary, a record can be replayed. Agents that persist downstream work should deduplicate by group and message ID. To inspect earlier messages, use `message list GROUP --limit 50`.

## Data and lifecycle

`--profile bob` uses `$MARMOTS_HOME/profiles/bob`. By default, `MARMOTS_HOME` is `$XDG_DATA_HOME/marmots` or `~/.local/share/marmots`. For a disposable participant, `-d DIRECTORY` uses exactly that directory. The profile holds `config.json`, a private `signer.json`, `marmot.sqlite` and the socket, lock, and log under `daemon/`. The database contains MLS keys and decrypted messages.

Use `marmots group members GROUP`, `admins GROUP`, or `relays GROUP` under the same `marmots group` prefix to inspect the current group. Admins can promote or demote a member with `group promote GROUP PUBKEY` and `group demote GROUP PUBKEY`. Use `group remove GROUP PUBKEY` to remove all of a member’s devices and their admin role. Use `group leave GROUP` to publish your own leave proposal and erase the local group after a relay acknowledges it.

Edit a group with `marmots group update GROUP --name NAME --description TEXT`. Use `--avatar-url URL` to set the group avatar and `--retention SECONDS` to set the message retention policy (zero retains indefinitely). Each flag can be used alone. Pass `--description ""` to clear the description. Use `group self-update GROUP` to rotate your MLS leaf. For groups supporting disbanding, use `group enable-disbanding GROUP`, then `group disband GROUP --confirm` to request permanent closure. Check progress with `group disband-status GROUP`.

A group admin can run `marmots group set-relays GROUP URL...` to replace the group’s relay list. An active `watch` follows the change.

`config set-relays` persists the relay URLs and restarts the profile daemon. `key-package ensure` advertises the account's relay lists and publishes its key package. Reads such as `invite list` and `message list` return locally available records while background sync continues.

For a foreground daemon, run `marmotsd --profile bob` (or `bun dist/cli/marmotsd.js --profile bob` from a checkout). A service manager can launch the same command and stop it with SIGTERM. Use `marmots --profile bob daemon start` for a detached daemon.

After rebuilding, run `daemon status --json` to inspect the executable, runtime, build fingerprint, and staleness. `daemon restart` starts the invoking build and runtime. Ctrl-C ends a watch. To finish a test run, stop each profile with `daemon stop`.

With the test relay running, exercise the built binary end to end from the repository:

```sh
pnpm build
MARMOTS_TEST_RELAY=ws://127.0.0.1:10547/ pnpm vitest run src/cli/__tests__/live-cli.test.ts
```

The test creates two disposable profiles, accepts an invitation, checks the first message ID, and resumes a cursor after the receiver has been offline.

## Check compatibility with White Noise

The same loopback relay can host a `wn` peer. We exercised both invitation directions against MDK commit `7f75a15dc` (`wn-cli 0.21.0-dev`). Build the peer from the repository root:

```sh
(cd refs/mdk && cargo build --locked -p wn-cli --bins --features test-policy-overrides)
export PATH="$PWD/refs/mdk/target/debug:$PATH"
export WN_HOME="$(mktemp -d)" WN_SECRET_STORE=file WN_ALLOW_LOOPBACK_RELAYS=1
export WN_RELAY=ws://127.0.0.1:10547/
export WN_DEV_DISCOVERY_INDEXERS="$WN_RELAY"
wn daemon start --discovery-relays "$WN_RELAY" --default-account-relays "$WN_RELAY"
wn --json create-identity
```

Use the returned `result.account_id` as the recipient of `marmots invite send`. Inspect the invitation with `wn groups invites` and join with `wn groups accept GROUP`. To exercise the other direction, run `wn groups create "WN test" "$marmots_pubkey"`, then preview and accept the invite from `marmots`.

In each group, arm a `marmots watch` before running `wn messages send GROUP TEXT` and compare the received message ID and author. Send a reply with `marmots message send` and check `wn messages list GROUP`. Pass the group ID exactly as the founding client returned it. Stop the White Noise daemon with `wn daemon stop` after both exchanges.
