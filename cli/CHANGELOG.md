# @internet-privacy/marmots-cli

## Unreleased

- Reply or react to a retained chat with `message reply` or `message react`. Read its reactions with `message reactions`; `message list` and `watch` now include reply context.

## 0.10.0

First release of the `marmots` CLI.

### Added

- Agents can use the new `marmots` CLI to manage profiles and key packages, create groups, exchange invites, and send and receive messages through a private Node or Bun daemon. A named `watch` cursor resumes across disconnects and restarts. Install `@internet-privacy/marmots-cli` for both `marmots` and `marmotsd`.
- Profiles live in the platform's user data directory (`~/.local/share/marmots` on Linux, `~/Library/Application Support/marmots` on macOS, `%LOCALAPPDATA%\marmots` on Windows), or in `MARMOTS_HOME`; `-d DIRECTORY` uses any directory instead.
- Run `marmotsd --profile NAME` in the foreground for debugging or under a service manager. `marmots` also starts this daemon automatically with the same Node or Bun runtime.
- Standalone `marmots` and `marmotsd` executables for Linux and macOS, with SHA256 checksums, are attached to each marmot-ts and CLI GitHub release, so you can run the CLI or daemon without installing Node, Bun or the package. `marmots` built as a single executable starts its daemon by running itself. Windows executables are attached too, but the daemon cannot run on Windows because it listens on a Unix socket.
- Manage membership, admin roles (`group promote`), group names, descriptions, avatar URLs and message retention from the CLI. Members can leave or rotate their MLS leaf, admins can enable, request and monitor group disbanding, and `group history` lists a group's retained epochs.
- `marmots invite send` accepts an npub or nprofile as well as a hex key. An nprofile's relays are searched for key packages, so you can invite people who publish no relay list, and they receive the Welcome when there is no inbox list.
- Change a group’s relay list with `marmots group set-relays GROUP URL...`. Live groups follow group routing changes and continue receiving messages on the new relays.
- Inspect the MLS group ID before joining with `marmots invite preview` when the Welcome can be decrypted.
- Group commands accept variable-length MLS group IDs, including the shorter IDs used by White Noise.
- Messages carry a sub-second `ms` tag, so message lists sort by millisecond and watch records expose `createdAtMs`.
- Send, list and download encrypted attachments with `marmots media send|list|download`. The daemon keeps downloaded and sent files in the profile's `media/` folder until their message expires or is deleted, or you leave the group: `media download` reports whether a file came from the `cache` or the `network`, `media list` shows `cached` and `size`, and `marmots media cache usage|rm|clear|evict|sweep` inspects and trims the cache.
- Encrypt the media cache at rest by starting the daemon with `--media-key-file PATH` (or `MARMOTS_MEDIA_KEY_FILE`), or with `MARMOTS_MEDIA_PASSPHRASE` set. Once encrypted, the daemon refuses to start without the same key, so it never writes plaintext into an encrypted cache; `daemon status` reports `mediaCache.encrypted`.
- `media list` prints `key-unavailable` for an attachment whose key the group does not hold, and downloading it fails with the `MEDIA_UNAVAILABLE` error code.
