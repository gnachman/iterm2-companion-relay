// Android Key Attestation verification, the Android counterpart of
// appattest.js. The phone creates a P-256 key in its secure hardware with the
// relay's clientDataHash as the attestation challenge, and sends the key's
// certificate chain. Verifying it proves the key lives in a TEE or StrongBox
// on a device with a locked bootloader and verified boot, and that the app
// that asked for it has our package name and signing certificate. No Google
// server is involved apart from the revocation list (attestationStatus.js).
// Everything fails closed: any deviation throws AndroidAttestError.
//
// Steps (https://developer.android.com/privacy-and-security/security-key-attestation):
//  1. Each certificate is signed by the next, and the last is a pinned Google root.
//  2. No certificate is revoked; every one but the leaf is within its validity.
//  3. Only the leaf carries the KeyDescription extension (OID 1.3.6.1.4.1.11129.2.1.17).
//  4. KeyDescription: attestationSecurityLevel is TrustedEnvironment or StrongBox,
//     attestationChallenge == clientDataHash, RootOfTrust says locked and Verified,
//     attestationApplicationId names our package and signing certificate.
//  5. The leaf's key is P-256; its raw point is pinned for verifyAndroidAssertion.
// Returns { keyId, publicKeyRaw, securityLevel }.

import "reflect-metadata";
import * as x509 from "@peculiar/x509";
import * as der from "./der.js";

const KEY_DESCRIPTION_OID = "1.3.6.1.4.1.11129.2.1.17";
const TAG_ROOT_OF_TRUST = 704;
const TAG_ATTESTATION_APPLICATION_ID = 709;
const MAX_CHAIN_LENGTH = 10;

export const SecurityLevel = Object.freeze({ SOFTWARE: 0, TRUSTED_ENVIRONMENT: 1, STRONG_BOX: 2 });
export const VerifiedBootState = Object.freeze({ VERIFIED: 0, SELF_SIGNED: 1, UNVERIFIED: 2, FAILED: 3 });

export class AndroidAttestError extends Error {}

export async function verifyAndroidAttestation({
  certificateChain,     // DER certificates, leaf first
  clientDataHash,       // the value the phone passed to setAttestationChallenge
  packageName,
  signingCertDigests,   // lowercase hex SHA-256 digests of acceptable signing certificates
  trustedRootsPem,      // the roots a chain may end at
  revokedSerials,       // a Set from attestationStatus.js, or an async function returning one,
                        // called only once the chain verifies (so garbage never costs a fetch)
  // Development only (a test relay and the emulator): accept a software key and
  // a device whose boot is not locked and verified. Never set in production.
  allowSoftwareAndUnlocked = false,
  // Development only: skip validity periods. The emulator's AOSP software
  // attestation intermediate expired in January 2026.
  ignoreValidity = false,
  now = new Date(),
}) {
  x509.cryptoProvider.set(crypto);
  if (!Array.isArray(certificateChain) || certificateChain.length < 2 || certificateChain.length > MAX_CHAIN_LENGTH) {
    throw new AndroidAttestError("bad certificate chain length");
  }
  let certs;
  try {
    certs = certificateChain.map((bytes) => new x509.X509Certificate(asBytes(bytes)));
  } catch (e) {
    throw new AndroidAttestError(`malformed certificate: ${e.message}`);
  }

  await verifyChain(certs, trustedRootsPem, now, ignoreValidity);

  const revoked = typeof revokedSerials === "function" ? await revokedSerials() : revokedSerials;
  for (const cert of certs) {
    if (revoked.has(normalizeSerial(cert.serialNumber))) {
      throw new AndroidAttestError(`certificate ${cert.serialNumber} is revoked`);
    }
  }

  const [leaf, ...issuers] = certs;
  if (issuers.some((cert) => cert.getExtension(KEY_DESCRIPTION_OID))) {
    throw new AndroidAttestError("key description outside the leaf");
  }
  const extension = leaf.getExtension(KEY_DESCRIPTION_OID);
  if (!extension) throw new AndroidAttestError("no key description");
  let description;
  try {
    description = parseKeyDescription(new Uint8Array(extension.value));
  } catch (e) {
    throw new AndroidAttestError(`malformed key description: ${e.message}`);
  }

  // An allowlist: an unknown future level is not trusted by default.
  const level = description.attestationSecurityLevel;
  if (level !== SecurityLevel.TRUSTED_ENVIRONMENT && level !== SecurityLevel.STRONG_BOX &&
      !(allowSoftwareAndUnlocked && level === SecurityLevel.SOFTWARE)) {
    throw new AndroidAttestError(level === SecurityLevel.SOFTWARE ? "software key" : `unknown security level ${level}`);
  }
  if (!equalBytes(description.attestationChallenge, asBytes(clientDataHash))) {
    throw new AndroidAttestError("challenge mismatch");
  }
  if (!allowSoftwareAndUnlocked) {
    const root = description.rootOfTrust;
    if (!root) throw new AndroidAttestError("no root of trust");
    if (!root.deviceLocked) throw new AndroidAttestError("bootloader unlocked");
    if (root.verifiedBootState !== VerifiedBootState.VERIFIED) {
      throw new AndroidAttestError(`verified boot state ${root.verifiedBootState}`);
    }
  }
  const app = description.applicationId;
  if (!app) throw new AndroidAttestError("no application id");
  if (!app.packageNames.includes(packageName)) throw new AndroidAttestError("wrong package");
  const allowed = new Set(signingCertDigests.map((d) => d.toLowerCase()));
  if (!app.signatureDigests.some((d) => allowed.has(d))) throw new AndroidAttestError("wrong signing certificate");

  let publicKeyRaw;
  try {
    const key = await crypto.subtle.importKey(
      "spki", leaf.publicKey.rawData, { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]);
    publicKeyRaw = new Uint8Array(await crypto.subtle.exportKey("raw", key));
  } catch (e) {
    throw new AndroidAttestError(`attested key is not P-256: ${e.message}`);
  }
  const keyId = new Uint8Array(await crypto.subtle.digest("SHA-256", publicKeyRaw));
  return { keyId, publicKeyRaw, securityLevel: description.attestationSecurityLevel };
}

