import { createHash } from "node:crypto";
import {
  FEEDS,
  MODE_SERIES,
  DELIVERY_SERIES,
  ZERO_GUID,
  GlookoError,
  signIn,
  readFeed,
  readModes,
  readDayTotals,
} from "./glooko.js";

// Omnipod 5 pump history, read from Glooko and stored on davenn.com beside the
// Dexcom readings, so insulin and carbs can be matched to the glucose curve.
//
// Glooko gets the pump's data roughly hourly and trails it by up to about an
// hour, so polling faster than every half hour gains nothing. Where each feed
// was read up to is kept on davenn.com: this host sleeps and restarts, and a
// restart should resume, not re-read months.
//
// Settings (Render environment):
//   GLOOKO_EMAIL, GLOOKO_PASSWORD  the Glooko account Levi's Omnipod 5 uploads to. Required.
//   GLOOKO_REGION                  us (default), eu, ca or de-fr.
//   GLOOKO_TIMEZONE                the pump's clock, default America/Chicago.
//   GLOOKO_LOOKBACK_DAYS           history read on the very first sync, default 90 (max 180).
//   PUMP_POLL_MINUTES              default 30, minimum 10.
// It reuses BG_INGEST_URL and BG_INGEST_SECRET from the glucose poller.

const DEFAULT_POLL_MINUTES = 30;
const DEFAULT_LOOKBACK_DAYS = 90;
const MODE_WINDOW_DAYS = 2;
const BATCH = 400;
const SESSION_TTL_MS = 20 * 60 * 1000;

let inFlight = false;
let lastResult = null;
let lastStarted = 0;
let session = null; // { cookie, patient, at }
let stoppedFor = null; // set by a fatal error; a person has to fix it

export function getLastPumpResult() {
  return { ...lastResult, stopped: stoppedFor };
}

export function pumpConfigured() {
  return !!(process.env.GLOOKO_EMAIL && process.env.GLOOKO_PASSWORD && process.env.BG_INGEST_URL && process.env.BG_INGEST_SECRET);
}

function timezone() {
  return process.env.GLOOKO_TIMEZONE || "America/Chicago";
}

// ── time ────────────────────────────────────────────────────────────────────
// Glooko writes pump times as the pump's local clock with a Z on the end, as if
// they were UTC. They are not. An explicit offset (+05:00) is real and kept.

function offsetMs(instant, tz) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant);
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

// Wall-clock milliseconds (local time written as UTC) to the real instant.
export function wallToUtc(wallMs, tz = timezone()) {
  let guess = new Date(wallMs - offsetMs(new Date(wallMs), tz));
  const settled = offsetMs(guess, tz);
  guess = new Date(wallMs - settled);
  return guess;
}

