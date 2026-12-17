// Android Key Attestation verification, exercised with synthetic chains: a
// throwaway root, intermediate and leaf we sign ourselves, the leaf carrying a
// KeyDescription we encode here. The adversarial cases assert the threat
// model: an attestation that lies about its security level, challenge, boot
// state, app, chain, root or revocation must be rejected.

import { describe, it, expect } from "vitest";
import {
  verifyAndroidAttestation, verifyAndroidAssertion, parseKeyDescription, normalizeSerial,
  AndroidAttestError, SecurityLevel, VerifiedBootState,
} from "../src/androidattest.js";

import {
  PACKAGE, DIGEST, keyDescription, explicit, int, set, utf8, sha256, rawToDer, buildChain as buildChainWith,
} from "./fixtures/androidChain.js";

const ALG = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
const CLIENT_DATA_HASH = await sha256(utf8("challenge||origin"));
const buildChain = (opts = {}) => buildChainWith({ clientDataHash: CLIENT_DATA_HASH, ...opts });

async function verify(built, overrides = {}) {
  return verifyAndroidAttestation({
    certificateChain: built.chain,
    clientDataHash: CLIENT_DATA_HASH,
    packageName: PACKAGE,
    signingCertDigests: [DIGEST],
    trustedRootsPem: [built.rootPem],
    revokedSerials: new Set(),
    now: new Date("2027-01-01"),
    ...overrides,
  });
}

async function rejects(promise, message) {
  await expect(promise).rejects.toBeInstanceOf(AndroidAttestError);
  if (message) await expect(promise).rejects.toThrow(message);
}

describe("Android Key Attestation", () => {
  it("accepts a TEE key on a locked, verified device and pins its key", async () => {
    const built = await buildChain();
    const result = await verify(built);
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", built.leafKeys.publicKey));
    expect(result.publicKeyRaw).toEqual(raw);
    expect(result.keyId).toEqual(await sha256(raw));
    expect(result.securityLevel).toBe(SecurityLevel.TRUSTED_ENVIRONMENT);
  });

  it("accepts a StrongBox key", async () => {
    const built = await buildChain({ keyDescription: { securityLevel: SecurityLevel.STRONG_BOX } });
    expect((await verify(built)).securityLevel).toBe(SecurityLevel.STRONG_BOX);
  });

  it("rejects a software key unless development mode allows it", async () => {
    const built = await buildChain({ keyDescription: { securityLevel: SecurityLevel.SOFTWARE } });
    await rejects(verify(built), "software key");
    await expect(verify(built, { allowSoftwareAndUnlocked: true })).resolves.toBeTruthy();
  });

  it("rejects a key attested over another challenge", async () => {
    const built = await buildChain({ keyDescription: { challenge: await sha256(utf8("other")) } });
    await rejects(verify(built), "challenge mismatch");
  });

  it("rejects an unlocked bootloader and unverified boot states", async () => {
    await rejects(verify(await buildChain({ keyDescription: { deviceLocked: false } })), "bootloader unlocked");
    for (const bootState of [VerifiedBootState.SELF_SIGNED, VerifiedBootState.UNVERIFIED, VerifiedBootState.FAILED]) {
      await rejects(verify(await buildChain({ keyDescription: { bootState } })), "verified boot state");
    }
  });

  it("only trusts a root of trust the secure hardware vouches for", async () => {
    const built = await buildChain({ keyDescription: { rootOfTrustIn: "software" } });
    await rejects(verify(built), "no root of trust");
  });

  it("rejects another app or another signing certificate", async () => {
    await rejects(verify(await buildChain({ keyDescription: { packageName: "com.evil.app" } })), "wrong package");
    await rejects(verify(await buildChain({ keyDescription: { digest: "bb".repeat(32) } })), "wrong signing certificate");
  });

  it("rejects a chain that ends at an untrusted root", async () => {
    const built = await buildChain();
    const other = await buildChain();
    await rejects(verify(built, { trustedRootsPem: [other.rootPem] }), "trusted root");
  });

  it("rejects a leaf its issuer did not sign", async () => {
    const forger = await crypto.subtle.generateKey(ALG, false, ["sign", "verify"]);
    await rejects(verify(await buildChain({ leafSignedBy: forger.privateKey })), "signature invalid");
  });

  it("rejects a chain with a revoked certificate, however its serial is written", async () => {
    const built = await buildChain({ intermediateSerial: "0abc" });
    await rejects(verify(built, { revokedSerials: new Set([normalizeSerial("ABC")]) }), "revoked");
  });

  it("rejects an expired issuer but ignores the leaf's placeholder validity", async () => {
    const built = await buildChain({ intermediateNotAfter: new Date("2026-01-01") });
    await rejects(verify(built), "validity");
  });

  it("rejects a security level it doesn't know", async () => {
    await rejects(verify(await buildChain({ keyDescription: { securityLevel: 3 } })), "unknown security level");
  });

  it("development mode accepts an expired issuer, as the emulator's is", async () => {
    const built = await buildChain({ intermediateNotAfter: new Date("2026-01-01") });
    await expect(verify(built, { ignoreValidity: true })).resolves.toBeTruthy();
  });

  it("rejects a key description outside the leaf", async () => {
    await rejects(verify(await buildChain({ descriptionInIntermediate: true })), "outside the leaf");
    await rejects(verify(await buildChain({ omitDescription: true })), "no key description");
  });

  it("rejects malformed chains", async () => {
    const built = await buildChain();
    await rejects(verify(built, { certificateChain: [built.chain[0]] }), "chain length");
    await rejects(verify(built, { certificateChain: [new Uint8Array([1, 2, 3]), built.chain[1]] }), "malformed certificate");
    await rejects(verify(await buildChain({ description: new Uint8Array([0x30, 0x05, 0x02]) })), "malformed key description");
  });

  it("ignores authorization tags it does not know", async () => {
    const extra = [explicit(718, int(7)), explicit(5, set(int(4)))];
    const parsed = parseKeyDescription(keyDescription({ challenge: CLIENT_DATA_HASH, extraHardware: extra }));
    expect(parsed.rootOfTrust).toEqual({ deviceLocked: true, verifiedBootState: VerifiedBootState.VERIFIED });
    expect(parsed.applicationId).toEqual({ packageNames: [PACKAGE], signatureDigests: [DIGEST] });
  });

  it("verifies an assertion made with the attested key", async () => {
    const built = await buildChain();
    const { publicKeyRaw } = await verify(built);
    const p1363 = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, built.leafKeys.privateKey, CLIENT_DATA_HASH));
    const signature = rawToDer(p1363);
    await expect(verifyAndroidAssertion({ signature, clientDataHash: CLIENT_DATA_HASH, publicKeyRaw })).resolves.toBeUndefined();
    await rejects(verifyAndroidAssertion({ signature, clientDataHash: await sha256(utf8("other")), publicKeyRaw }), "signature invalid");
    await rejects(verifyAndroidAssertion({ signature: new Uint8Array([0x30, 0x00]), clientDataHash: CLIENT_DATA_HASH, publicKeyRaw }));
  });
});
