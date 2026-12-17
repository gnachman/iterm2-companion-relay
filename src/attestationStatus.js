// Google's revocation list for Android attestation certificates. Leaked
// factory attestation keys are the known way to fake an attestation, and this
// list is how Google retires them, so the Android verifier refuses a chain
// containing any listed serial. The list is public JSON:
//   { "entries": { "<serial hex>": { "status": "REVOKED", "reason": ... } } }
// It is cached for as long as its Cache-Control max-age allows. When a refresh
// fails, the last good copy keeps serving for up to MAX_STALE_MS; past that,
// and before any copy was ever fetched, verification fails closed.

import { normalizeSerial } from "./androidattest.js";

export const STATUS_URL = "https://android.googleapis.com/attestation/status";
const DEFAULT_MAX_AGE_MS = 60 * 60 * 1000;
const MAX_STALE_MS = 7 * 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;
const RETRY_AFTER_FAILURE_MS = 5 * 60 * 1000;
// With no copy fit to serve (none yet, or one too stale), a failure fails every
// attest fast for this long instead of making each one wait on Google again.
const FAIL_FAST_MS = 30 * 1000;
// Never refetch more often than this, whatever max-age says.
const MIN_MAX_AGE_MS = 60 * 1000;

export class RevocationListUnavailable extends Error {}

export function createRevocationList({ url = STATUS_URL, fetchImpl = fetch, clock = Date.now } = {}) {
  let cached = null;      // { serials: Set, fetchedAt, expiresAt }
  let inFlight = null;
  let lastFailure = null;   // { at, message } since the last good fetch

  async function refresh() {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`status list HTTP ${response.status}`);
    const body = await response.json();
    if (!body || typeof body.entries !== "object" || body.entries === null) {
      throw new Error("status list has no entries");
    }
    const serials = new Set();
    for (const [serial, entry] of Object.entries(body.entries)) {
      // SUSPENDED entries are as untrustworthy as REVOKED ones while they last.
      if (entry && (entry.status === "REVOKED" || entry.status === "SUSPENDED")) serials.add(normalizeSerial(serial));
    }
    const now = clock();
    cached = { serials, fetchedAt: now, expiresAt: now + maxAge(response.headers.get("cache-control")) };
  }

  return {
    // The revoked serials, refreshing first when the cached copy has expired.
    async revokedSerials() {
      if (!cached || clock() >= cached.expiresAt) {
        const usable = cached && clock() - cached.fetchedAt <= MAX_STALE_MS;
        if (!usable && lastFailure && clock() - lastFailure.at < FAIL_FAST_MS) {
          throw new RevocationListUnavailable(`attestation status list unavailable: ${lastFailure.message}`);
        }
        inFlight ??= refresh().then(
          () => { lastFailure = null; },
          (e) => { lastFailure = { at: clock(), message: e.message }; throw e; },
        ).finally(() => { inFlight = null; });
        try {
          await inFlight;
        } catch (e) {
          if (!cached || clock() - cached.fetchedAt > MAX_STALE_MS) {
            throw new RevocationListUnavailable(`attestation status list unavailable: ${e.message}`);
          }
          // Keep serving the last good copy, and wait a little before asking Google again.
          // Never past the stale limit, though.
          cached.expiresAt = Math.min(clock() + RETRY_AFTER_FAILURE_MS, cached.fetchedAt + MAX_STALE_MS + 1);
        }
      }
      return cached.serials;
    },
  };
}

function maxAge(cacheControl) {
  const match = /max-age=(\d+)/i.exec(cacheControl ?? "");
  return match ? Math.max(Number(match[1]) * 1000, MIN_MAX_AGE_MS) : DEFAULT_MAX_AGE_MS;
}

export const _internals = { MAX_STALE_MS, DEFAULT_MAX_AGE_MS, RETRY_AFTER_FAILURE_MS, FAIL_FAST_MS, MIN_MAX_AGE_MS };
