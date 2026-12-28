// Run with: node --test test/
// Glooko and davenn.com are both faked; record shapes follow the contracts in
// nightscout-connect's Glooko tests and docs.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.GLOOKO_EMAIL = "parent@example.com";
process.env.GLOOKO_PASSWORD = "not-a-real-password";
process.env.GLOOKO_TIMEZONE = "America/Chicago";
process.env.BG_INGEST_URL = "https://store.test/api.php?action=bg_ingest";
process.env.BG_INGEST_SECRET = "secret";

let n = 0;
const fresh = () => import(`../lib/pumpSync.js?case=${++n}`);

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

// A tiny Glooko + davenn.com. Returns the fake and its call log.
function fakeWorld({ signIn = "ok", boluses, expireOnce = false, graph, dayTotals } = {}) {
  const dayRequests = [];
  const ingests = [];
  const calls = [];
  const cursors = {};
  let expired = expireOnce;
  const bolusPages = boluses ?? [
    {
      normalBoluses: [
        { guid: "b1", pumpTimestamp: "2026-11-23T12:10:00.000Z", insulinDelivered: 3.5, carbsInput: 45 },
        { guid: "b2", pumpTimestamp: "2026-11-23T15:00:00.000Z", insulinDelivered: 1.2, carbsInput: 0 },
      ],
      lastPage: false,
      lastUpdatedAt: "2026-11-23T16:00:00.000Z",
      lastGuid: "b2",
    },
    {
      normalBoluses: [
        { guid: "b3", pumpTimestamp: "2026-11-23T18:30:00.000Z", insulinDelivered: 0, carbsInput: 15 },
        { guid: "b4", pumpTimestamp: "2026-11-23T19:00:00.000Z", insulinDelivered: 2, softDeleted: true },
      ],
      lastPage: true,
      lastUpdatedAt: "2026-11-23T20:00:00.000Z",
      lastGuid: "b4",
    },
  ];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method || "GET";
    calls.push(`${method} ${url.pathname}${url.searchParams.get("action") ? "?" + url.searchParams.get("action") : ""}`);

    if (url.host === "store.test") {
      const body = JSON.parse(init.body);
      assert.equal(init.headers["X-Admin-Secret"], "secret");
      ingests.push(body);
      Object.assign(cursors, Object.fromEntries(Object.entries(body.cursors || {})));
      return json({ success: true, stored: body.records.length, skipped: 0, cursors });
    }

    if (url.pathname === "/api/v2/users/sign_in") {
      if (signIn === "rejected") return json({ error: "bad" }, 401);
      if (signIn === "two-factor") return json({ twoFaRequired: true }, 200, { "Set-Cookie": "_logbook-web_session=s1; path=/" });
      return json({ userLogin: { glookoCode: "patient-1" } }, 200, { "Set-Cookie": "_logbook-web_session=s1; path=/; HttpOnly" });
    }

    assert.match(init.headers.Cookie, /_logbook-web_session=s1/);
    if (expired) {
      expired = false;
      return json({ error: "expired" }, 401);
    }

    if (url.pathname === "/api/v2/pumps/normal_boluses") {
      const page = url.searchParams.get("lastGuid") === "b2" ? 1 : 0;
      return json(bolusPages[page]);
    }
    if (url.pathname === "/api/v2/pumps/scheduled_basals") {
      return json({ scheduledBasals: [{ guid: "s1", pumpTimestamp: "2026-11-23T00:00:00.000Z", rate: 0.85, duration: 3600 }], lastPage: true, lastUpdatedAt: "2026-11-23T01:00:00.000Z", lastGuid: "s1" });
    }
    if (url.pathname === "/api/v2/pumps/events") {
      return json({ events: [{ guid: "e1", pumpTimestamp: "2026-11-22T07:00:00.000Z", type: "pod_activated" }], lastPage: true, lastUpdatedAt: "2026-11-22T08:00:00.000Z", lastGuid: "e1" });
    }
    if (url.pathname === "/api/v2/pumps/alarms") {
      return json({ alarms: [{ guid: "a1", pump_timestamp: "2026-11-22T09:00:00.000Z", value: "occlusion" }], lastPage: true, lastUpdatedAt: "2026-11-22T10:00:00.000Z", lastGuid: "a1" });
    }
    if (url.pathname === "/api/v2/foods") return json({ error: "nope" }, 404);
    if (url.pathname === "/api/v3/graph/data") {
      assert.equal(url.searchParams.get("patient"), "patient-1");
      if (url.searchParams.getAll("series[]").includes("totalInsulinPerDay")) {
        dayRequests.push([url.searchParams.get("startDate"), url.searchParams.get("endDate")]);
        if (dayTotals === "fail") return json({ error: "no" }, 500);
        return json({ series: { dailyInsulinTotals: dayTotals ?? {} } });
      }
      return json(graph ?? {
        series: {
          pumpOp5AutomaticMode: [{ timestamp: "2026-11-23T00:00:00.000Z", endTimestamp: "2026-11-23T10:00:00.000Z" }],
          pumpOp5LimitedMode: [{ timestamp: "2026-11-23T10:00:00.000Z", endTimestamp: "2026-11-23T10:40:00.000Z" }],
          basalBarAutomated: [
            { x: 1795435200, y: 0 }, { x: 1795435200, y: 1 }, { x: 1795438800, y: 1 }, { x: 1795438800, y: 0 }, { x: 1795438800, y: null },
          ],
        },
      });
    }
    const prop = { "/api/v2/pumps/temporary_basals": "temporaryBasals", "/api/v2/pumps/suspend_basals": "suspendBasals" }[url.pathname];
    if (prop) return json({ [prop]: [], lastPage: true, lastUpdatedAt: "2026-11-23T00:00:00.000Z", lastGuid: ZERO });
    throw new Error("unexpected request " + url.pathname);
  };
  return { ingests, calls, cursors, dayRequests };
}
const ZERO = "00000000-0000-0000-0000-000000000000";

