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

test("readings are held for davenn.com to pull when the push is answered with a page", async () => {
  fakeWorld(() => new Response("<!DOCTYPE html><html><script>setTimeout(function(){},1)</script></html>", {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  }));
  const { syncGlucose, readingsSince, getLastSyncResult } = await fresh();
  // Cold start included: the empty push that asks what's stored fails too,
  // and Dexcom is still read.
  await assert.rejects(syncGlucose(), /without a stored count/);
  assert.equal(getLastSyncResult().held_for_pull, 2);

  const all = readingsSince(null);
  assert.equal(all.length, 2);
  assert.equal(all[1].mgdl, 125);
  assert.ok(Date.parse(all[0].at) < Date.parse(all[1].at));

  // Only what's newer than what davenn.com says it holds.
  const newer = readingsSince(new Date(Date.now() - 2 * 60000));
  assert.deepEqual(newer.map((r) => r.mgdl), [125]);
});

test("a pull's since sizes the next Dexcom window like a push's answer would", async () => {
  const asked = [];
  const now = Date.now();
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.hostname === "share2.dexcom.com") {
      if (url.pathname.endsWith("AuthenticatePublisherAccount")) return json("account-id");
      if (url.pathname.endsWith("LoginPublisherAccountById")) return json("session-id");
      asked.push(Number(url.searchParams.get("minutes")));
      return json([{ WT: `Date(${now})`, Value: 110, Trend: "Flat" }]);
    }
    return new Response("<html></html>", { status: 200, headers: { "Content-Type": "text/html" } });
  };
  const { syncGlucose, readingsSince } = await fresh();
  await assert.rejects(syncGlucose());
  readingsSince(new Date(now - 5 * 60000));
  await assert.rejects(syncGlucose());
  assert.ok(asked[0] >= 14 * 60 - 1, `first window ${asked[0]}`);
  assert.ok(asked[1] <= 20, `second window ${asked[1]}`);
});
