// An attested relay with no Android settings says so to a request naming only
// the format, so a phone can tell it takes no Android pairings without
// attesting a key first.

import { describe, it, expect } from "vitest";
import { SELF, freshRoom, installRelay } from "./helpers.js";

installRelay({ ATTEST_REQUIRED: "true", APP_ID: "TEAMID12.com.example.app", APPATTEST_ENV: "production" });

describe("a relay without Android attestation settings", () => {
  it("answers a format-only /attest with “android attestation not configured”", async () => {
    const res = await SELF.fetch("https://relay.example/attest", {
      method: "POST",
      headers: { "x-relay-room": freshRoom(), "content-type": "application/json" },
      body: JSON.stringify({ format: "android-key" }),
    });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("android attestation not configured");
  });
});