beforeEach(() => {
  delete process.env.GLOOKO_LOOKBACK_DAYS;
});

test("pump clock times become real UTC, across daylight saving", async () => {
  const { glookoTime, toWallZ } = await fresh();
  assert.equal(glookoTime("2026-11-23T12:10:00.000Z").toISOString(), "2026-11-23T18:10:00.000Z"); // CST
  assert.equal(glookoTime("2026-07-01T12:00:00Z").toISOString(), "2026-07-01T17:00:00.000Z"); // CDT
  assert.equal(glookoTime("2026-07-01T12:00:00+02:00").toISOString(), "2026-07-01T10:00:00.000Z"); // real offset kept
  assert.equal(glookoTime("garbage"), null);
  assert.equal(toWallZ(new Date("2026-11-23T18:10:00.000Z")), "2026-11-23T12:10:00.000Z");
});

test("boluses map to meal, correction and carb-only rows; deleted ones are dropped", async () => {
  const { mapFeed } = await fresh();
  const rows = mapFeed("normal_boluses", [
    { guid: "m", pumpTimestamp: "2026-11-23T12:10:00.000Z", insulinDelivered: 3.5, carbsInput: 45 },
    { guid: "c", pumpTimestamp: "2026-11-23T15:00:00.000Z", insulinDelivered: "1.2", carbsInput: 0 },
    { guid: "k", pumpTimestamp: "2026-11-23T18:30:00.000Z", insulinDelivered: 0, carbsInput: 15 },
    { guid: "d", pumpTimestamp: "2026-11-23T19:00:00.000Z", insulinDelivered: 2, softDeleted: true },
    { guid: "x", pumpTimestamp: "nonsense", insulinDelivered: 2 },
  ]);
  assert.deepEqual(rows.map((r) => [r.kind, r.label, r.units ?? null, r.carbs ?? null]), [
    ["bolus", "meal", 3.5, 45],
    ["bolus", "correction", 1.2, null],
    ["carbs", "pump", null, 15],
  ]);
  assert.equal(rows[0].source_id, "glooko:normal_boluses:m");
  assert.equal(rows[0].start_at, "2026-11-23T18:10:00.000Z");
  assert.equal(rows[0].raw.guid, "m");
});

