// Synthetic Android Key Attestation chains for tests: a throwaway root,
// intermediate and leaf, the leaf carrying a KeyDescription encoded here.

import "reflect-metadata";
import * as x509 from "@peculiar/x509";
import { SecurityLevel, VerifiedBootState } from "../../src/androidattest.js";

const ALG = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
export const PACKAGE = "com.googlecode.iterm2.companion";
export const DIGEST = "aa".repeat(32);
const KEY_DESCRIPTION_OID = "1.3.6.1.4.1.11129.2.1.17";

// --- A tiny DER encoder for building KeyDescriptions ---

export function concat(...parts) {
  const arrays = parts.map((p) => (p instanceof Uint8Array ? p : new Uint8Array(p)));
  const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0));
  let off = 0;
  for (const a of arrays) { out.set(a, off); off += a.length; }
  return out;
}

function length(n) {
  if (n < 0x80) return [n];
  const bytes = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
  return [0x80 | bytes.length, ...bytes];
}

export const tlv = (tag, ...content) => { const c = concat(...content); return concat(tag, length(c.length), c); };
export const seq = (...c) => tlv([0x30], ...c);
export const set = (...c) => tlv([0x31], ...c);
export const int = (n) => tlv([0x02], [n]);
const enumerated = (n) => tlv([0x0a], [n]);
const octets = (bytes) => tlv([0x04], bytes);
const bool = (v) => tlv([0x01], [v ? 0xff : 0x00]);
export const utf8 = (s) => new TextEncoder().encode(s);
const hex = (h) => Uint8Array.from(h.match(/../g).map((b) => parseInt(b, 16)));

// [number] EXPLICIT, constructed, in the multi-byte form for numbers above 30.
export function explicit(number, ...content) {
  if (number < 31) return tlv([0xa0 | number], ...content);
  const digits = [];
  for (let v = number; v > 0; v = Math.floor(v / 128)) digits.unshift(v & 0x7f);
  const tag = [0xbf, ...digits.map((d, i) => (i < digits.length - 1 ? d | 0x80 : d))];
  return tlv(tag, ...content);
}

export function keyDescription({
  securityLevel = SecurityLevel.TRUSTED_ENVIRONMENT,
  challenge,
  deviceLocked = true,
  bootState = VerifiedBootState.VERIFIED,
  packageName = PACKAGE,
  digest = DIGEST,
  rootOfTrustIn = "hardware",
  extraHardware = [],
}) {
  const rootOfTrust = explicit(704, seq(octets(new Uint8Array(32)), bool(deviceLocked), enumerated(bootState), octets(new Uint8Array(32))));
  const applicationId = explicit(709, octets(seq(set(seq(octets(utf8(packageName)), int(1))), set(octets(hex(digest))))));
  const software = seq(applicationId, ...(rootOfTrustIn === "software" ? [rootOfTrust] : []));
  const hardware = seq(explicit(1, set(int(2))), ...extraHardware, ...(rootOfTrustIn === "hardware" ? [rootOfTrust] : []));
  return seq(int(300), enumerated(securityLevel), int(300), enumerated(securityLevel),
    octets(challenge), octets(new Uint8Array(0)), software, hardware);
}

// --- Chains ---

export async function sha256(bytes) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

// opts.clientDataHash is the attested challenge; opts.root reuses an earlier
// result's root (so one trusted root serves many chains); other options forge
// one field.
export async function buildChain(opts = {}) {
  x509.cryptoProvider.set(crypto);
  const notBefore = new Date("2020-01-01");
  const notAfter = new Date("2040-01-01");
  const rootKeys = opts.root?.rootKeys ?? await crypto.subtle.generateKey(ALG, true, ["sign", "verify"]);
  const intKeys = await crypto.subtle.generateKey(ALG, true, ["sign", "verify"]);
  const leafKeys = await crypto.subtle.generateKey(ALG, true, ["sign", "verify"]);
  const description = opts.description ?? keyDescription({ challenge: opts.clientDataHash, ...opts.keyDescription });
  const root = opts.root?.root ?? await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: "01", name: "CN=Test Attestation Root", notBefore, notAfter, signingAlgorithm: ALG, keys: rootKeys,
  });
  const intermediate = await x509.X509CertificateGenerator.create({
    serialNumber: opts.intermediateSerial ?? "0abc", subject: "CN=Test Attestation Intermediate", issuer: root.subject,
    notBefore, notAfter: opts.intermediateNotAfter ?? notAfter, publicKey: intKeys.publicKey,
    signingKey: rootKeys.privateKey, signingAlgorithm: ALG,
    extensions: opts.descriptionInIntermediate ? [new x509.Extension(KEY_DESCRIPTION_OID, false, description)] : [],
  });
  const leafSigner = opts.leafSignedBy ?? intKeys.privateKey;
  const leaf = await x509.X509CertificateGenerator.create({
    serialNumber: "03", subject: "CN=Android Keystore Key", issuer: intermediate.subject,
    // Android leaves often carry placeholder validity; it must not matter.
    notBefore: new Date("1970-01-01"), notAfter: new Date("1971-01-01"),
    publicKey: leafKeys.publicKey, signingKey: leafSigner, signingAlgorithm: ALG,
    extensions: opts.omitDescription ? [] : [new x509.Extension(KEY_DESCRIPTION_OID, false, description)],
  });
  return {
    chain: [leaf, intermediate, root].map((c) => new Uint8Array(c.rawData)),
    rootPem: root.toString("pem"),
    root,
    rootKeys,
    leafKeys,
  };
}


// What Android's Signature class produces: DER SEQUENCE { INTEGER r, INTEGER s }.
export function rawToDer(raw) {
  const integer = (bytes) => {
    let b = bytes;
    while (b.length > 1 && b[0] === 0 && (b[1] & 0x80) === 0) b = b.subarray(1);
    if (b[0] & 0x80) b = concat([0], b);
    return tlv([0x02], b);
  };
  return seq(integer(raw.subarray(0, 32)), integer(raw.subarray(32)));
}
