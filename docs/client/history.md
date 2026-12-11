# Message store

Every group exposes `group.store`, an applesauce `AsyncRumorStore` backed by its database's `messages` table. Use applesauce directly for queries, models, and RxJS subscriptions.

Group sync and local sends persist accepted rumors atomically with MLS state, delivery evidence, and processed wrappers. The store receives insertion and removal notifications after the transaction commits. A failed transaction does not change the live timeline.

History is local to this device and survives restarts with a durable [database](/client/storage). Relay backfill fetches encrypted messages through group sync; the rumor store loads already-decrypted messages from local storage. Fetching a wrapper again cannot guarantee recovery after its message ratchet keys have been consumed.

## Query messages

```typescript
const recent = await group.store.getTimeline({ kinds: [9], limit: 50 });
const message = await group.store.getEvent(rumorId);
```

Queries support Nostr filters, including IDs, authors, kinds, tag filters, and search. Database timelines are newest first, with IDs ascending for equal timestamps. Read `group.database.deliveries` for transport, epoch, and branch attribution.

## Live timeline

```typescript
const subscription = group.store
  .timeline({ kinds: [9], limit: 100 })
  .subscribe({
    next: (rumors) => renderTimeline(rumors),
    error: (error) => reportError(error),
  });

// On unmount:
subscription.unsubscribe();
```

Applesauce loads the initial timeline from the database and then applies live changes. Replace the rendered snapshot on each emission. `limit` bounds the initial query, not a fixed-size live window: new rumors can grow the timeline, and removals do not fetch older rows to fill it. Live timestamp ties follow applesauce's encounter ordering.

In React, use applesauce's `use$`:

```tsx
const messages = use$(
  () => group.store.timeline({ kinds: [9], limit: 100 }),
  [group],
);
```

`insert$`, `remove$`, `update$`, `event()`, and applesauce models are also available. Unloading the group disposes its store; accepting a re-invitation on the existing group preserves the store instance.

## Load older messages

Use `getTimeline()` with `until` for local pagination. Time bounds are inclusive. Before moving below a boundary timestamp, query that entire second without a limit, then deduplicate by rumor ID:

```typescript
const boundary = await group.store.getTimeline({
  kinds: [9],
  since: oldestTimestamp,
  until: oldestTimestamp,
});
const older = await group.store.getTimeline({
  kinds: [9],
  until: oldestTimestamp - 1,
  limit: 50,
});
mergeById([...boundary, ...older]);
```

This avoids skipping messages sharing the boundary second. Separate historical queries return snapshots; subscribe to `remove$` to retract messages from an application-owned paginated collection.

## Retractions and retention

A group's disappearing-message setting applies to local history. Each message uses the duration from the MLS epoch in which it was sent, measured from the rumor's `created_at`. Changing or disabling the timer does not change existing deadlines. Loaded groups clean up expired messages even when idle; unloaded groups catch up when reopened. Subscribe to `remove$` to retract expired messages from an application-owned collection.

This policy is separate from Nostr event tags: ingestion does not run NIP-09 deletion or NIP-40 expiry as extra database mutations. Timeline models select the current replaceable version by default; use `{ includeOldVersion: true }` when needed.

For older databases, a deadline can be recovered only when the original authenticated epoch policy and its delivery can still be identified. A history-only legacy rumor without that evidence is left unchanged; the current timer cannot tell you when an older message should have expired.

Fork resolution removes a rumor only when no remaining accepted delivery supports it. Database notifications invalidate the store's cache and update live timelines. See [fork retractions](/client/messages#handle-fork-retractions).

Destroying a group purges its messages; disbanded groups and groups you were removed from keep their history until messages expire. `group.store` is a local data API: calling `add()` does not send an MLS message. Use the group's send APIs for authenticated messages.

## Migration from group history

- Replace `group.history` and `group.history.store` with `group.store`.
- Replace `queryRumors(filters)` with `getTimeline(filters)`.
- Replace `subscribe()` async generators with `timeline()` Observables and unsubscribe on cleanup.
- Replace `createPaginatedLoader()` with application-owned database queries.
- Replace history's `rumor` / `removed` / `cleared` events with store streams. `remove$` carries a rumor, including during purge.

`BaseGroupHistory`, `GroupRumorHistory`, `GroupHistoryFactory`, `GroupSessionHistory` and `makeKeyValueRumorHistoryFactory` are removed. `RumorDatabase` implements the applesauce database interface and exposes `inserted$` / `removed$`. Custom writes that need live notifications must use its wrapped `database.transaction()` (or `group.database.transaction()`), not the original unwrapped connection. Notifications are local to that connection, not a cross-tab change feed.
