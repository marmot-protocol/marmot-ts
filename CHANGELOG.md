# @internet-privacy/marmot-ts

## Unreleased

## 0.10.0

### Breaking changes

- **Live groups replace connection handles.** Switch a group live with `client.groups.connect(groupId)` and off with `disconnect(groupId)`, and read the state with `isLive()`, `live` and the `liveChanged` event; every live group now follows relay and routing changes made by commits. Both calls are idempotent, and `connectAll()` keeps connecting new groups until `disconnectAll()`.
  - Migration: replace the returned handles and the removed `signal` option with `disconnect()` and `disconnectAll()`, and connect the groups you need at startup. See [Migrate from connection handles](docs/client/groups.md#migrate-from-connection-handles).
- **A typed database per group.** `MarmotClient` takes a single `database: MarmotDatabase` (an account database plus one per group) instead of the separate stores and `historyFactory`, so storage queries run in your database and fork history, replay protection and removal state are always persisted.
  - Migration: use `memoryDatabase()`, `indexedDBDatabase()` or `sqliteDatabase(connection)`, or implement `MarmotDatabase` (see [Storage](docs/client/storage.md)). Run `migrateV09Database()` once to keep existing data (see [Migrating from v0.9](docs/client/migrating-from-v0.9.md)).
- **Key-value stores and the `extra` entry point are removed.** `GenericKeyValueStore`, `InMemoryKeyValueStore`, `EncryptedKeyValueStore` and `client.ingestPersistence` are gone; encryption at rest is now the storage layer's job.
  - Migration: replace the key-value stores with a database adapter from `@internet-privacy/marmot-ts/databases/*` (or `memoryDatabase()`) and the key-value history factory with `group.store`; audit writers stay at `/extra/audit/node` and `/extra/audit/browser`.
- **Managers and groups take databases.** `KeyPackageManager` and `InviteManager` take the account `database` instead of `store`, `MarmotGroup` and `GroupSession` take their group `database`, and the `THistory`/`TMedia` type parameters are gone.
  - Migration: pass the database, and replace `StoredInviteEntry` with `ReceivedInviteRecord`.
- **Use `group.store` for messages.** Message history now lives in the group database and is exposed as an applesauce `AsyncRumorStore`; `BaseGroupHistory`, `GroupRumorHistory`, `GroupHistoryFactory`, `GroupSessionHistory` and `makeKeyValueRumorHistoryFactory` are removed.
  - Migration: drop `historyFactory`, and replace `group.history.queryRumors()` with `group.store.getTimeline()` and `subscribe()` with `timeline()`. See [History](docs/client/history.md#migration-from-group-history).
- **The media cache is replaced by `client.media`.** `mediaFactory`, `group.media`, `GroupMediaStore`, `BaseGroupMedia` and `StoredMedia` are removed, and `group.decryptMedia()` no longer caches.
  - Migration: download with `client.media.download()` and read files back with `client.media.get()`; pass a persistent `mediaCache` to keep them across restarts. See [Encrypted media](docs/client/media.md#cache-downloaded-media).
- **Group images use the media cache.** `GroupImageService` stores the current group image in the client's `mediaCache` instead of its own memory cache, and deletes replaced images at once.
  - Migration: drop `maxCacheEntries`, `maxCacheBytes` and `retireRetained()`; size the cache with the `mediaCache` option.
- **Larger media limits with per-transfer timeouts.** Media blobs may now be up to 512 MiB (was 32 MiB), `timeoutMs` bounds each upload or download instead of the whole batch, default timeouts scale with file size, and empty files are rejected.
  - Migration: pass `maxBytes` and `timeoutMs` to keep the old limits, and `signal` for an overall deadline. See [Encrypted media](docs/client/media.md).
- **`NostrPool` types are removed.**
  - Migration: use `NostrNetworkInterface`, or `Pick<NostrNetworkInterface, "publish">` for publish-only code, and emit individual events from adapter subscriptions.
- **Reusable KeyPackages use `isLastResort`.**
  - Migration: create them with `isLastResort: true` and check them with `isReusableKeyPackage` instead of `ensureLastResortExtension` and `isLastResortExtension`, and pass relays to the publisher, since `createKeyPackageEvent` no longer takes `relays`.
- **Renamed helpers.**
  - Migration: replace `getGroupMembers`, `deserializeApplicationRumor` and `createThreeMonthLifetime` with `getGroupMemberPubkeys`, `deserializeApplicationData` and `createDefaultKeyPackageLifetime`.
- **Explicit base64 content encoding.** `encodeContent`, `decodeContent`, `EncodingFormat`, `detectEncoding` and `getEncodingTag` are removed.
  - Migration: use `encodeBase64Content(bytes)` and `decodeBase64Content(content)`, and select a hex codec explicitly for historical hex records.
- **MLS updated to ts-mls 2.0.0.** `marmotAuthService` implements the batch authentication API, optional cryptographic backends need newer versions, and KeyPackage lifetimes longer than 120 days are rejected; groups saved by earlier versions still load.
  - Migration: call `validateCredentialBatch()` and check its `kind` instead of `validateCredential()`, and upgrade installed optional backends. See [Upgrading to ts-mls 2](docs/advanced/low-level.md#upgrading-to-ts-mls-2).
- **Engine storage uses typed records.** `MarmotGroupEngine` takes a `DisbandRecordStore` as `storage` instead of `lifecycleStore`, `GroupHistoryTree` loads from and binds to a `HistoryTreeStore`, `GroupHistoryTree.purge()` became `stagePurge()`, and the disband request and convergence encoders are removed.
  - Migration: pass the group database's records, as `GroupSession` does.

### Added

- **More post-quantum ciphersuites.** Groups can run in the new X-Wing ciphersuites with Ed25519, ML-DSA-44 or ML-DSA-65 signatures, and account identity proofs work in every post-quantum suite (ML-DSA-44, ML-DSA-65 and ML-DSA-87 leaf keys).
- **Encrypted media with `client.media`.** Send, list and download attachments on any message kind, with uploads going to every Blossom server in the group's policy so a file stays reachable when one server is down. See [Encrypted media](docs/client/media.md).
- **Attachments stay downloadable as long as their message is kept**, instead of only for a few commits, including in groups you were removed from or that were disbanded.
- **Cached media.** Downloaded and sent files are kept in the client's `mediaCache` (memory by default, or `indexedDBMediaCache()` and the new `fileSystemMediaCache()`), verified on read and deleted with their message; wrap any cache in `encryptedMediaCache()` to encrypt it at rest.
- Save attachments safely with `safeMediaFilename(attachment)`, which turns a sender's file name into one that is safe to write on any platform.
- Enable media when creating a group with `mediaEndpoints`, and change an existing group's Blossom servers with `Proposals.proposeSetMediaEndpoints(urls)`.
- Blossom downloads that stall for 30 seconds move on to the next server (`stallTimeoutMs`).
- `createChatRumor` tags NIP-27 mentions: each `npub` or `nprofile` link in the text gets a `p` tag, so other clients see the mention. Text containing a profile link now yields a different rumor `id`. See [Mention someone](docs/client/messages.md#mention-someone).
- `memoryDatabase()`, `indexedDBDatabase()` and `sqliteDatabase()` storage adapters; the IndexedDB and SQLite ones each have their own entry point, so apps bundle only the one they use.
- `group.database.messages.query()` answers any Nostr filter, including tag, `&` tag and `search` clauses, inside the database.
- SQLite clients can read group messages in local commit order and save their read position through `sqliteDatabase().messageFeed`.
- `migrateV09Database()` copies a v0.9 account, with its groups, messages, key packages and invites, into any v0.10 database without re-joining. See [Migrating from v0.9](docs/client/migrating-from-v0.9.md).
- Disappearing messages are removed from local history when their timer expires, even while a chat is idle or the app was closed.
- Network adapters can implement `backfill()` to fetch group history with negentropy or their own pagination, and catch-up no longer has to load stored events.
- Removed members can accept a fresh invitation after missing several epochs and keep their earlier history, without seeing messages sent while they were out.
- `group.commitHistory()` explains each epoch change: who committed it and which members or settings changed.
- `MarmotClient.dispose()` releases loaded groups and connections without deleting state or closing your storage and transport.
- `MarmotClient.previewWelcome()` shows the MLS group ID before you join.
- Key-package and invite watchers accept `{ signal }` to stop watching.
- `filterDeletedKeyPackages()` drops key packages the account has deleted when discovering invite targets.

### Fixed

- Media and group-image uploads work with Blossom servers that accept either padded base64 or base64url authorization, and remember which one each server uses.
- Failed media downloads and uploads now throw `MediaHttpError` with the server host, HTTP status and the server's sanitized reason instead of a bare "Media HTTP request failed".
- Leaving, removal and disbanding leave a consistent record: a disbanded group keeps its history, `groups.get()` reports a left group as `left`, and admins and non-admins get clear errors from `leave()`, `disband()` and `enableDisbanding()`.
- A group disbanded by someone else loads after a restart, and `groups.loadAll()` no longer fails because of one broken group: it reports each failure through the new `loadFailed` event.
- Joining a group publishes a fresh key package into the consumed one's slot, so inviters stop selecting it; use `keyPackages.replaceConsumed(ref)` for packages consumed some other way.
- Sending a proposal no longer rolls back messages sent or received while it was being published: confirming it now only adds the proposal to the current group state, and drops it if the epoch has already moved on.
- KeyPackages advertise every MLS ciphersuite the client's crypto provider supports, including the post-quantum suites, instead of only `0x0001`. See [Supported ciphersuites](docs/client/key-packages.md#supported-ciphersuites).
- `ensurePublished()` replaces expired key packages, retries failed publications, follows relay changes and only returns this device's package, and key-package publishing no longer deletes private keys when no relay accepts the event (`KeyPackagePublishError`).
- Received invites survive signer and storage failures and concurrent delivery, without repeated prompts or lost seen markers.
- Key-package and invite watchers stop at once when closed, no longer miss changes, and update an invite's `joinable` flag when key packages change.
- Live groups recover when a relay ends their subscription (reported through the new `subscriptionEnded` event), and events already queued are still ingested after a disconnect.
- Live groups retry events whose ingest failed, for example on a transient storage error, instead of skipping them until the group reconnects.
- Loading groups while one is being created or joined returns that group's instance instead of a second copy that wrote to the same storage.
- Concurrent invites, self-updates, sends and receives in one group no longer conflict or break decryption.
- A crash can no longer leave a message saved without the group state that produced it, or apply an event twice.
- Destroying a group also deletes its removal record.
- `IndexedDbAuditWriter` no longer overwrites earlier sessions' log lines.
- A commit that adds two KeyPackages from the same device (such as a consumed package and its replacement) is refused with a clear error instead of failing inside MLS or adding a member that never joins; pick each device's current package with the new `selectCurrentKeyPackages(events)`.

### Documentation

- Reorganized the documentation into short, task-oriented guides (setup, key packages, groups, invites, messages, history, media, UI frameworks) with one page per topic. Low-level `core` usage now has a single overview page; exhaustive type details live in the API reference.

## 0.9.0

### Added

- Build reactive group UIs with stable synchronous snapshots, a single `changed` event, cancellable per-group watchers, and an opt-in group-list watcher covering metadata, membership, lifecycle, convergence settlement, and Welcome delivery changes.

- Inspect rejected media attachments with typed reasons and stable attachment positions using `parseMediaAttachment` and `getMediaAttachmentOutcomes`.

### Fixed

- Blossom uploads validate destinations and ciphertext before signing, reject mismatched server descriptors, and use the spec fallback URL when a descriptor omits its URL.

## 0.8.0

### Added

- Encrypted media v2 with source-bound encryption, Blossom transfers, and delayed attachment decryption after restart.
- Reuse an installation's leaf signing key across KeyPackages with `getSignatureKeyPair` or `generateKeyPackage`'s `signatureKeyPair` option.

### Changed

- Upgrade Applesauce to v7. Applications should upgrade their Applesauce packages together.
- Group connections use paginated backfill and persisted relay cursors. Use a durable `ingestStateStore`; network adapters must reject failed or timed-out requests. See [Network](docs/client/network.md).
- `serializeApplicationRumor` omits extra fields and rejects invalid payloads.

### Fixed

- Retry commits with uncertain publication through `retryPendingPublication()`. A durable `rewindStore` preserves pending commits across restart.
- KeyPackage publication tags reflect signed capabilities; `ensurePublished()` refreshes packages missing media v2 support without losing pending-Welcome keys.
- Accept valid MDK Welcomes without optional group profile, lifecycle, or self-remove requirements.
- Update pre-0.7 groups without splitting White Noise peers. Existing splits still require recovery.
- Align member capabilities, proposal authorization, message validation, and fork selection with MDK to prevent group splits. Invalid local proposals throw `ProposalAuthorizationError`.
- Correctly accept an admin's removal and preserve staged proposal senders across state copies.
- Honor `MarmotClient`'s `cryptoProvider` and `capabilities` options when generating KeyPackages.

### Breaking changes

- Unversioned media APIs now use v2 (`0x800b`). Switch to `EncryptedMediaPolicyV2` and `prepareMediaMessage`; prepare again after `StaleMediaPreparationError`. Explicit `V1` helpers read historical data; legacy v1 groups require recreation. See [Media migration](docs/core/media.md).
- Active admins must leave the admin set before calling `groups.leave()`; another admin must remain.

## 0.7.0

### Added

- Follow the dedicated [Group images guide](docs/client/group-images.md) for explicit Blossom configuration, verified reads, cancellation, replacement and snapshot-safe display.
- Clear encrypted Blossom image metadata while preserving URL avatars. Clear leaves remote blobs and previously shared upload credentials intact; remote deletion and credential revocation require application/service policy.
- Replace and clear encrypted group images through the normal MLS confirmation workflow, and retrieve verified image bytes through `MarmotGroup.image` using explicit application endpoints.
- Encode, encrypt and authenticate encrypted Blossom group-image metadata through pure core helpers, with independent image credentials and ciphertext integrity checks.
- Read a canonical group image source that preserves URL-avatar precedence and identifies complete Blossom metadata snapshots without downloading image bytes.
- Import `marmotAuthService` from the root or `/core` entrypoint for MLS basic-credential identity and curve validation. Account-proof binding and group authorization remain separate Marmot checks.
- Use `MarmotGroupEngine` from the engine entrypoint to manage group state without a Nostr transport, with changes applied after successful publication.
- Use `GroupSession`, `MarmotGroup.session`, and `MarmotGroup.runtime` for direct control over group send, receive, persistence, and publication. `GroupsManager` adds session and runtime helpers, including Welcome delivery.
- Encrypt and decrypt group media with `GroupMediaService`, including a cache for decrypted media.
- Enable optional forensic audit logging to investigate group activity.
- Check group compatibility through `profileSupport` and identify older KeyPackages through `ListedKeyPackage.nonCurrent`.
- Receive account identity proof rejection details and group removal or disband notifications during recovery.

### Changed

- Packed installations validate all ten supported code entrypoints using isolated production consumers, including NodeNext and bundler type imports. The default MLS ciphersuite works without any of the five optional cryptographic backends or an upstream `ts-mls` installation; install an optional backend only when selecting its ciphersuite. Import the bundled fork through `/mls`. Strict consumer checks use `skipLibCheck: true` and do not promise dependency-wide declaration validation.

- Named public signature types improve typed consumers and API reference coverage; `pnpm typecheck:tests` now checks every source test and helper independently of runtime tests. For publisher options, import `GenerateKeyPackageOptions` from `@internet-privacy/marmot-ts/client`; root and `/core` imports retain the existing core generator type. These exports are type-only, with unchanged runtime exports. See [Key packages](docs/client/key-packages.md) for import guidance.

- Release publication dependencies after conclusive rollback, confirmation, or rejected preparation before effects reach a publisher, including cancelled Commits and leave proposals. Finite recovery retention can then contract; returned application work and retryable publication failures keep their source pinned until acknowledgement.

- Keep lifecycle enablement admitted through asynchronous MLS preparation and wrapping, preventing settled retention from interrupting an in-flight enablement send.

- Preserve staged resumption-PSK receivers on every selectable recovery source, so valid competing Commits remain replayable after retention and restart. Receivers are released once their source and unfinished dependencies expire.

- Expired application messages remain stale when their source snapshot is retained for recovery, including explicit `Infinity`, even after the separate application receiver window releases old keys. Authentication uses an independent retained copy and preserves live ratchets.

- Long-lived groups using the default finite window now release obsolete recovery snapshots, duplicate identities, completed delivery evidence and private plaintext cache copies after convergence settles, while preserving eligible forks and unfinished recovery, publication and retraction work. Pending work can temporarily exceed the horizon; explicit `Infinity` keeps historical recovery material without widening the application decryption window. Application rumor history and custom media remain application-controlled.

- Existing generic stores are read by the updated loader and upgraded through checkpoint/evidence metadata with restartable exact-key cleanup. Preserve the recovery and ingestion stores together, keep single-value writes atomic and coordinate separate writers; no key renaming or store clearing is required. After a version-2 tree checkpoint is saved, use the updated loader rather than downgrading to an older one. See [Storage](docs/client/storage.md) for adapter requirements.

- Cancelling an image replacement or closing its image service now stops queued and preparing MLS image changes before publication, while ordinary group operations remain usable. Image changes already being published retain their publication outcome.

- Keep verified image bytes intact when a cache entry is replaced or evicted while a read is awaiting contact policy; cancelled and closed reads release their private plaintext.

- Group destruction now waits for admitted lifecycle storage writes and refuses stale disband, lifecycle enablement, leave, and publication work, preventing deleted groups from recreating local data or publishing a terminal commit after closure.

- Group image replacements and clears share a bounded FIFO queue tied to the loaded group instance. Unloading or destroying a group closes its image service and prevents queued changes from reaching a replacement instance.

- Encrypted group-image reads share work only across compatible caller profiles, keep cancellation independent, and cache verified plaintext in bounded memory. Cached and shared results recheck current policy and canonical image metadata before delivery.

- Encrypted group-image HTTP operations reject redirects and malformed upload descriptors, enforce streaming byte and time limits, and use narrowly scoped image credentials with explicit contact policy checks.

- New KeyPackages advertise encrypted group-image support. Recovery validates image metadata and parent-admin authority, and authorized commits can atomically unrequire and remove optional image metadata.

- Direct session/facade commits that change encrypted group images now require `expectedParent: group.session.parentToken`, captured before upload or other asynchronous preparation. Stale replacements are refused after convergence waits; ordinary commits keep the existing contract.

- Application messages include an exact NIP-40 expiration hint computed with checked bigint arithmetic from the inner timestamp and source epoch's retention policy. Missing or disabled retention, invalid timestamps and overflowing sums omit the hint; commits and proposals remain untagged. Retries preserve the original signed event even after policy changes.
- Fork invalidations include strict rumor and transport IDs plus the losing state's producing commit when known. Delivered evidence survives restarts when both ingestion-state and rewind stores are persisted; older messages without ledger evidence remain unattributable.
- Bundle the forked MLS implementation with the library. Import MLS primitives from `@internet-privacy/marmot-ts/mls`; additional cryptographic backends are optional dependencies needed only for their ciphersuites.
- Sign account identity proofs with the client's own signer using the current `0x8009` member proof format.

### Fixed

- Reject `app_components` lists whose ids are not in ascending order, matching MDK, so marmot-ts and White Noise members agree on which GroupContexts, LeafNodes and KeyPackages are valid.
- Enforce the spec's 16-relay limit on Nostr routing state when encoding and decoding. Larger relay lists made Welcomes unjoinable and routing updates fail for White Noise members. The limit is exported as `NOSTR_ROUTING_MAX_RELAYS`.
- Group avatar URLs on localhost or private-network hosts are now valid group state, as the spec requires and MDK accepts. Previously marmot-ts members rejected a White Noise commit setting such an avatar and fell an epoch behind. Call the new `rejectUnsafeGroupAvatarContactUrl()` before fetching or rendering an avatar.
- Reject URLs ending in an empty fragment (a trailing `#`) in avatar URLs, encrypted-media endpoints and Nostr routing relays, as MDK does. A group created with such an avatar could not be joined by White Noise users.
- Messages and commits sent while a group is settling after a commit are now always published once the group settles, even when the settle timer fires slightly early or retained messages are processed at the same time. Previously such sends could stay pending indefinitely.
- New groups keep the app-data dictionary last in their GroupContext extensions, matching MDK, so renames, admin changes and relay updates no longer split White Noise members off the group. Existing dictionary-first groups are not migrated yet.
- Application messages are no longer lost when they are read up to five commits after being sent, or while catching up on a burst of more than ten messages. MLS key retention now matches the spec and MDK: 5 past epochs, 100 skipped generations and a 1000-step forward limit.
- A member's message read after the commit that removed them is now delivered instead of dropped as `invalid-app-payload`. This mostly affected a member's last message before leaving, which often arrives in the same batch as their removal.
- `GroupsManager` now drops kind-445 events carrying tags other than the single `h` tag and at most one NIP-40 `expiration` tag, reporting them as `tag-cardinality` rejections. MDK drops these before decryption, so a member could otherwise show marmot-ts users messages White Noise users never see.

- Removal recovery uses the authenticated committer tie-breaker for retained branches and removal evidence, matching normal fork selection. Older removal records remain conservative when their committer identity is unavailable.

- Restored groups can decrypt media from intermediate epochs on their recovered canonical branch immediately, using the existing bounded retained-key window.

- Disband cleanup waits for already-started history writes before purging plaintext, so overlapping sends cannot recreate deleted history after terminal selection.

- Recover removed membership only through an authenticated winning retained branch, keeping sends blocked until durable recovery completes. Canonical disband now fences sends immediately and repairs interrupted terminal persistence after restart without deleting unfinished effects or history retractions in shared stores. Configure durable lifecycle, removal-marker, ingestion and rewind stores for restart recovery; callback attempts can still be lost around a crash.

- Concurrent founding Welcome retries for the same recipient share one delivery while other recipients proceed independently. Successful outcomes remain successful without redelivery even when a concurrent founding fanout later fails; failed attempts permit a later explicit retry. Changed Welcomes, authors or recipient KeyPackages start independent delivery obligations, protected from older attempts.
- Founding Add preparation refuses with a clear retryable error after engine-mediated state or lifecycle mutation history, or a proposal edit still present after proposal resolution or real commit construction, before staging or adopting output. Refusal preserves intervening canonical and pending work. `ClientState` remains caller-mutable: direct nested proposal edits fully restored before both checkpoints are outside the guarantee; do not mutate returned state during an in-flight founding operation.

- Classify public and private MLS commits and proposals correctly, and sort mixed-carriage commits by their actual source epoch and canonical MLS-message digest without changing the input array. Ordering now explicitly rejects unsupported wire formats and negative or unsafe epochs.

- Reject malformed encrypted group-image metadata in Welcome invitations before saving a group or consuming its single-use KeyPackage, including optional image components. Valid present and cleared images remain supported.

- Closing a group-image service also cancels active uploads and queued image changes, wipes owned plaintext buffers, and prevents late callbacks from delivering an image after closure.
- Unloaded sessions refuse delayed storage writes and notifications; publication results refuse late Welcome completion after the owning group closes.

- Image changes recheck current admin membership, profile, canonical parent and lifecycle after uploads and during MLS preparation. Closed groups abort image uploads and refuse late publication or persistence completion.

- Refuse encrypted group-image proposals, clears and removals from non-admin members, prevent an admin commit from accepting a referenced image proposal authored by a non-admin, and reject malformed image metadata carried forward by a commit.

- Destroying or successfully leaving a group deletes its plaintext delivery ledger and pending retractions, and fences delayed saves so cleanup cannot recreate them.
- Keep canonical history rumors visible when another transport delivery of the same rumor loses convergence, including restored pending retractions.
- Preserve every losing-branch history retraction across interrupted multi-message rewinds and retry outstanding removals after restart.
- Preserve write-ahead terminal convergence evidence before saving rewind history, so interrupted history writes remain recoverable after restart.
- Losing-branch rumors are durably retracted from supported history and live timelines refresh from filtered snapshots, including limited-page refill.
- Group watches accept an `AbortSignal`, finish promptly when cancelled or returned while idle or loading, and retain updates racing with snapshots.
- Serialize connected group ingestion across backfill and live subscriptions, drain admitted work after disconnect, and forward live and timer-driven convergence results through `groups.on("ingestResult", ...)`. Connection options now accept an `AbortSignal` to cancel pending backfill.
- Accept proposal builders returning one or several proposals for ordinary commits and founding Adds, preserving their order and rejecting invalid results before publication.
- Authenticate the real Welcome author and require active admin membership in a fully validated group before saving it. Rejected and duplicate invitations preserve existing group state and KeyPackage material.
- Retire single-use KeyPackage private material after validated durable group adoption, retaining public metadata for rotation and purge. Receipts finish interrupted cleanup after restart or `keyPackages.finalizeConsumptions()`; reusable packages retain their keys for later joins and use the canonical empty-data component marker.
- Publish KeyPackage proposal tags that match the advertised proposals, including GREASE values, so MDK accepts them. Reject missing, malformed, or mismatched proposal tags when selecting invite candidates; matching older tags without GREASE remain supported.
- Validate member identity proofs during sends, ingestion, and fork recovery, preventing invalid membership changes from being accepted.
- Authorize commits against their parent state, including during fork recovery and when an admin is demoted earlier in an ingestion batch.
- Keep admin restrictions enforced when optional group metadata is malformed, and reject invalid group component updates before applying them.

### Breaking changes

- `createGroup` now throws `InvalidGroupContextExtensionError` for a caller-supplied `app_data_dictionary` extension or duplicate extension types, including a second `required_capabilities`. Put dictionary data in `components` and pass at most one extension of each type in `extensions`.

- Successful `isCommitMessage` and `isProposalMessage` guards now narrow to a public/private union. Consumers that read `privateMessage` directly after a guard must branch on `message.wireformat`: use `publicMessage.content` for `mls_public_message` and `privateMessage` for `mls_private_message`. `isApplicationMessage` remains private-only.

- Reusable KeyPackages require the canonical empty-data `0x0004` component in the KeyPackage dictionary; legacy-only `0x000a` markers are deliberately rejected. Generate and republish current packages. Publications omit relay tags; destinations are retained locally across restarts for rotation and purge. Older route-less records need explicit rotation routes or locally supplied tracking routes for cleanup.
- Publication identifiers (`clientId`, `identifier`, and rotation `d`) must be exactly 64 lowercase hex characters and invalid values reject before side effects. Generate 32 random bytes once, encode as lowercase hex and persist that slot instead of a device label. Publish under the new slot, then delete the old publication through known routes: a different `d` does not replace the old address. See the [key packages guide](docs/client/key-packages.md) for the create/purge and rotation paths.
- Custom `GroupSessionHistory`/`BaseGroupHistory` implementations must implement idempotent `removeMessage(rumorId)`; custom `GroupRumorHistoryBackend` implementations must implement durable `removeRumor(rumorId)`. Remove by the canonical inner ID and resolve only after persistence succeeds.
- Legacy account identity proofs (`0xf2f1`) and their helper exports are removed. New groups require `0x8009`; incompatible groups cannot be joined, and stored incompatible groups refuse traffic. Republish current KeyPackages and explicitly purge obsolete ones. See the [account identity proof migration guide](docs/client/best-practices.md#migrating-to-account-identity-proof-v2-0x8009).
- Separate proof-signer options are removed. `generateKeyPackage` requires a `signer`, and `makeLeafAppComponentsExtension` requires an encoded current proof.
- `ForkRecovery.resolveFork` now takes an `adminCallbackFor` function instead of a single `adminCallback`.
- Ingest results add `unsupported-profile` and `account-identity-proof` reasons. A `rejected` result can now describe a standalone proposal as well as a commit; update exhaustive result handlers accordingly.

## 0.5.1

### Patch Changes

- 9f41ce8: Fix key package event tracking by storing slot identifiers under `identifier`, deduplicating replaceable published events, and yielding fresh watcher arrays.

## 0.5.0

### Minor Changes

- c9dd6c1: Update `KeyPackageManager` to handle both legacy kind 443 and new kind 30443 events
- b9781eb: Remove `KeyPackageStore` class and update `KeyPackageManger` to accept key value store directly
- 1ec7962: Remove group state storage classes and update `MarmotGroup` to accept a `GenericKeyValueStore<SerializedClientState>` directly.
- da44f58: Add `InviteManager` to `MarmotClient` class as `MarmotClient.invites`
- 92d7c41: Move group management out into `GroupManager` class on `MarmotClient.groups`

### Patch Changes

- 689c7f1: refactor: bump ts-mls to 2.0.0-rc.10 version and adapt code
- bbe16b5: Fix leave proposal state handling to persist only after relay acknowledgement

## 0.4.0

### Minor Changes

- 5bb2e75: Add `subscribe` method to `GroupRumorHistory` class for live subscriptions
- 5bb2e75: Update `GroupRumorHistoryBackend` to accept multiple filters on `queryRumors`
- b7ab86f: Add `MarmotClient.leaveGroup()` method and `groupLeft` event for group departure via `MarmotGroup.leave()`
- b7ab86f: Add `MarmotGroup.leave()` method to publish a self-remove proposal and purge local group state
- 87e4522: Remove unused `MarmotGroup.publish` method

### Patch Changes

- c00262f: Fix hex string validation and add deduplication for concurrent media decryption
- 87e4522: Fix: save state after sending proposal

## 0.3.0

### Minor Changes

- 74f4d9e: Add MIP-01 group image and MIP-04 chat media encryption helpers
- b58eaac: Update kind 445 group message encryption to the new MIP-03 format and keep legacy decryption fallback with a deprecation warning
- 5454332: Add parseMediaImetaTag, getMediaAttachments, and getMediaAttachmentFromFileEvent helpers for parsing MIP-04 v2 attachments from imeta tags and kind 1063 events

### Patch Changes

- f668978: Fix MIP-04 key derivation to use MLS-Exporter("marmot", "encrypted-media", 32) per updated spec
- 5b70f08: Remove "nostr-tools" direct dependency

## 0.2.0

### Minor Changes

- e1f19d5: Add `MarmotClient.readInviteGroupInfo` method for easily reading welcome messages
- 488dc69: Add sendChatMessage() convenience method to MarmotGroup for sending kind 9 chat messages
- af15232: Add `getWelcomeKeyPackageRefs` method for reading key package refs from a welcome message
- af15232: Add `readWelcomeGroupInfo` and `readWelcomeMarmotGroupData` to read group metadata from a Welcome message without joining the group
- 8647071: Add `KeyPackageManager` class to manage key packages.
- d7a2e95: Update `MarmotGroup.ingest` to yield a processed Nostr event
- 10f2fa0: Rename `readGroupMessage` to `decryptGroupMessage`
- 2abce4b: Change `IngestResult` to a discriminated union; `ingest()` now yields skipped, rejected, and unreadable events in addition to processed ones
- 10f2fa0: Add `used` flag to stored key packages and `markUsed()` method on `KeyPackageManager` for tracking consumed key packages
- 10f2fa0: Rename `readGroupMessage` to `decryptGroupMessages`
- 10f2fa0: Remove `consumedKeyPackageRef` from `joinGroupFromWelcome()` return value; the consumed key package is now automatically marked as used instead of being rotated
- 18e80fd: Replace console logging with debug package; enable logging via DEBUG=marmot-ts:\*
- 10c7702: Add `isLastResort` option to `generateKeyPackage()` for controlling last_resort extension, clean up relay handling, and code
- 9a2b6f9: Removed `MarmotClient.rotateKeyPackage()`, use `MarmotClient.keyPackages.rotate()` instead
- 10f2fa0: Rename `LAST_RESORT_KEY_PACKAGE_EXTENSION_TYPE` to `LAST_RESORT_EXTENSION_TYPE`
- 9a2b6f9: Remove `MarmotClient.watchKeyPackages()` method, use `MarmotClient.keyPackages.watch()` instead

### Patch Changes

- 12d0605: Fix welcome event content missing outer MLSMessage object
- 9334865: Fix joinGroupFromWelcome() to not automatically send a self-update commit, which was causing the joining member to fork if there are pending commits

## 0.1.0

### Minor Changes

- fe652b3: Initial release

### Patch Changes

- 3cb464f: Add Bun and Deno runtime support to package.json engines field
