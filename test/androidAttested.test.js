// Attested mode with Android Key Attestation: the phone attests a keystore key
// over a server challenge, earns a ticket, is admitted with it, and registers
// its verifier with a signature from the same key. Trust is anchored at a
// throwaway root, which only development mode honors; the revocation list
// comes from a local server. androidAttestedProduction.test.js covers
// production mode.

import { describe, it, expect, afterAll } from "vitest";
import { createServer } from "node:http";
import { SELF, admit, freshRoom, canonicalEncode, ORIGIN, installRelay } from "./helpers.js";
import { PACKAGE, DIGEST, buildChain, sha256, rawToDer, utf8 } from "./fixtures/androidChain.js";

const REVOKED_SERIAL = "0bad";
const statusServer = createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ entries: { [REVOKED_SERIAL]: { status: "REVOKED", reason: "KEY_COMPROMISE" } } }));
});
await new Promise((resolve) => statusServer.listen(0, "127.0.0.1", resolve));
afterAll(() => new Promise((resolve) => statusServer.close(resolve)));

// One root for the whole file, so the relay can trust it from the start.
const ROOT = await buildChain({ clientDataHash: new Uint8Array(32) });

installRelay({
  ATTEST_REQUIRED: "true",
  APP_ID: "TEAMID12.com.example.app",
  APPATTEST_ENV: "production",
  ANDROID_PACKAGE: PACKAGE,
  ANDROID_CERT_DIGESTS: DIGEST,
  ANDROID_ATTEST_ENV: "development",
  ANDROID_ATTEST_EXTRA_ROOTS_PEM: ROOT.rootPem,
  ANDROID_ATTEST_STATUS_URL: `http://127.0.0.1:${statusServer.address().port}/status`,
});

const ALG = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
const b64ToBytes = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function post(room, path, body) {
  const res = await SELF.fetch("https://relay.example" + path, {
    method: "POST",
    headers: { "x-relay-room": room, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

const clientDataHash = (challengeB64, origin = ORIGIN) =>
  sha256(canonicalEncode("iterm2-relay-attest", [b64ToBytes(challengeB64), utf8(origin)]));

// A chain for this challenge, under the file's trusted root.
async function chainFor(challengeB64, opts = {}) {
  return buildChain({ root: ROOT, clientDataHash: await clientDataHash(challengeB64, opts.origin), ...opts });
}

async function attest(room, opts = {}) {
  const ch = await post(room, "/attest/challenge");
  expect(ch.status).toBe(200);
  const built = await chainFor(ch.body.challenge, opts);
  const res = await post(room, "/attest", {
    format: "android-key", challenge: ch.body.challenge, certificateChain: built.chain.map(b64),
  });
  return { res, leafKeys: built.leafKeys };
}

// What the phone sends to /register: an ECDSA signature (DER) over the client data hash.
async function sign(keys, challengeB64) {
  const raw = new Uint8Array(await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" }, keys.privateKey, await clientDataHash(challengeB64)));
  return b64(rawToDer(raw));
}

async function attestedAdmit(room) {
  const { res, leafKeys } = await attest(room);
  expect(res.status).toBe(200);
  await admit(room, "mac", () => ({}));
  const phone = await admit(room, "phone", () => ({ ticket: res.body.ticket }));
  expect(phone.result.ok).toBe(true);
  return { registrationToken: phone.result.registrationToken, leafKeys };
}

describe("android attestation", () => {
  it("a valid chain earns a ticket that admits the phone", async () => {
    await attestedAdmit(freshRoom());
  });

  it("rejects a chain whose intermediate is revoked", async () => {
    const { res } = await attest(freshRoom(), { intermediateSerial: REVOKED_SERIAL });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("attestation rejected");
  });

  it("rejects a chain bound to another origin", async () => {
    const { res } = await attest(freshRoom(), { origin: "https://evil.example" });
    expect(res.status).toBe(403);
  });


  it("rejects a missing certificate chain", async () => {
    const room = freshRoom();
    const ch = await post(room, "/attest/challenge");
    const res = await post(room, "/attest", { format: "android-key", challenge: ch.body.challenge });
    expect(res.status).toBe(400);
  });

  it("rejects an unknown format", async () => {
    const room = freshRoom();
    const ch = await post(room, "/attest/challenge");
    const res = await post(room, "/attest", { format: "tpm", challenge: ch.body.challenge });
    expect(res.status).toBe(400);
  });
});

describe("android /register", () => {
  const VERIFIER = b64(new Uint8Array(32).fill(7));
  const freshChallenge = async (room) => (await post(room, "/attest/challenge")).body.challenge;

  it("registers with a signature from the attested key", async () => {
    const room = freshRoom();
    const { registrationToken, leafKeys } = await attestedAdmit(room);
    const challenge = await freshChallenge(room);
    const res = await post(room, "/register",
      { registrationToken, verifier: VERIFIER, challenge, assertion: await sign(leafKeys, challenge) });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  it("rejects a signature from another key", async () => {
    const room = freshRoom();
    const { registrationToken } = await attestedAdmit(room);
    const challenge = await freshChallenge(room);
    const other = await crypto.subtle.generateKey(ALG, false, ["sign", "verify"]);
    const res = await post(room, "/register",
      { registrationToken, verifier: VERIFIER, challenge, assertion: await sign(other, challenge) });
    expect(res.status).toBe(403);
    expect(res.body.error).toContain("assertion rejected");
  });

  it("rejects an App Attest assertion for an Android key", async () => {
    const room = freshRoom();
    const { registrationToken } = await attestedAdmit(room);
    const challenge = await freshChallenge(room);
    // A CBOR App Attest assertion is not an ECDSA signature over the client data hash.
    const assertion = b64(new Uint8Array([0xa2, 0x69, ...utf8("signature"), 0x40, 0x71, ...utf8("authenticatorData"), 0x40]));
    const res = await post(room, "/register", { registrationToken, verifier: VERIFIER, challenge, assertion });
    expect(res.status).toBe(403);
    expect(res.body.error).toContain("assertion rejected");
  });

  it("rejects a signature replayed with its challenge", async () => {
    const room = freshRoom();
    const { registrationToken, leafKeys } = await attestedAdmit(room);
    const challenge = await freshChallenge(room);
    const assertion = await sign(leafKeys, challenge);
    expect((await post(room, "/register", { registrationToken, verifier: VERIFIER, challenge, assertion })).status)
      .toBe(200);
    const replay = await post(room, "/register", { registrationToken, verifier: VERIFIER, challenge, assertion });
    expect(replay.status).toBe(403);
  });
});
