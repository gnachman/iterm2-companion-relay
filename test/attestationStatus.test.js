// The revocation list cache: it honours max-age, serves the last good copy
// through an outage for a bounded time, and fails closed without one.

import { describe, it, expect } from "vitest";
import { createRevocationList, RevocationListUnavailable, _internals } from "../src/attestationStatus.js";

function response(entries, { status = 200, cacheControl = "public, max-age=60" } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => (name.toLowerCase() === "cache-control" ? cacheControl : null) },
    json: async () => ({ entries }),
  };
}

function harness(replies) {
  let now = 1_000_000;
  let calls = 0;
  const list = createRevocationList({
    clock: () => now,
    fetchImpl: async () => {
      const reply = replies[Math.min(calls++, replies.length - 1)];
      if (reply instanceof Error) throw reply;
      return reply;
    },
  });
  return { list, advance: (ms) => { now += ms; }, calls: () => calls };
}

describe("attestation status list", () => {
  it("collects revoked and suspended serials, normalized", async () => {
    const { list } = harness([response({
      "00ABC": { status: "REVOKED", reason: "KEY_COMPROMISE" },
      "def": { status: "SUSPENDED" },
      "123": { status: "SOMETHING_ELSE" },
    })]);
    expect([...(await list.revokedSerials())].sort()).toEqual(["abc", "def"]);
  });

  it("refetches only after max-age", async () => {
    const h = harness([response({ a: { status: "REVOKED" } }), response({ b: { status: "REVOKED" } })]);
    expect(await h.list.revokedSerials()).toEqual(new Set(["a"]));
    h.advance(59_000);
    expect(await h.list.revokedSerials()).toEqual(new Set(["a"]));
    expect(h.calls()).toBe(1);
    h.advance(2_000);
    expect(await h.list.revokedSerials()).toEqual(new Set(["b"]));
  });

  it("keeps serving the last good copy through an outage, then fails closed", async () => {
    const h = harness([response({ a: { status: "REVOKED" } }), new Error("network down")]);
    await h.list.revokedSerials();
    h.advance(61_000);
    expect(await h.list.revokedSerials()).toEqual(new Set(["a"]));
    // A failure waits before trying Google again.
    const calls = h.calls();
    await h.list.revokedSerials();
    expect(h.calls()).toBe(calls);
    h.advance(_internals.MAX_STALE_MS);
    await expect(h.list.revokedSerials()).rejects.toBeInstanceOf(RevocationListUnavailable);
  });

  it("fails closed before it ever has a copy, and fast for a while after a failure", async () => {
    const h = harness([response({}, { status: 503 }), response({ a: { status: "REVOKED" } })]);
    await expect(h.list.revokedSerials()).rejects.toBeInstanceOf(RevocationListUnavailable);
    await expect(h.list.revokedSerials()).rejects.toBeInstanceOf(RevocationListUnavailable);
    expect(h.calls()).toBe(1);
    h.advance(_internals.FAIL_FAST_MS);
    expect(await h.list.revokedSerials()).toEqual(new Set(["a"]));
  });

  it("never serves a copy past the stale limit, even mid-retry-wait", async () => {
    const h = harness([response({ a: { status: "REVOKED" } }), new Error("network down")]);
    await h.list.revokedSerials();
    h.advance(_internals.MAX_STALE_MS - 1000);
    expect(await h.list.revokedSerials()).toEqual(new Set(["a"]));
    h.advance(2000);
    await expect(h.list.revokedSerials()).rejects.toBeInstanceOf(RevocationListUnavailable);
  });

  it("fails fast after a failure once its copy is too stale to serve", async () => {
    const h = harness([response({ a: { status: "REVOKED" } }), new Error("network down")]);
    await h.list.revokedSerials();
    h.advance(_internals.MAX_STALE_MS + 1);
    await expect(h.list.revokedSerials()).rejects.toBeInstanceOf(RevocationListUnavailable);
    const calls = h.calls();
    await expect(h.list.revokedSerials()).rejects.toBeInstanceOf(RevocationListUnavailable);
    expect(h.calls()).toBe(calls);
  });

  it("refetches no more often than once a minute, whatever max-age says", async () => {
    const h = harness([response({ a: { status: "REVOKED" } }, { cacheControl: "max-age=0" })]);
    await h.list.revokedSerials();
    h.advance(_internals.MIN_MAX_AGE_MS - 1);
    await h.list.revokedSerials();
    expect(h.calls()).toBe(1);
  });
});
