# Invites

When someone adds you to a group, they send you a Welcome gift-wrapped (kind 1059) to your inbox relays. This page covers receiving those invites with `client.invites`, showing them to the user, and joining.

## Listen for invites

Call `client.invites.listen()` with your kind 10050 inbox relays (see [Key Packages](/client/key-packages#publish-your-relay-lists)). It subscribes for gift wraps addressed to you, decrypts them with your signer, and stores the result as an unread invite.

```typescript
const inviteSync = await client.invites.listen(inboxRelays);

// On shutdown
inviteSync.unsubscribe();
```

Listening on any other relays silently misses invites. Received and unread invites are kept in the client's `storage`, so with a durable storage they survive a restart (see [Storage](/client/storage)).

## Watch for invites

`client.watchInvites()` yields the unread invites now and after every change. Each entry carries `joinable`: whether you still hold the key package the Welcome was sent to. An invite to a key package you have rotated or deleted can't be joined.

```typescript
for await (const invites of client.watchInvites({ signal })) {
  renderInvites(invites.filter(({ joinable }) => joinable));
}
```

`client.invites.watchUnread()` yields the same list without the `joinable` flag, and `client.invites.getUnread()` reads it once. Invites stay unread until you call `markAsRead`:

```typescript
await client.invites.markAsRead(invite.id);
```

## Preview an invite

Before joining, show the user who sent the invite and what group it is for. `previewWelcome()` never throws; `group` is `null` if the Welcome can't be decrypted with a key package you hold.

```typescript
const preview = await client.previewWelcome(invite);

console.log("From:", invite.pubkey); // the inviter
console.log("Group:", preview.group?.name, preview.group?.description);
console.log("Admins:", preview.group?.adminPubkeys);
```

::: warning Confirm the inviter before joining
On first contact, the library checks that the Welcome is validly signed by an admin of the group it describes. It can't tell whether that group is the one the user expects: anyone can create a group with any name and admin list, and an existing member can fork a group and rewrite its admins. Confirm the inviter (`invite.pubkey`) through your app's own contact or trust flow before treating the group as genuine.
:::

## Join a group

`client.joinGroupFromWelcome()` validates the Welcome, finds the matching key package, saves the new group and returns it. The group is added to `client.groups` and the `joined` event fires.

```typescript
const { group } = await client.joinGroupFromWelcome({ welcomeRumor: invite });
await client.invites.markAsRead(invite.id);
```

It throws if no matching key package is held, the inviter is not an admin of the group, a member's identity proof is invalid, the group needs features this client doesn't support, the group is no longer active, or you already have this group. A rejected Welcome leaves your existing groups and key packages untouched.

If you use `connectAll()`, the new group starts receiving messages automatically (see [Messages](/client/messages)).

## After joining

The library publishes a replacement for the key package you joined with. Rotating your leaf key is up to you.

**Rotate your leaf key.** Call `group.selfUpdate()` promptly, and before sending messages if you can, so that keys from the Welcome stop protecting your traffic. The commit is queued until the group settles, so you can call it right after joining.

**Check the replacement key package.** Joining marks the consumed key package `used` and publishes a fresh one into its slot, so you stay invitable. `joinGroupFromWelcome` returns it as `replacementKeyPackage`; if it is undefined, the publish failed, so call `ensurePublished`. A single-use package's private material is deleted when you join. A reusable (last-resort, the default) package keeps it so Welcomes already on their way can still be opened. Remove it to delete that material sooner:

```typescript
const { group, replacementKeyPackage } = await client.joinGroupFromWelcome({
  welcomeRumor,
});
await group.selfUpdate();

if (!replacementKeyPackage)
  await client.keyPackages.ensurePublished({ relays: outboxRelays });
```

See [Key Packages](/client/key-packages#rotate-a-used-key-package) for removing used packages.

## Complete example

```typescript
const inviteSync = await client.invites.listen(inboxRelays);
client.groups.connectAll();

for await (const invites of client.watchInvites({ signal })) {
  for (const { invite, joinable } of invites) {
    if (!joinable) continue;

    const preview = await client.previewWelcome(invite);
    if (!(await askUserToAccept(invite.pubkey, preview))) {
      await client.invites.markAsRead(invite.id);
      continue;
    }

    const { group, replacementKeyPackage } = await client.joinGroupFromWelcome({
      welcomeRumor: invite,
    });
    await client.invites.markAsRead(invite.id);
    await group.selfUpdate();

    if (!replacementKeyPackage)
      await client.keyPackages.ensurePublished({ relays: outboxRelays });
  }
}
```

## Retry invites that failed to decrypt

`listen()` tries each gift wrap once. If decryption failed because the signer was unavailable or the user declined a prompt, the gift wrap stays in `client.invites.getReceived()`. Retry them explicitly once the signer is back; this may prompt the signer again.

```typescript
await client.invites.decryptGiftWraps();
```

Listen to `client.invites.on("error", (error, eventId) => ...)` to see failures as they happen.
