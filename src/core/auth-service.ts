import {
  AuthenticationResult,
  AuthenticationService,
  CredentialBasic,
  CredentialBatchItem,
  defaultCredentialTypes,
} from "ts-mls";

import { isValidAccountIdentity } from "./credential.js";

/**
 * Marmot credential policy (`foundation/identity.md`): a `basic`
 * credential whose identity is a valid 32-byte x-only secp256k1 public key.
 * Rejecting non-curve identities here is the inbound gate that stops a peer
 * adding a member whose account identity is not a real Nostr pubkey.
 *
 * Identity continuity across leaf replacements (`oldCredential`) is enforced
 * by the integrity layer, which reports it as a terminal violation instead of
 * rejecting the commit here.
 */
export const marmotAuthService: AuthenticationService = {
  batchSize: 64,
  async validateCredentialBatch(
    batches: CredentialBatchItem[][],
  ): Promise<AuthenticationResult> {
    for (const batch of batches) {
      for (const { credential } of batch) {
        if (credential.credentialType !== defaultCredentialTypes.basic)
          return { kind: "error", error: "credential is not basic" };

        const basic = credential as CredentialBasic;
        if (
          !(basic.identity instanceof Uint8Array) ||
          !isValidAccountIdentity(basic.identity)
        )
          return {
            kind: "error",
            error: "credential identity is not a valid Nostr public key",
          };
      }
    }
    return { kind: "ok" };
  },
};