test("basal segments get an end from their duration; suspends are rate 0", async () => {
  const { mapFeed } = await fresh();
  const [b] = mapFeed("scheduled_basals", [{ guid: "s", pumpTimestamp: "2026-11-23T00:00:00.000Z", rate: 0.85, duration: 3600 }]);
  assert.deepEqual([b.kind, b.rate, b.start_at, b.end_at], ["basal", 0.85, "2026-11-23T06:00:00.000Z", "2026-11-23T07:00:00.000Z"]);
  const [s] = mapFeed("suspend_basals", [{ guid: "z", pumpTimestamp: "2026-11-23T00:00:00.000Z", duration: 600 }]);
  assert.deepEqual([s.kind, s.rate], ["suspend", 0]);
});

test("mode rows and delivery rectangles become intervals; an unknown shape is left alone", async () => {
  const { mapModes } = await fresh();
  const out = mapModes({
    series: {
      pumpOp5AutomaticMode: [{ timestamp: "2026-11-23T00:00:00.000Z", endTimestamp: "2026-11-23T10:00:00.000Z" }],
      basalBarAutomatedSuspend: [
        { x: 1795435200, y: 0 }, { x: 1795435200, y: 1 }, { x: 1795436100, y: 1 }, { x: 1795436100, y: 0 }, { x: 1795436100, y: null },
      ],
      basalBarAutomatedMax: [{ x: 1, y: 0 }, { x: 1, y: 1 }], // not five points: ignored
    },
  });
  assert.deepEqual(out.map((r) => [r.kind, r.label]), [["mode", "automatic"], ["delivery", "paused"]]);
  assert.equal(out[0].start_at, "2026-11-23T06:00:00.000Z");
  assert.equal(new Date(out[1].end_at) - new Date(out[1].start_at), 15 * 60000);
});

test("a full sync pages each feed, stores rows with their cursors, and replaces the mode window", async () => {
  const world = fakeWorld();
  const { syncPump } = await fresh();
  const r = await syncPump({ now: new Date("2026-11-24T17:00:00Z") });

  assert.equal(r.feeds.normal_boluses.pages, 2);
  assert.equal(r.feeds.normal_boluses.stored, 3);
  assert.deepEqual(r.feeds.foods, { unavailable: 404 });
  assert.ok(r.feeds.normal_boluses.fields.includes("insulinDelivered"));
  assert.equal(r.modes.intervals, 3);

  // First call asks for saved cursors; the bolus batch carries its cursor.
  assert.deepEqual(world.ingests[0], { records: [] });
  const bolusBatch = world.ingests.find((b) => b.cursors?.normal_boluses);
  assert.deepEqual(bolusBatch.cursors.normal_boluses, { last_updated_at: "2026-11-23T20:00:00.000Z", last_guid: "b4" });
  assert.equal(bolusBatch.records.length, 3);

  const modeBatch = world.ingests.find((b) => b.replace);
  assert.deepEqual(modeBatch.replace.kinds, ["mode", "delivery"]);
  assert.equal(modeBatch.replace.from, "2026-11-22T06:00:00.000Z"); // local midnight two days back
  assert.ok(!JSON.stringify(r).includes("3.5"), "status carries no medical values");
});

test("a second sync resumes from the stored cursors", async () => {
  const world = fakeWorld();
  const { syncPump } = await fresh();
  await syncPump({ now: new Date("2026-11-24T17:00:00Z") });
  world.calls.length = 0;
  const seen = [];
  const inner = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const u = new URL(String(input));
    if (u.pathname === "/api/v2/pumps/normal_boluses") seen.push(u.searchParams.get("lastGuid"));
    return inner(input, init);
  };
  await syncPump({ now: new Date("2026-11-24T17:30:00Z") });
  assert.equal(seen[0], "b4");
});

