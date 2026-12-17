// Android attestation when Google's revocation list can't be fetched: a chain
// that verifies gets 503 "attestation unavailable", so the phone tries again
// later instead of concluding the relay refuses it.

import { describe, it, expect } from "vitest";
import { SELF, freshRoom, canonicalEncode, ORIGIN, installRelay } from "./helpers.js";
import { PACKAGE, DIGEST, buildChain, sha256, utf8 } from "./fixtures/androidChain.js";

const ROOT = await buildChain({ clientDataHash: new Uint8Array(32) });

installRelay({
  ATTEST_REQUIRED: "true",
  APP_ID: "TEAMID12.com.example.app",
  APPATTEST_ENV: "production",
  ANDROID_PACKAGE: PACKAGE,
  ANDROID_CERT_DIGESTS: DIGEST,
  ANDROID_ATTEST_ENV: "development",
  ANDROID_ATTEST_EXTRA_ROOTS_PEM: ROOT.rootPem,
  // Nothing listens here: the revocation list is unavailable.
  ANDROID_ATTEST_STATUS_URL: "http://127.0.0.1:9/status",
});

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

async function attest(room) {
  const ch = await post(room, "/attest/challenge");
  const clientDataHash = await sha256(canonicalEncode("iterm2-relay-attest", [b64ToBytes(ch.body.challenge), utf8(ORIGIN)]));
  const built = await buildChain({ root: ROOT, clientDataHash });
  return post(room, "/attest", { format: "android-key", challenge: ch.body.challenge, certificateChain: built.chain.map(b64) });
}

describe("android attestation without a revocation list", () => {
  it("answers 503 for a chain that otherwise verifies", async () => {
    const res = await attest(freshRoom());
    expect(res.status).toBe(503);
    expect(res.body.error).toBe("attestation unavailable");
  });
});
