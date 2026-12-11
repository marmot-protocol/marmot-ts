import {
  ciphersuites,
  defaultCredentialTypes,
  defaultCryptoProvider,
  type CryptoProvider,
} from "ts-mls";
import { describe, expect, it } from "vitest";
import { testAccount } from "../../__tests__/helpers/test-accounts.js";
import { createCredential } from "../credential.js";
import {
  defaultCapabilities,
  getSupportedCapabilities,
  getSupportedCiphersuites,
} from "../default-capabilities.js";
import { isGreaseValue } from "../grease.js";
import {
  mlsSignatureSchemeForCiphersuite,
  supportsAccountIdentityProof,
} from "../components/account-identity-proof.js";
import { generateKeyPackage } from "../key-package.js";

const X25519_AES = ciphersuites.MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519;
const X25519_CHACHA =
  ciphersuites.MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519;

/** A provider that, like a constrained custom provider, implements only `ids`. */
function limitedProvider(ids: number[]): CryptoProvider {
  return {
    async getCiphersuiteImpl(id) {
      if (!ids.includes(id)) throw new Error(`Unsupported ciphersuite ${id}`);
      return defaultCryptoProvider.getCiphersuiteImpl(id);
    },
  };
}

const ALL_SUITES = Object.values(ciphersuites);

const nonGrease = (ids: readonly number[]) =>
  ids.filter((id) => !isGreaseValue(id));

describe("defaultCapabilities", () => {
  it("advertises every ciphersuite a Marmot group can run in, ignoring GREASE", () => {
    const advertised = defaultCapabilities().ciphersuites;
    expect(nonGrease(advertised)).toEqual(ALL_SUITES);
  });

  it("advertises only the given ciphersuites, ignoring GREASE", () => {
    const advertised = defaultCapabilities({
      ciphersuites: [X25519_AES, X25519_CHACHA],
    }).ciphersuites;
    expect(nonGrease(advertised)).toEqual([X25519_AES, X25519_CHACHA]);
  });

  it("drops ciphersuites the account identity proof cannot sign under", () => {
    const unknown = 0x7777 as (typeof ALL_SUITES)[number];
    expect(
      nonGrease(
        defaultCapabilities({ ciphersuites: [X25519_AES, unknown] })
          .ciphersuites,
      ),
    ).toEqual([X25519_AES]);
  });

  it("advertises only the basic credential type", () => {
    expect(defaultCapabilities().credentials).toEqual([
      defaultCredentialTypes.basic,
    ]);
  });
});

describe("getSupportedCiphersuites", () => {
  it("lists every ciphersuite for the default provider", async () => {
    expect(await getSupportedCiphersuites()).toEqual(ALL_SUITES);
  });

  it("lists only what a custom provider can instantiate", async () => {
    const provider = limitedProvider([X25519_CHACHA, X25519_AES]);
    expect(await getSupportedCiphersuites(provider)).toEqual([
      X25519_AES,
      X25519_CHACHA,
    ]);
    expect(
      nonGrease((await getSupportedCapabilities(provider)).ciphersuites),
    ).toEqual([X25519_AES, X25519_CHACHA]);
  });
});

describe("generateKeyPackage capabilities", () => {
  async function generate(provider?: CryptoProvider) {
    const account = testAccount(5);
    const kp = await generateKeyPackage({
      credential: createCredential(account.pubkey),
      ciphersuiteImpl:
        await defaultCryptoProvider.getCiphersuiteImpl(X25519_AES),
      signer: account.signer,
      cryptoProvider: provider,
    });
    return kp.publicPackage.leafNode.capabilities.ciphersuites;
  }

  it("advertises the ciphersuites of the default provider", async () => {
    expect(nonGrease(await generate())).toEqual(ALL_SUITES);
  });

  it("advertises only what the configured provider supports", async () => {
    expect(nonGrease(await generate(limitedProvider([X25519_AES])))).toEqual([
      X25519_AES,
    ]);
  });
});

describe("account identity proof signature schemes", () => {
  it("derives a signature scheme for every ts-mls ciphersuite", () => {
    for (const id of ALL_SUITES)
      expect(supportsAccountIdentityProof(id)).toBe(true);
    expect(supportsAccountIdentityProof(0x7777)).toBe(false);
  });

  it("keeps the MDK-verified RFC 9420 code points", () => {
    expect([1, 2, 3, 4, 5, 6, 7].map(mlsSignatureSchemeForCiphersuite)).toEqual(
      [0x0807, 0x0403, 0x0807, 0x0808, 0x0603, 0x0808, 0x0503],
    );
    expect(
      mlsSignatureSchemeForCiphersuite(
        ciphersuites.MLS_256_MLKEM1024_AES256GCM_SHA512_MLDSA87,
      ),
    ).toBe(0x0906);
  });
});
