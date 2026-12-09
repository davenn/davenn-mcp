// Run with: node --test test/
// Dexcom Share and davenn.com are both faked.
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.DEXCOM_USERNAME = "parent@example.com";
process.env.DEXCOM_PASSWORD = "not-a-real-password";
process.env.BG_INGEST_URL = "https://store.test/api.php?action=bg_ingest";
process.env.BG_INGEST_SECRET = "secret";

let n = 0;
const fresh = () => import(`../lib/glucoseSync.js?case=${++n}`);

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

// Dexcom answers with two readings; davenn.com answers with whatever `store` gives.
function fakeWorld(store) {
  const now = Date.now();
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.hostname === "share2.dexcom.com") {
      if (url.pathname.endsWith("AuthenticatePublisherAccount")) return json("account-id");
      if (url.pathname.endsWith("LoginPublisherAccountById")) return json("session-id");
      return json([
        { WT: `Date(${now - 5 * 60000})`, Value: 120, Trend: "Flat" },
        { WT: `Date(${now})`, Value: 125, Trend: "FortyFiveUp" },
      ]);
    }
    if (url.hostname === "store.test") return store(JSON.parse(init.body));
    throw new Error(`unexpected request to ${url}`);
  };
}

test("a normal ingest reports what was stored", async () => {
  fakeWorld((body) => json({ success: true, stored: body.readings.length, skipped: 0, latest_stored: new Date().toISOString() }));
  const { syncGlucose } = await fresh();
  const r = await syncGlucose();
  assert.equal(r.sent, 2);
  assert.equal(r.stored, 2);
});

test("a 200 that is not bg_ingest's JSON is a failure, not a success", async () => {
  fakeWorld(() => new Response("<!DOCTYPE html><html><body>Fatal error: table is full</body></html>", {
    status: 200,
    headers: { "Content-Type": "text/html" },
  }));
  const { syncGlucose, getLastSyncResult } = await fresh();
  await assert.rejects(syncGlucose(), /Ingest answered 200 without a stored count \(text\/html\): <!DOCTYPE html>.*table is full/);
  assert.match(getLastSyncResult().error, /without a stored count/);
});

test("JSON without a stored count is a failure too", async () => {
  fakeWorld(() => json({ ok: true }));
  const { syncGlucose } = await fresh();
  await assert.rejects(syncGlucose(), /without a stored count/);
});
