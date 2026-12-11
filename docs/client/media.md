# Encrypted media

Groups can share files (photos, voice notes, documents) as encrypted attachments. Files are encrypted with keys derived from the group's MLS state, uploaded to a Blossom server, and referenced from a kind 9 message by `imeta` tags. Only group members can decrypt them.

## Enable media when creating a group

Media is opt-in per group. List the Blossom servers members should upload to:

```typescript
const group = await client.groups.create("Photos", {
  relays: ["wss://relay.example.com"],
  mediaEndpoints: ["https://blossom.example.com"],
});
```

The library has no default server; choose the ones your app trusts. For a full policy object, pass `encryptedMedia: encryptedMediaBlossomDefault(urls)` instead.

Every member must support encrypted media; key packages created by this library advertise it (call `client.keyPackages.ensurePublished` at startup so your published package is current). An admin can replace the servers of an existing group, enabling media if it was off, by committing `Proposals.proposeSetMediaEndpoints(urls)`, or set or remove the whole policy with `Proposals.proposeSetEncryptedMediaPolicy(policyOrNull)`; see [combining proposals](/client/groups).

```typescript
await client.groups.commit(group.id, {
  extraProposals: [
    Proposals.proposeSetMediaEndpoints(["https://blossom.example.com"]),
  ],
});
```

## Send, list and download with `client.media`

`client.media` does the whole flow in one call, using a Blossom transport authorized by the client's signer (pass `mediaTransport` to `MarmotClient` to use another):

```typescript
const sent = await client.media.send(
  group.id,
  [{ data: bytes, filename: "photo.jpg", type: "image/jpeg" }],
  { caption: "Our trip" },
);

for (const item of await client.media.list(group.id)) {
  // item.messageId, item.attachmentIndex, item.kind, item.sender,
  // item.createdAt, item.filename, item.mediaType, item.plaintextSha256,
  // item.caption, item.outcome: "ok" | "invalid" | "key-unavailable",
  // item.cached, item.size (when cached)
}

const file = await client.media.download(group.id, sent.messageId, 0);
// file.source: "cache" | "network"
save(safeMediaFilename(file.attachment), file.data);
```