// Proves current possession of the attested key: an ECDSA P-256 signature with
// SHA-256 over clientDataHash, in DER as Android's Signature class makes it.
export async function verifyAndroidAssertion({ signature, clientDataHash, publicKeyRaw }) {
  let key;
  try {
    key = await crypto.subtle.importKey(
      "raw", asBytes(publicKeyRaw), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  } catch (e) {
    throw new AndroidAttestError(`pinned key import failed: ${e.message}`);
  }
  let rawSig;
  try {
    rawSig = der.derEcdsaToRaw(asBytes(signature), 32);
  } catch (e) {
    throw new AndroidAttestError(e.message);
  }
  if (!(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, rawSig, asBytes(clientDataHash)))) {
    throw new AndroidAttestError("assertion signature invalid");
  }
}

async function verifyChain(certs, trustedRootsPem, now, ignoreValidity) {
  for (let i = 0; i < certs.length - 1; i++) {
    const cert = certs[i];
    const issuer = certs[i + 1];
    if (cert.issuer !== issuer.subject) throw new AndroidAttestError(`certificate ${i} issuer mismatch`);
    if (!(await verifiedBy(cert, issuer))) throw new AndroidAttestError(`certificate ${i} signature invalid`);
    // The leaf's validity comes from the key's parameters, often a placeholder,
    // so it is not checked; the issuing certificates' validity is.
    if (i > 0 && !ignoreValidity) checkValidity(cert, i, now);
  }
  const top = certs[certs.length - 1];
  if (!ignoreValidity) checkValidity(top, certs.length - 1, now);
  if (!(await verifiedBy(top, top))) throw new AndroidAttestError("chain does not end at a self-signed root");
  const topKey = new Uint8Array(top.publicKey.rawData);
  const trusted = trustedRootsPem.some((pem) => {
    try {
      return equalBytes(new Uint8Array(new x509.X509Certificate(pem).publicKey.rawData), topKey);
    } catch {
      return false;
    }
  });
  if (!trusted) throw new AndroidAttestError("chain does not end at a trusted root");
}

async function verifiedBy(cert, issuer) {
  try {
    return await cert.verify({ publicKey: issuer.publicKey, signatureOnly: true });
  } catch {
    // An algorithm WebCrypto cannot verify (ML-DSA on Node 20, say) is a failure, not a crash.
    return false;
  }
}

function checkValidity(cert, index, now) {
  if (now < cert.notBefore || now > cert.notAfter) {
    throw new AndroidAttestError(`certificate ${index} outside its validity period`);
  }
}

