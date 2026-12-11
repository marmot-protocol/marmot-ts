/** @module @category Core - Capabilities */
import {
  Capabilities,
  CiphersuiteId,
  CryptoProvider,
  ciphersuites,
  defaultCapabilities as mlsDefaultCapabilities,
  defaultCredentialTypes,
  defaultCryptoProvider,
} from "ts-mls";
import { ensureMarmotCapabilities } from "./capabilities.js";
import { supportsAccountIdentityProof } from "./components/account-identity-proof.js";
import { isGreaseValue } from "./grease.js";

/** Options for {@link defaultCapabilities}. */
export type DefaultCapabilitiesOptions = {
  /**
   * MLS ciphersuites the client can operate in. Defaults to every ciphersuite
   * ts-mls implements, which is what the default crypto provider supports:
   * marmot-ts installs all of its optional crypto dependencies. Use
   * {@link getSupportedCiphersuites} to derive this list from a custom provider.
   * Ciphersuites without Marmot account identity proof support are dropped,
   * and GREASE values are always added.
   */
  ciphersuites?: readonly CiphersuiteId[];
};

/**
 * Default capabilities for Marmot key packages.
 *
 * Per `protocol-core/group-setup.md` (capability checks before create/add) and
 * `foundation/key-packages.md`, KeyPackages MUST advertise the capabilities a Marmot group
 * requires — the extensions and proposals `ensureMarmotCapabilities` adds (app_data_dictionary,
 * the agent-text-stream `receive` role, app_data_update, self_remove) — to pass
 * validation when added to groups.
 *
 * KeyPackages advertise what the client can support (`foundation/key-packages.md`
 * "Capability advertising"), so the ciphersuite list is the set the client can
 * actually operate in rather than only the ciphersuite of one KeyPackage. Prefer
 * {@link getSupportedCapabilities} when a crypto provider is at hand.
 */
export function defaultCapabilities(
  options?: DefaultCapabilitiesOptions,
): Capabilities {
  let capabilities = mlsDefaultCapabilities();

  // Ensure capabilities include the Marmot-required extensions and proposals
  capabilities = ensureMarmotCapabilities(capabilities);

  // Advertise every ciphersuite the client can run a Marmot group in: one the
  // crypto provider implements and the account identity proof can sign under.
  // Keep ts-mls's canonical GREASE values alongside them.
  const grease = capabilities.ciphersuites.filter((id) => isGreaseValue(id));
  const operable = (
    options?.ciphersuites ?? (Object.values(ciphersuites) as CiphersuiteId[])
  ).filter((id) => supportsAccountIdentityProof(id));
  capabilities.ciphersuites = [
    ...new Set([...operable, ...grease]),
  ] as Capabilities["ciphersuites"];

  // Only include "basic" credential type (remove "x509" since we don't support it)
  // In v2, credential types are numeric values (see defaultCredentialTypes)
  capabilities.credentials = capabilities.credentials.filter(
    (c) => c === defaultCredentialTypes.basic,
  );

  return capabilities;
}

const supportedCiphersuitesCache = new WeakMap<
  CryptoProvider,
  Promise<CiphersuiteId[]>
>();

/**
 * The MLS ciphersuites a Marmot client using `provider` can run groups in, in
 * ts-mls registry order: `getCiphersuiteImpl` resolves (for the default
 * provider, its optional crypto dependencies load) and Marmot's account
 * identity proof supports the ciphersuite's signature scheme. The result is
 * cached per provider.
 */
export function getSupportedCiphersuites(
  provider: CryptoProvider = defaultCryptoProvider,
): Promise<CiphersuiteId[]> {
  let supported = supportedCiphersuitesCache.get(provider);
  if (!supported) {
    supported = (async () => {
      const ids = (Object.values(ciphersuites) as CiphersuiteId[]).filter(
        (id) => supportsAccountIdentityProof(id),
      );
      const results = await Promise.all(
        ids.map((id) =>
          provider.getCiphersuiteImpl(id).then(
            () => true,
            () => false,
          ),
        ),
      );
      return ids.filter((_, index) => results[index]);
    })();
    supportedCiphersuitesCache.set(provider, supported);
  }
  return supported;
}

/**
 * {@link defaultCapabilities} advertising exactly the ciphersuites `provider`
 * supports ({@link getSupportedCiphersuites}).
 */
export async function getSupportedCapabilities(
  provider: CryptoProvider = defaultCryptoProvider,
): Promise<Capabilities> {
  return defaultCapabilities({
    ciphersuites: await getSupportedCiphersuites(provider),
  });
}
