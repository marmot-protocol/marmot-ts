# Low-level APIs

`MarmotClient` covers almost every app. This page is for the rare cases where you need the protocol building blocks underneath it. Full signatures live in the [API reference](pathname:///reference/index.html).

## When to skip the client

Use `@internet-privacy/marmot-ts/core` or `/engine` directly when you are:

- carrying Marmot over a transport other than Nostr relays;
- building your own persistence, scheduling or group registry instead of the client's managers;
- writing tests, fixtures, protocol tooling or interop checks;
- experimenting with new app components or protocol extensions.

The core layer is pure: it never touches the network or storage. If you skip the client you take over everything it does for you, including signature checks on inbound events, publishing commits before applying them, resolving concurrent commits, delivering Welcomes after the commit is accepted, and key package consumption. Prefer [`GroupSession`](#main-entry-points) or `MarmotGroupEngine` over raw core calls when you need any of that.

## Main entry points

All of these are exported from the package root as well as their subpath.

| Export                                                     | Subpath   | Purpose                                                                                    |
| ---------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------ |
| `createCredential`                                         | `/core`   | Build an MLS basic credential from a Nostr pubkey                                          |
| `generateKeyPackage`                                       | `/core`   | Create a key package (public + private) with its signed account identity proof             |
| `createKeyPackageEvent` / `getKeyPackage`                  | `/core`   | Encode a key package as an unsigned kind 30443 event / decode one from an event            |
| `evaluateKeyPackageForGroup`                               | `/core`   | Check whether a key package event can be added to a given group                            |
| `createSimpleGroup` / `createGroup`                        | `/core`   | Create a group with the default components / with components you choose                    |
| `getMarmotGroupView`                                       | `/core`   | Read name, description, admins, relays and other metadata from group state                 |
| `getGroupMemberPubkeys`                                    | `/core`   | List the member pubkeys of a group                                                         |
| `serializeApplicationRumor` / `deserializeApplicationData` | `/core`   | Encode a rumor as MLS application data / decode received application data back to a rumor  |
| `createGroupEvent`                                         | `/core`   | Wrap an MLS message in a kind 445 event signed by a fresh ephemeral key                    |
| `decryptGroupMessages`                                     | `/core`   | Decrypt the outer layer of kind 445 events into MLS messages, separating unreadable ones   |
| `createWelcomeRumor` / `getWelcome`                        | `/core`   | Build a kind 444 Welcome rumor / decode the MLS Welcome from one                           |
| `readWelcomeMarmotGroupView`                               | `/core`   | Preview a Welcome's group metadata before joining                                          |
| `createGiftWrap`                                           | `/utils`  | NIP-59 gift-wrap a rumor for a recipient                                                   |
| `serializeClientState` / `deserializeClientState`          | `/core`   | Encode group state to bytes for storage / decode it again                                  |
| `marmotAuthService`                                        | `/core`   | MLS authentication service enforcing Marmot's credential policy, for direct ts-mls calls   |
| `MarmotGroupEngine`                                        | `/engine` | Transport-independent group state machine: ingest, convergence, commit lifecycle           |
| `GroupSession`                                             | `/client` | The engine plus persistence; what `MarmotGroup` uses internally, without the Nostr runtime |

MLS primitives, ciphersuites and the crypto provider come from the bundled ts-mls fork at `@internet-privacy/marmot-ts/mls`.

## Example: create a group without the client

This builds a key package and a Nostr-routed group in memory, then serializes the state for your own storage. Nothing is published.

```typescript
import {
  createCredential,
  createSimpleGroup,
  generateKeyPackage,
  getMarmotGroupView,
  serializeClientState,
} from "@internet-privacy/marmot-ts/core";
import { getCiphersuiteImpl } from "@internet-privacy/marmot-ts/mls";

const ciphersuiteImpl = await getCiphersuiteImpl(
  "MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519",
);
const pubkey = await signer.getPublicKey();

const keyPackage = await generateKeyPackage({
  credential: createCredential(pubkey),
  signer, // signs the account identity proof
  ciphersuiteImpl,
});

const { clientState } = await createSimpleGroup(
  keyPackage,
  ciphersuiteImpl,
  "Research Group",
  { description: "Low-level demo", relays: ["wss://relay.example.com"] },
);

console.log(getMarmotGroupView(clientState)?.name); // "Research Group"
await myStore.setItem("group", serializeClientState(clientState));
```

From here, sending a message means creating an MLS application message with ts-mls, wrapping it with `createGroupEvent`, and publishing it yourself; receiving means `decryptGroupMessages` followed by ts-mls message processing. That is the work `MarmotClient` already does, so reach for it again once your experiment needs real messaging.

## Upgrading to ts-mls 2

marmot-ts 0.10 bundles ts-mls 2.0.0 (0.9 bundled 2.0.0-rc.14). Group state saved by 0.9 still loads; the changes below matter only if you call MLS APIs directly.

- **Authentication service:** `marmotAuthService` (and any service you pass to ts-mls) implements `validateCredentialBatch(batches)` and `batchSize` instead of `validateCredential(credential, key)`. It resolves to `{ kind: "ok" }` or `{ kind: "error", error }` instead of a boolean. To check one credential, pass `[[{ credential, signaturePublicKey }]]`.
- **Optional cryptographic backends:** if you installed any, upgrade them to `@hpke/chacha20poly1305` and `@hpke/dhkem-x448` 1.8.1, `@hpke/hybridkem-x-wing` 0.7.1, `@hpke/ml-kem` 0.3.1 and `@noble/post-quantum` 0.7.1.
- **KeyPackage lifetimes:** a KeyPackage whose lifetime spans more than 120 days is rejected when it is added or found in a group you join. marmot-ts creates KeyPackages valid for at most 84 days.
- **Types from `/mls`:**
  - `createUpdateProposal`, `createCommit`, `branchGroup` and `reinitCreateNewGroup` take a `leafNodePatch` instead of `leafNodeExtensions`.
  - Retained message keys (`GenerationSecret.unusedGenerations`) hold a `KeyAndNonce` instead of a secret.
  - `Proposal` includes the self-remove proposal, so exhaustive switches over it need a case for `selfRemoveProposalType`.
  - `createCommit` also returns `newStateOnReject`, `processMessage` results carry `senderLeafIndex`, and crypto failures are `CryptoError`s such as "HPKE open failed" with the original error as `cause`.
- **Custom proposals:** ts-mls refuses a commit carrying `app_data_update` or `self_remove` unless every remaining member's leaf advertises it. Groups created by marmot-ts require both, but other groups may not.