test("an expired session signs in again once", async () => {
  const world = fakeWorld({ expireOnce: true });
  const { syncPump } = await fresh();
  await syncPump({ now: new Date("2026-11-24T17:00:00Z") });
  assert.equal(world.calls.filter((c) => c.endsWith("/sign_in")).length, 2);
});

test("a rejected password stops the sync for good and is never retried", async () => {
  const world = fakeWorld({ signIn: "rejected" });
  const { syncPump, getLastPumpResult } = await fresh();
  await assert.rejects(syncPump(), /rejected the sign-in \(401\)/);
  const again = await syncPump();
  assert.equal(again.skipped, true);
  assert.equal(world.calls.filter((c) => c.endsWith("/sign_in")).length, 1);
  assert.match(getLastPumpResult().stopped, /GLOOKO_PASSWORD/);
});

test("two-factor sign-in stops the sync rather than working around it", async () => {
  fakeWorld({ signIn: "two-factor" });
  const { syncPump } = await fresh();
  await assert.rejects(syncPump(), /two-factor/);
});

test("paging that stops moving is an error, not a loop", async () => {
  const stuck = { normalBoluses: [{ guid: "s" }], lastPage: false, lastUpdatedAt: "2026-11-23T16:00:00.000Z", lastGuid: "same" };
  fakeWorld({ boluses: [stuck, stuck] });
  const { readFeed, FEEDS } = await import("../lib/glooko.js");
  const session = { cookie: "_logbook-web_session=s1", patient: "patient-1" };
  const feed = FEEDS.find((f) => f.key === "normal_boluses");
  await assert.rejects(readFeed(session, feed, { last_updated_at: "2026-11-23T16:00:00.000Z", last_guid: "same" }), /stopped moving/);
});

// Midday UTC of the day the figure belongs to, as Glooko keys them.
const DAYS = {
  1795435200: { basalUnitsPerDay: 18.4, bolusUnitsPerDay: 30.1, totalInsulinPerDay: 48.5 },
  1795348800: { basalUnitsPerDay: "20.05", bolusUnitsPerDay: 25, totalInsulinPerDay: 45.05 },
};

test("daily totals are read for the whole lookback once, then the last few days", async () => {
  const world = fakeWorld({ dayTotals: DAYS });
  const { syncPump } = await fresh();
  await syncPump({ now: new Date("2026-11-23T21:00:00.000Z") });
  assert.equal(world.dayRequests.length, 3); // 90 days, 30 at a time
  assert.ok(world.dayRequests[0][0].startsWith("2026-08-25"));
  for (let i = 1; i < 3; i++) {
    assert.equal(Date.parse(world.dayRequests[i][0]) - Date.parse(world.dayRequests[i - 1][1]), 1);
  }
  const rows = world.ingests.flatMap((b) => b.records).filter((r) => r.kind.startsWith("day_"));
  const basal = rows.find((r) => r.source_id === "glooko:day_basal:2026-11-23");
  assert.equal(basal.units, 18.4);
  assert.equal(basal.start_at, "2026-11-23T06:00:00.000Z"); // local midnight, Central
  assert.equal(rows.find((r) => r.source_id === "glooko:day_basal:2026-11-22").units, 20.05);

  world.dayRequests.length = 0;
  await syncPump({ now: new Date("2026-11-23T21:30:00.000Z") });
  assert.equal(world.dayRequests.length, 1);
  assert.ok(world.dayRequests[0][0].startsWith("2026-11-20"));
});

test("trouble with daily totals does not fail the sync, and is tried in full again", async () => {
  const world = fakeWorld({ dayTotals: "fail" });
  const { syncPump } = await fresh();
  const r = await syncPump({ now: new Date("2026-11-23T21:00:00.000Z") });
  assert.match(r.dayTotals.error, /500/);
  assert.equal(r.modes.intervals, 3);
  assert.ok(!world.ingests.some((b) => b.cursors?.day_totals));
});