Attachments are addressed by message id and attachment index (the position among the message's `imeta` tags), on messages of any kind: chat messages, reactions, comments and others. `list` reads every kind unless you pass `kinds`. Each group keeps the media secret of the state a message was sent in for as long as the message is stored (it is deleted when the message expires, is removed, or the group is left), so an attachment stays downloadable for its message's lifetime, not only for the few commits the group keeps old MLS states. `download` throws `MediaUnavailableError` with `reason` `not-found`, `invalid` or `key-unavailable` (no key held: only messages stored before keys were kept, once their state was pruned), and passes transfer and decryption errors through. `send` throws `StaleMediaPreparationError` if the group changed during upload; call it again.

## Cache downloaded media

`client.media` keeps downloaded files in the client's media cache, so a second `download()` of the same attachment reads it locally and reports `source: "cache"` instead of `"network"`. `send()` caches your own files as well. Pass `cache: false` to either to skip the cache. Nothing is downloaded automatically: only `download()` contacts the network.

Cached files live exactly as long as their message. When a message expires, is deleted or is dropped from an abandoned fork, its files are deleted. When you leave or destroy a group, its files are deleted too. Groups you were removed from and disbanded groups keep their files with their history.

### Choose a cache

The default is `memoryMediaCache()`: 64 MiB in memory, least recently used first. Pass `mediaCache` to `MarmotClient` to change it:

```typescript
import { MarmotClient, memoryMediaCache } from "@internet-privacy/marmot-ts";
import { indexedDBMediaCache } from "@internet-privacy/marmot-ts/databases/indexeddb";
import { fileSystemMediaCache } from "@internet-privacy/marmot-ts/databases/filesystem";

// In memory, with your own limits
new MarmotClient({
  ...options,
  mediaCache: memoryMediaCache({ maxBytes: 256 * 1024 * 1024 }),
});

// Browsers: the IndexedDB database `<prefix>:media`, next to indexedDBDatabase({ prefix })
new MarmotClient({
  ...options,
  mediaCache: indexedDBMediaCache({ prefix: "alice" }),
});

// Node, Bun and Deno: one private folder per group under `directory`
new MarmotClient({
  ...options,
  mediaCache: fileSystemMediaCache({ directory: "/data/alice/media" }),
});
```

| Backend                                                            | Where                                                                                      | Eviction                       | Notes                                                                                                                                                                               |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ | ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `memoryMediaCache({ maxBytes, maxEntries, maxEntryBytes, evict })` | memory                                                                                     | automatic, least recently used | Default. Deleted bodies are overwritten with zeros.                                                                                                                                 |
| `indexedDBMediaCache({ prefix })`                                  | IndexedDB database `<prefix>:media`                                                        | call `evict()`                 | Use the same prefix as your `indexedDBDatabase`, one per account. A full quota means "not cached", not an error.                                                                    |
| `fileSystemMediaCache({ directory })`                              | `<directory>/<groupId>/<hash>` plus a `.json` metadata file, mode `0600` in `0700` folders | call `evict()`                 | `path(groupId, hash)` returns a file for native players. Writes go through temporary files, so a crash never leaves a half-written body. Deleting a group's folder by hand is safe. |

Each cache holds the **decrypted** files of private messages. Protect it like the database (an encrypted disk, or `encryptedMediaCache` below). Caches never see file names, media types, captions or senders: an entry is the group id, the attachment's ciphertext hash, its plaintext hash, its kind and its size.

Group images use the same cache; see [Group images](/client/group-images). To store media elsewhere (the Cache API, OPFS, a native store), implement `MediaCacheBackend`: whole-body `put`, `get`, `delete`, `list` (metadata only), `groups` and `clear`, plus optional `getStream`, `touch`, `estimate`, `sweep`, `pin` and `close`. A minimal OPFS backend:

```typescript
import type {
  MediaCacheBackend,
  MediaCacheEntry,
} from "@internet-privacy/marmot-ts";

async function opfsMediaCache(): Promise<MediaCacheBackend> {
  const root = await (
    await navigator.storage.getDirectory()
  ).getDirectoryHandle("media", { create: true });
  const dir = (groupId: string, create = false) =>
    root.getDirectoryHandle(groupId, { create }).catch(() => undefined);
  const missing = () => undefined;

  async function readMeta(
    group: FileSystemDirectoryHandle,
    hash: string,
  ): Promise<MediaCacheEntry | undefined> {
    const file = await group
      .getFileHandle(hash + ".json")
      .then((h) => h.getFile(), missing);
    return (
      file && {
        ...JSON.parse(await file.text()),
        lastAccessedAt: file.lastModified,
      }
    );
  }

  const backend: MediaCacheBackend = {
    async get(groupId, hash) {
      const file = await (
        await dir(groupId)
      )
        ?.getFileHandle(hash)
        .then((h) => h.getFile(), missing);
      return file && new Uint8Array(await file.arrayBuffer());
    },
    async put(entry, body) {
      const group = (await dir(entry.groupId, true))!;
      for (const [name, data] of [
        [entry.hash + ".json", JSON.stringify(entry)],
        [entry.hash, body],
      ] as const) {
        const writable = await (
          await group.getFileHandle(name, { create: true })
        ).createWritable();
        await writable.write(data as FileSystemWriteChunkType);
        await writable.close(); // atomic replace
      }
    },
    async delete(groupId, hash) {
      const group = await dir(groupId);
      for (const name of [hash, hash + ".json"])
        await group?.removeEntry(name).catch(missing);
    },
    async list(groupId) {
      const entries: MediaCacheEntry[] = [];
      for (const id of groupId ? [groupId] : await backend.groups()) {
        const group = await dir(id);
        for await (const name of group?.keys() ?? []) {
          const meta = /^[0-9a-f]{64}$/.test(name)
            ? await readMeta(group!, name)
            : undefined;
          if (meta) entries.push(meta);
        }
      }
      return entries;
    },
    async groups() {
      const ids: string[] = [];
      for await (const name of root.keys()) ids.push(name);
      return ids;
    },
    async clear(groupId) {
      for (const id of groupId ? [groupId] : await backend.groups())
        await root.removeEntry(id, { recursive: true }).catch(missing);
    },
  };
  return backend;
}
```

The library validates group ids and hashes as lowercase hex before calling a backend, so a backend can use them as names.

### Read cached media

These methods never contact the network and return `undefined` (or `false`) when the attachment is not cached or its message is no longer stored:

```typescript
const cached = await client.media.get(groupId, messageId, 0); // { data, size, attachment, ... }
const blob = await client.media.getBlob(groupId, messageId, 0); // typed with the attachment's media type
const stream = await client.media.getStream(groupId, messageId, 0);
const isCached = await client.media.has(groupId, messageId, 0);
```

`download()`, `get()`, `getBlob()` and `objectUrl()` check the file against the plaintext hash in its message; a file that fails is deleted and read as not cached. `getStream()` and `get(..., { verify: false })` trust the cache (an `encryptedMediaCache` still authenticates every piece).

### Object URLs

In browsers, `objectUrl()` returns a handle for a shared `blob:` URL. Release it when the view goes away:

```typescript
const handle = await client.media.objectUrl(groupId, messageId, 0);
if (handle) {
  img.src = handle.url;
  // later, on unmount
  handle.release();
}
```

Every call returns its own handle for one URL per file; the URL is revoked when the last handle is released, when the file is deleted (its message removed, `delete()`, `clear()`, `evict()`, a sweep) and on `client.dispose()`. A live URL keeps the memory cache from evicting the file. Where `URL.createObjectURL` is missing (`client.media.objectUrlsSupported` is false), `objectUrl()` throws; use `getBlob()` or `get()`.

### Manage the cache

```typescript
await client.media.delete(groupId, messageId, 0); // drop one file; it can be downloaded again
await client.media.clear(groupId); // one group, or every group without an argument
const usage = await client.media.usage(); // { entries, bytes, byKind: { attachment, "group-image" } }
await client.media.evict({
  maxBytes: 500 * 1024 * 1024,
  olderThan: 30 * 86_400_000,
});
await client.media.sweep();
```

`evict()` removes attachments not read within `olderThan` milliseconds, then the least recently read until the remaining evictable attachments hold at most `maxBytes`, plus whatever `select(entries)` picks. It never removes group images or files with a live object URL, and those do not count toward `maxBytes`. Persistent caches never evict on their own, so call `evict()` on your schedule.

`sweep()` deletes files that no stored message or current group image needs, the files of groups you left or deleted, and backend leftovers such as interrupted writes. The client runs it on start and when it first opens each group, so after a crash, files of removed messages are gone by the next start at the latest. Call it yourself after changing storage outside the client.

### Encrypt the cache at rest

Wrap any backend with `encryptedMediaCache` to store files encrypted under a 32-byte app key:

```typescript
import {
  encryptedMediaCache,
  mediaCacheKeyFromPassphrase,
} from "@internet-privacy/marmot-ts";

// A random key kept in the platform keystore (Keychain, Secret Service, Android Keystore)...
const key = crypto.getRandomValues(new Uint8Array(32));
// ...or one derived from a passphrase. Generate the salt once and store it next to the cache; it is not secret.
const salt = crypto.getRandomValues(new Uint8Array(16));
const derived = await mediaCacheKeyFromPassphrase(passphrase, salt); // scrypt, about half a second

const mediaCache = encryptedMediaCache(fileSystemMediaCache({ directory }), {
  key: derived,
});
const client = new MarmotClient({ ...options, mediaCache });
// On shutdown: wipe the key from memory
await mediaCache.close?.();
```

Files use MDK's media-store format (64 KiB ChaCha20-Poly1305 segments) with a per-file key derived from the app key, the group id and the file's hash. A wrong key, a foreign file or damaged data reads as not cached, and the client downloads the file again while its message is stored; the wrapper never deletes on a read error. In browsers, wrap a random key with a non-extractable WebCrypto key, or derive it from a passphrase.

Know what it does not do:

- **Metadata is not encrypted or authenticated.** Group ids, hashes, sizes and timestamps stay readable in the backend (folder and file names, IndexedDB keys).
- **Key rotation is minimal.** Pass the new key as `key` and old ones as `previousKeys`; old files stay readable until they are deleted with their message or you call `client.media.clear()`, and nothing is re-encrypted. Because metadata is unauthenticated, anyone holding any key in `previousKeys` can plant a file that reads back as valid, so drop a compromised key from `previousKeys` (and clear the cache) instead of keeping it for reads. Losing every key only loses the cache contents.
- **Streams fail late.** `getStream()` checks the header and first segment before it resolves, so a wrong key or a bad start reads as not cached. A later damaged, missing or reordered segment errors the stream after the earlier, authenticated segments were delivered. Don't treat streamed bytes as complete until the stream ends without an error.
- **Keys must last as long as the messages.** Cached files, like the media secrets the group database keeps to download them, live as long as their message; a key you discard makes them unreadable (they are then downloaded again).
- `path()` of the file system cache returns the encrypted file, so it is not exposed through the wrapper.

### Save a file

File names come from the sender. Before writing one to disk, clean it with `safeMediaFilename`, which keeps only the last path component, drops control and bidi characters and leading dots, and falls back to a hash-based name. Open the file exclusively so it never replaces another:

```typescript
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { safeMediaFilename } from "@internet-privacy/marmot-ts";

const file = await client.media.download(groupId, messageId, 0);
await writeFile(
  join(downloads, safeMediaFilename(file.attachment)),
  file.data,
  { flag: "wx", mode: 0o600 },
);
```

## Upload and send

For more control, create a Blossom transport once, then use `prepareMediaMessage` to encrypt and upload the files and build the message. Send the returned intent like any other message:

```typescript
import {
  createBlossomMediaTransport,
  prepareMediaMessage,
} from "@internet-privacy/marmot-ts";

const transport = createBlossomMediaTransport({ signer: client.signer });

const prepared = await prepareMediaMessage(
  group,
  [{ blob: file, metadata: { filename: "photo.jpg", type: "image/jpeg" } }],
  { transport, caption: "Our trip" },
);

await client.groups.send(group.id, prepared.intent);
```

You can attach several files to one message. Each file is uploaded to every Blossom server in the group's policy, and the attachment lists every server that accepted it; preparation fails only when none did. Blobs may be up to 512 MiB (`MAX_MEDIA_BLOB_BYTES`), and the files of one message together up to 16 bytes less. Each single upload gets `mediaTransferTimeoutMs(size)`: 15 minutes, or longer for large files; once one server has the file, each further server gets twice as long as that upload took (at least a minute). Each download attempt gets `mediaTransferTimeoutMs(maxBytes)`. Override with `maxBytes` and `timeoutMs` (per transfer), and pass `signal` to cancel the whole operation.

::: warning Re-prepare after a stale error
Attachments are encrypted against the group's current state. If the group changes (for example, a commit lands) between preparing and sending, `client.groups.send` throws `StaleMediaPreparationError`. Call `prepareMediaMessage` again to re-encrypt and re-upload; never reuse the old intent.
:::

The default transport only contacts HTTPS servers on public hosts, and gives up on a download that sends nothing for 30 seconds (`stallTimeoutMs`) so the next server is tried. For local development, pass `allowDestination: (url) => url.hostname === "localhost"`. To use non-Blossom storage, implement the `MediaBlobTransport` interface (`upload` and `fetch`) yourself.

## Receive and download

Attachments are decrypted with the exact group state the message was sent under. For a message from [history](/client/history), look that state up with `group.session.mediaSourceForRumor`, then download every attachment with `downloadMessageMedia`:

```typescript
import { downloadMessageMedia } from "@internet-privacy/marmot-ts";

const sourceParent = await group.session.mediaSourceForRumor(rumor.id);
if (sourceParent) {
  const attachments = await downloadMessageMedia(
    group,
    rumor.tags,
    sourceParent,
    { transport },
  );

  for (const attachment of attachments) {
    if (attachment.status === "ready") {
      // attachment.attachment has filename, mediaType, dim, ...
      showFile(attachment.data, attachment.attachment.mediaType);
    } else {
      showPlaceholder(attachment.attachment); // download or decryption failed
    }
  }
}
```

When you handle results from the [`ingestResult` event](/client/messages#observe-ingest-results), a `processed` application message carries the same value as `result.sourceParent`.

One failing attachment never hides the caption or the other attachments. Always render `rumor.content` even when media is unavailable.

## Keep placeholders for malformed attachments

`downloadMessageMedia` skips `imeta` tags that don't parse. To show a placeholder in their place, use `getMediaAttachmentOutcomes`, which returns one outcome per `imeta` tag in order:

```typescript
import { getMediaAttachmentOutcomes } from "@internet-privacy/marmot-ts";

for (const outcome of getMediaAttachmentOutcomes(rumor.tags)) {
  if (outcome.kind === "rejected") {
    showBrokenAttachment(outcome.attachmentIndex, outcome.rejection.kind);
  } else {
    queueDownload(outcome.attachment);
  }
}
```

Download a single accepted attachment with `downloadMediaAttachment(group, attachment, sourceParent, { transport })`.

## When media is unavailable

- **No key:** `client.media` reports `key-unavailable` for a message stored before this library kept media keys, once its MLS state was pruned. With the low-level helpers, `mediaSourceForRumor` returns `undefined` once the group no longer retains the state the message was sent under (a few commits later); `client.media` keeps the key for the message's lifetime instead.
- **Download failed:** every listed server and the group's current default servers were tried; the blob is missing, the server refused, or the request timed out.
- **Decryption failed:** the downloaded bytes don't match the attachment's hash or keys. The library never returns unverified plaintext.
- **Rejected reference:** the `imeta` tag is malformed (`invalid_structure`, `unsupported_format`, `missing_field`, `duplicate_field`, or `malformed_field`).
- **Media disabled:** downloading and sending throw if the group has no encrypted media policy.

The low-level helpers (`downloadMessageMedia`, `downloadMediaAttachment`, `group.decryptMedia`) decrypt and verify but cache nothing, and need the message's MLS state, which the group keeps only for a few commits. Prefer `client.media`, which keeps each attachment's key, and its cached file, for as long as the message.