// KeyDescription ::= SEQUENCE {
//   attestationVersion INTEGER, attestationSecurityLevel ENUMERATED,
//   keyMintVersion INTEGER, keyMintSecurityLevel ENUMERATED,
//   attestationChallenge OCTET STRING, uniqueId OCTET STRING,
//   softwareEnforced AuthorizationList, hardwareEnforced AuthorizationList, ... }
// Only the fields checked above are read; later versions' additions are ignored.
export function parseKeyDescription(bytes) {
  const fields = der.children(der.readOnly(bytes, der.SEQUENCE));
  if (fields.length < 8) throw new der.DerError("key description too short");
  const attestationVersion = der.smallInteger(der.expectUniversal(fields[0], der.INTEGER));
  const attestationSecurityLevel = der.smallInteger(der.expectUniversal(fields[1], der.ENUMERATED));
  const attestationChallenge = der.expectUniversal(fields[4], der.OCTET_STRING).value;
  const softwareEnforced = authorizationList(fields[6]);
  const hardwareEnforced = authorizationList(fields[7]);
  // The root of trust only counts when the secure hardware vouches for it.
  const rootOfTrustEl = hardwareEnforced.get(TAG_ROOT_OF_TRUST);
  const applicationIdEl = softwareEnforced.get(TAG_ATTESTATION_APPLICATION_ID)
    ?? hardwareEnforced.get(TAG_ATTESTATION_APPLICATION_ID);
  return {
    attestationVersion,
    attestationSecurityLevel,
    attestationChallenge,
    rootOfTrust: rootOfTrustEl ? rootOfTrust(rootOfTrustEl) : null,
    applicationId: applicationIdEl ? applicationId(applicationIdEl) : null,
  };
}

// AuthorizationList ::= SEQUENCE of [tag] EXPLICIT values. Returns tag -> inner element.
function authorizationList(el) {
  der.expectUniversal(el, der.SEQUENCE);
  const out = new Map();
  for (const entry of der.children(el)) {
    if (entry.cls !== der.CONTEXT || !entry.constructed) throw new der.DerError("bad authorization entry");
    const inner = der.children(entry);
    if (inner.length !== 1) throw new der.DerError("bad authorization entry");
    if (out.has(entry.number)) throw new der.DerError(`duplicate authorization tag ${entry.number}`);
    out.set(entry.number, inner[0]);
  }
  return out;
}

// RootOfTrust ::= SEQUENCE { verifiedBootKey OCTET STRING, deviceLocked BOOLEAN,
//   verifiedBootState ENUMERATED, verifiedBootHash OCTET STRING (version 3+) }
function rootOfTrust(el) {
  const fields = der.children(der.expectUniversal(el, der.SEQUENCE));
  if (fields.length < 3) throw new der.DerError("root of trust too short");
  return {
    deviceLocked: der.boolean(fields[1]),
    verifiedBootState: der.smallInteger(der.expectUniversal(fields[2], der.ENUMERATED)),
  };
}

// An OCTET STRING holding AttestationApplicationId ::= SEQUENCE {
//   packageInfos SET OF SEQUENCE { packageName OCTET STRING, version INTEGER },
//   signatureDigests SET OF OCTET STRING }
function applicationId(el) {
  const inner = der.readOnly(der.expectUniversal(el, der.OCTET_STRING).value, der.SEQUENCE);
  const [infos, digests] = der.children(inner);
  if (!infos || !digests) throw new der.DerError("application id too short");
  const packageNames = der.children(der.expectUniversal(infos, der.SET)).map((info) => {
    const [name] = der.children(der.expectUniversal(info, der.SEQUENCE));
    return new TextDecoder("utf-8", { fatal: true }).decode(der.expectUniversal(name, der.OCTET_STRING).value);
  });
  const signatureDigests = der.children(der.expectUniversal(digests, der.SET))
    .map((d) => toHex(der.expectUniversal(d, der.OCTET_STRING).value));
  return { packageNames, signatureDigests };
}

// Serial numbers as Google's status list writes them: lowercase hex, no leading zeros.
export function normalizeSerial(serial) {
  const hex = String(serial).toLowerCase().replace(/^0+/, "");
  return hex === "" ? "0" : hex;
}

function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function asBytes(x) {
  return x instanceof Uint8Array ? x : new Uint8Array(x);
}

function equalBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