export function glookoTime(value, tz = timezone()) {
  if (typeof value !== "string" || !value) return null;
  if (/[+-]\d{2}:?\d{2}$/.test(value)) {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const wall = Date.parse(value.endsWith("Z") ? value : value + "Z");
  return Number.isFinite(wall) ? wallToUtc(wall, tz) : null;
}

// The reverse, for the dates the graph endpoint is asked for.
export function toWallZ(instant, tz = timezone()) {
  return new Date(instant.getTime() + offsetMs(instant, tz)).toISOString();
}

// ── mapping ─────────────────────────────────────────────────────────────────

const num = (v) => (v === null || v === undefined || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const live = (row) => row && !row.softDeleted && !row.soft_deleted && !row.duplicate;
const iso = (d) => (d ? d.toISOString() : null);

function sourceId(feed, row) {
  if (row.guid) return `glooko:${feed}:${row.guid}`;
  // No guid: fall back to a hash of the record so a re-send still matches.
  return `glooko:${feed}:h${createHash("sha256").update(JSON.stringify(row)).digest("hex").slice(0, 32)}`;
}

function rowTime(row) {
  return glookoTime(row.pumpTimestamp || row.pump_timestamp || row.timestamp || row.displayTime || row.eventTime);
}

export function mapFeed(feedKey, rows) {
  const out = [];
  for (const row of rows) {
    if (!live(row)) continue;
    const at = rowTime(row);
    if (!at) continue;
    const base = { source_id: sourceId(feedKey, row), start_at: iso(at), raw: row };

    if (feedKey === "normal_boluses") {
      const units = num(row.insulinDelivered);
      const carbs = num(row.carbsInput);
      if (units > 0) out.push({ ...base, kind: "bolus", units, carbs: carbs > 0 ? carbs : null, label: carbs > 0 ? "meal" : "correction" });
      else if (carbs > 0) out.push({ ...base, kind: "carbs", carbs, label: "pump" });
    } else if (feedKey === "scheduled_basals" || feedKey === "temporary_basals" || feedKey === "suspend_basals") {
      const seconds = num(row.duration);
      const rate = feedKey === "suspend_basals" ? 0 : num(row.rate);
      if (rate === null || rate < 0) continue;
      const kind = feedKey === "scheduled_basals" ? "basal" : feedKey === "temporary_basals" ? "temp_basal" : "suspend";
      const end = seconds > 0 ? new Date(at.getTime() + seconds * 1000) : null;
      out.push({ ...base, kind, rate, end_at: iso(end) });
    } else if (feedKey === "pump_events") {
      out.push({ ...base, kind: "event", label: String(row.type || "event") });
    } else if (feedKey === "pump_alarms") {
      if (!row.value) continue;
      out.push({ ...base, kind: "alarm", label: String(row.value) });
    } else if (feedKey === "foods") {
      const carbs = num(row.carbs) > 0 ? num(row.carbs) : num(row.carbohydrateGrams);
      if (carbs > 0) out.push({ ...base, kind: "carbs", carbs, label: "food" });
    }
  }
  return out;
}

// Mode rows carry start and end stamps. Delivery bars are drawn as rectangles,
// five points each — (start,0) (start,1) (end,1) (end,0) (end,null) — with x in
// wall-clock seconds; y is drawing height, never a dose.
export function mapModes(graph) {
  const series = graph?.series || {};
  const out = [];
  for (const [name, state] of Object.entries(MODE_SERIES)) {
    for (const row of Array.isArray(series[name]) ? series[name] : []) {
      const start = glookoTime(row.timestamp);
      const end = glookoTime(row.endTimestamp);
      if (!start || !end || end <= start) continue;
      out.push({ source_id: `glooko:mode:${state}:${iso(start)}`, kind: "mode", label: state, start_at: iso(start), end_at: iso(end), raw: row });
    }
  }
  for (const [name, state] of Object.entries(DELIVERY_SERIES)) {
    const pts = Array.isArray(series[name]) ? series[name] : [];
    if (pts.length % 5) continue; // not the shape we know; leave it rather than guess
    for (let i = 0; i < pts.length; i += 5) {
      const [a, , c] = pts.slice(i, i + 5);
      if (!a || !c || !Number.isFinite(a.x) || !Number.isFinite(c.x) || c.x <= a.x) continue;
      const start = wallToUtc(a.x * 1000);
      const end = wallToUtc(c.x * 1000);
      out.push({ source_id: `glooko:delivery:${state}:${iso(start)}`, kind: "delivery", label: state, start_at: iso(start), end_at: iso(end) });
    }
  }
  return out;
}

// Daily totals are keyed by an epoch at midday, UTC, of the day they describe,
// so the key's UTC date is the calendar day. Stored at that day's local midnight
// as two records, so a day corrected later replaces itself.
export function mapDayTotals(graph) {
  const block = graph?.series?.dailyInsulinTotals;
  if (!block || typeof block !== "object") return [];
  const out = [];
  for (const [key, row] of Object.entries(block)) {
    const seconds = Number(key);
    if (!Number.isFinite(seconds) || seconds <= 0 || !row) continue;
    const day = new Date(seconds * 1000).toISOString().slice(0, 10);
    const start = wallToUtc(Date.parse(`${day}T00:00:00.000Z`));
    const basal = num(row.basalUnitsPerDay);
    const bolus = num(row.bolusUnitsPerDay);
    if (basal !== null && basal >= 0) out.push({ source_id: `glooko:day_basal:${day}`, kind: "day_basal", label: day, start_at: iso(start), units: basal });
    if (bolus !== null && bolus >= 0) out.push({ source_id: `glooko:day_bolus:${day}`, kind: "day_bolus", label: day, start_at: iso(start), units: bolus });
  }
  return out;
}

// ── storage ─────────────────────────────────────────────────────────────────

function ingestUrl() {
  // Same api.php the Dexcom readings go to, different action.
  const url = new URL(process.env.BG_INGEST_URL);
  url.searchParams.set("action", "bg_pump_ingest");
  return url;
}

async function ingest(body) {
  const res = await fetch(ingestUrl(), {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Admin-Secret": process.env.BG_INGEST_SECRET },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Pump ingest returned ${res.status}.`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Pump ingest did not return JSON.");
  }
}

// Sends records in batches; the feed's cursor rides on the last batch, so it is
// only saved once everything before it is stored.
async function store(records, extra = {}) {
  let stored = 0;
  let skipped = 0;
  for (let i = 0; i < Math.max(records.length, 1); i += BATCH) {
    const last = i + BATCH >= records.length;
    const body = await ingest({ records: records.slice(i, i + BATCH), ...(last ? extra : {}) });
    stored += body.stored || 0;
    skipped += body.skipped || 0;
  }
  return { stored, skipped };
}

// ── sync ────────────────────────────────────────────────────────────────────

async function getSession(fresh = false) {
  if (!fresh && session && Date.now() - session.at < SESSION_TTL_MS) return session;
  session = { ...(await signIn()), at: Date.now() };
  return session;
}

// Runs fn with a session, signing in again once if Glooko says the session
// has expired. A second 401 means something else is wrong; stop.
async function withSession(fn) {
  try {
    return await fn(await getSession());
  } catch (err) {
    if (err instanceof GlookoError && err.status === 401 && !err.fatal) {
      return fn(await getSession(true));
    }
    throw err;
  }
}

export async function syncPump({ now = new Date() } = {}) {
  if (inFlight) return { skipped: true, reason: "a pump sync is already running" };
  if (stoppedFor) return { skipped: true, reason: stoppedFor };
  if (!pumpConfigured()) return { skipped: true, reason: "Glooko sync is not configured" };
  inFlight = true;
  lastStarted = Date.now();

  const result = { at: now.toISOString(), feeds: {}, modes: null };
  try {
    const { cursors = {} } = await ingest({ records: [] });
    const lookback = Math.min(Math.max(Number(process.env.GLOOKO_LOOKBACK_DAYS) || DEFAULT_LOOKBACK_DAYS, 1), 180);
    const floor = new Date(now.getTime() - lookback * 86400000).toISOString();

    for (const feed of FEEDS) {
      const from = cursors[feed.key] || { last_updated_at: floor, last_guid: ZERO_GUID };
      try {
        const { rows, cursor, pages } = await withSession((s) => readFeed(s, feed, from));
        const records = mapFeed(feed.key, rows);
        const saved = await store(records, { cursors: { [feed.key]: cursor } });
        // Field names, never values: enough to see what Glooko sends for this
        // pump without putting medical data in a status page or a log.
        result.feeds[feed.key] = {
          rows: rows.length,
          stored: saved.stored,
          pages,
          fields: rows[0] ? Object.keys(rows[0]).sort() : [],
        };
      } catch (err) {
        // A feed this account doesn't have is not a failure of the others.
        if (err instanceof GlookoError && (err.status === 404 || err.status === 422)) {
          result.feeds[feed.key] = { unavailable: err.status };
          continue;
        }
        throw err;
      }
    }

    // Modes: redraw the last two days in full, replacing what was stored for
    // that window, because Glooko can split or merge the same intervals.
    const startLocal = new Date(toWallZ(new Date(now.getTime() - MODE_WINDOW_DAYS * 86400000)));
    startLocal.setUTCHours(0, 0, 0, 0);
    const windowStart = wallToUtc(startLocal.getTime());
    try {
      const graph = await withSession((s) => readModes(s, startLocal.toISOString(), toWallZ(now)));
      const records = mapModes(graph);
      const saved = await store(records, {
        replace: { kinds: ["mode", "delivery"], from: windowStart.toISOString(), to: new Date(now.getTime() + 3600000).toISOString() },
      });
      result.modes = { intervals: records.length, stored: saved.stored, series: Object.keys(graph?.series || {}).sort() };
    } catch (err) {
      if (err instanceof GlookoError && (err.status === 404 || err.status === 422)) result.modes = { unavailable: err.status };
      else throw err;
    }

    // Daily totals: the whole lookback once, 30 days at a time, then the last few
    // days, since today's grows and a late upload can still change yesterday's.
    // Last on purpose, so trouble here never costs the records above.
    try {
      const days = cursors.day_totals ? 3 : lookback;
      let count = 0;
      let saved = 0;
      let series = [];
      for (let back = days; back > 0; back -= 30) {
        const from = new Date(toWallZ(new Date(now.getTime() - back * 86400000)));
        from.setUTCHours(0, 0, 0, 0);
        const to = back > 30 ? new Date(from.getTime() + 30 * 86400000 - 1).toISOString() : toWallZ(now);
        const graph = await withSession((s) => readDayTotals(s, from.toISOString(), to));
        const records = mapDayTotals(graph);
        series = Object.keys(graph?.series || {}).sort();
        const lastChunk = back <= 30;
        count += records.length;
        saved += (await store(records, lastChunk && count
          ? { cursors: { day_totals: { last_updated_at: now.toISOString(), last_guid: ZERO_GUID } } }
          : {})).stored;
      }
      result.dayTotals = { records: count, stored: saved, series };
    } catch (err) {
      result.dayTotals = { error: err.message };
      if (err instanceof GlookoError && err.fatal) throw err;
      console.error("Pump daily totals failed:", err.message);
    }

    lastResult = result;
    return result;
  } catch (err) {
    if (err instanceof GlookoError && err.fatal) stoppedFor = err.message;
    lastResult = { ...result, error: err.message };
    throw err;
  } finally {
    inFlight = false;
  }
}

// For the cron-driven /poll: start a pump sync in the background when one is
// due, without holding up the glucose poll.
export function kickPumpIfDue() {
  const minutes = Number(process.env.PUMP_POLL_MINUTES) || DEFAULT_POLL_MINUTES;
  if (!pumpConfigured() || inFlight || stoppedFor) return false;
  if (Date.now() - lastStarted < minutes * 60000) return false;
  syncPump().catch((err) => console.error("Pump sync failed:", err.message));
  return true;
}

export function startPumpPolling() {
  if (!pumpConfigured()) {
    console.log("Pump sync disabled (GLOOKO_EMAIL / GLOOKO_PASSWORD not set).");
    return;
  }
  const minutes = Math.max(Number(process.env.PUMP_POLL_MINUTES) || DEFAULT_POLL_MINUTES, 10);
  const tick = () => {
    syncPump()
      .then((r) => {
        if (!r.skipped) console.log("Pump sync:", JSON.stringify(summary(r)));
      })
      .catch((err) => console.error("Pump sync failed:", err.message))
      .finally(() => {
        if (!stoppedFor) setTimeout(tick, minutes * 60000);
        else console.error("Pump sync stopped:", stoppedFor);
      });
  };
  // Give the glucose poller the first minute after a start.
  setTimeout(tick, 60 * 1000);
  console.log(`Pump sync every ${minutes} min.`);
}

// Counts only, for logs.
function summary(r) {
  return {
    at: r.at,
    feeds: Object.fromEntries(Object.entries(r.feeds || {}).map(([k, v]) => [k, v.unavailable ? `unavailable ${v.unavailable}` : v.stored])),
    dayTotals: r.dayTotals?.error ? "failed" : r.dayTotals?.stored,
    modes: r.modes?.unavailable ? `unavailable ${r.modes.unavailable}` : r.modes?.stored,
  };
}
