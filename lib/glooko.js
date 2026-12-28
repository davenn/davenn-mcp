// Client for Glooko, where Omnipod 5 uploads its pump history on its own.
//
// Glooko has no public API for individuals. This speaks the same unofficial
// API as Glooko's own apps, following the request and record contracts that the
// Nightscout community documented and tested against live accounts in
// nightscout-connect (github.com/nightscout/nightscout-connect, AGPL-3.0, in
// lib/sources/glooko and docs/glooko-sync.md). No code is taken from it; the
// endpoint shapes below are the ones it records. Like the Dexcom Share client,
// it can stop working without notice.
//
// Three rules hold throughout:
//   - A rejected sign-in is never retried. Repeating a wrong password is how an
//     account gets locked, so 401/403 at sign-in stops the sync until fixed.
//   - Two-factor sign-in is not worked around. If Glooko asks for it, stop.
//   - Errors carry status codes only. Response bodies hold Levi's medical data
//     and the session cookie, so neither reaches a log or an error message.

import { createHash } from "node:crypto";

const REGIONS = {
  us: { api: "https://api.glooko.com", web: "https://my.glooko.com" },
  eu: { api: "https://eu.api.glooko.com", web: "https://eu.my.glooko.com" },
  ca: { api: "https://ca.api.glooko.com", web: "https://ca.my.glooko.com" },
  "de-fr": { api: "https://de-fr.api.glooko.com", web: "https://de-fr.my.glooko.com" },
};

export const ZERO_GUID = "00000000-0000-0000-0000-000000000000";

// The paged feeds read for an Omnipod 5. key is the cursor name stored on
// davenn.com; property is the array inside each page of the response.
export const FEEDS = [
  { key: "normal_boluses", path: "/api/v2/pumps/normal_boluses", property: "normalBoluses" },
  { key: "scheduled_basals", path: "/api/v2/pumps/scheduled_basals", property: "scheduledBasals" },
  { key: "temporary_basals", path: "/api/v2/pumps/temporary_basals", property: "temporaryBasals" },
  { key: "suspend_basals", path: "/api/v2/pumps/suspend_basals", property: "suspendBasals" },
  { key: "pump_events", path: "/api/v2/pumps/events", property: "events" },
  { key: "pump_alarms", path: "/api/v2/pumps/alarms", property: "alarms" },
  { key: "foods", path: "/api/v2/foods", property: "foods" },
];

// Omnipod 5 mode intervals and automated-delivery bars exist only in the graph
// endpoint the web app draws from.
export const MODE_SERIES = {
  pumpOp5AutomaticMode: "automatic",
  pumpOp5ManualMode: "manual",
  pumpOp5LimitedMode: "limited",
  pumpOp5HypoprotectMode: "activity",
};
export const DELIVERY_SERIES = {
  basalBarAutomated: "automated",
  basalBarAutomatedMax: "maximum",
  basalBarAutomatedSuspend: "paused",
};

export class GlookoError extends Error {
  constructor(message, { status, code, fatal } = {}) {
    super(message);
    this.name = "GlookoError";
    this.status = status;
    this.code = code;
    // A fatal error needs a person (credentials, two-factor); retrying won't help.
    this.fatal = !!fatal;
  }
}

function region() {
  const name = (process.env.GLOOKO_REGION || "us").toLowerCase();
  return REGIONS[name] ?? REGIONS.us;
}

// A stable made-up device identity per account, so every sign-in looks like
// the same phone rather than a new one each time.
function deviceIdentity(email) {
  const h = createHash("sha256").update(`davenn-glooko:${email}`).digest("hex");
  return { deviceId: h.slice(0, 16), serialNumber: h.slice(16, 40) };
}

function baseHeaders() {
  const { web } = region();
  return {
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9",
    Origin: web,
    Referer: web + "/",
  };
}

// Node's fetch folds Set-Cookie headers together; split them back apart and
// keep only name=value pairs.
function cookiesFrom(res) {
  const list =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : (res.headers.get("set-cookie") || "").split(/,(?=\s*[^;,\s]+=)/);
  return list
    .map((c) => c.split(";")[0].trim())
    .filter(Boolean)
    .join("; ");
}

function twoFactorRequested(data) {
  return !!(data && (data.twoFaRequired || data.two_fa_required || data.twoFactorRequired));
}

function patientCodeOf(data) {
  return (
    data?.userLogin?.glookoCode ||
    data?.user?.glookoCode ||
    data?.currentUser?.glookoCode ||
    data?.currentPatient?.glookoCode ||
    null
  );
}

async function postJson(url, body) {
  return fetch(url, {
    method: "POST",
    headers: { ...baseHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function readJson(res) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

// Signs in and returns { cookie, patient }. Tries the mobile API sign-in first,
// which nightscout-connect verified on US and EU accounts, and the web app's
// JSON sign-in only when the first answers 422.
export async function signIn() {
  const email = process.env.GLOOKO_EMAIL;
  const password = process.env.GLOOKO_PASSWORD;
  if (!email || !password) {
    throw new GlookoError("GLOOKO_EMAIL and GLOOKO_PASSWORD are not set.", { fatal: true, code: "NO_CREDENTIALS" });
  }
  const { api } = region();
  const { deviceId, serialNumber } = deviceIdentity(email);

  let res = await postJson(`${api}/api/v2/users/sign_in`, {
    userLogin: { email, password },
    deviceInformation: {
      applicationType: "logbook",
      os: "android",
      osVersion: "33",
      device: "Google Pixel 4a",
      deviceManufacturer: "Google",
      deviceModel: "Pixel 4a",
      serialNumber,
      clinicalResearch: false,
      deviceId,
      applicationVersion: "6.1.3",
      buildNumber: "0",
      gitHash: "g4fbed2011b",
    },
  });

  if (res.status === 422) {
    res = await postJson(`${api}/api/v3/users/sign_in`, { user: { email, password } });
  }
  if (res.status === 401 || res.status === 403 || res.status === 422) {
    throw new GlookoError(`Glooko rejected the sign-in (${res.status}). Check GLOOKO_EMAIL and GLOOKO_PASSWORD.`, {
      status: res.status,
      fatal: true,
      code: "SIGN_IN_REJECTED",
    });
  }
  if (!res.ok) {
    throw new GlookoError(`Glooko sign-in failed (${res.status}).`, { status: res.status, code: "SIGN_IN_FAILED" });
  }

  const data = await readJson(res);
  if (twoFactorRequested(data)) {
    throw new GlookoError("Glooko asked for two-factor sign-in, which this sync does not do.", {
      fatal: true,
      code: "TWO_FACTOR",
    });
  }
  const cookie = cookiesFrom(res);
  if (!cookie) throw new GlookoError("Glooko sign-in returned no session.", { code: "NO_SESSION" });

  let patient = patientCodeOf(data);
  if (!patient) {
    const who = await fetch(`${api}/api/v3/session/users`, { headers: { ...baseHeaders(), Cookie: cookie } });
    if (!who.ok) throw new GlookoError(`Glooko profile lookup failed (${who.status}).`, { status: who.status });
    patient = patientCodeOf(await readJson(who));
  }
  if (!patient) throw new GlookoError("Glooko did not say which patient this account belongs to.", { code: "NO_PATIENT" });

  return { cookie, patient };
}

export async function getJson(session, path, params) {
  const { api } = region();
  const url = new URL(api + path);
  for (const [k, v] of Object.entries(params || {})) {
    if (Array.isArray(v)) v.forEach((item) => url.searchParams.append(k, item));
    else if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  }
  const res = await fetch(url, { headers: { ...baseHeaders(), Cookie: session.cookie } });
  if (!res.ok) {
    throw new GlookoError(`Glooko ${path} answered ${res.status}.`, { status: res.status });
  }
  const data = await readJson(res);
  if (data === null) throw new GlookoError(`Glooko ${path} did not return JSON.`, { code: "BAD_JSON" });
  return data;
}

// Reads one feed from a cursor to its end. Glooko pages by update time and
// guid; each page hands back the cursor for the next. A cursor that stops
// moving is an error rather than a loop.
export async function readFeed(session, feed, cursor, { maxPages = 200 } = {}) {
  const rows = new Map();
  let at = { lastUpdatedAt: cursor.last_updated_at, lastGuid: cursor.last_guid || ZERO_GUID };
  const seen = new Set();
  for (let page = 0; page < maxPages; page++) {
    const data = await getJson(session, feed.path, {
      ...at,
      limit: 500,
      sendSoftDeleted: false,
      allDevicesFlag: true,
    });
    const batch = data[feed.property];
    if (!Array.isArray(batch)) {
      throw new GlookoError(`Glooko ${feed.key} page had an unexpected shape.`, { code: "BAD_SHAPE" });
    }
    for (const row of batch) {
      if (row && typeof row === "object") rows.set(row.guid || JSON.stringify(row), row);
    }
    const done = data.lastPage === true || batch.length === 0 || (data.lastPage === undefined && batch.length < 500);
    if (done) {
      const end = {
        last_updated_at: data.lastUpdatedAt || at.lastUpdatedAt,
        last_guid: data.lastGuid || at.lastGuid,
      };
      return { rows: [...rows.values()], cursor: end, pages: page + 1 };
    }
    const next = { lastUpdatedAt: data.lastUpdatedAt, lastGuid: data.lastGuid };
    const key = JSON.stringify(next);
    if (!next.lastUpdatedAt || !next.lastGuid || key === JSON.stringify(at) || seen.has(key)) {
      throw new GlookoError(`Glooko ${feed.key} paging stopped moving.`, { code: "PAGING_STALLED" });
    }
    seen.add(key);
    at = next;
  }
  throw new GlookoError(`Glooko ${feed.key} ran past ${maxPages} pages.`, { code: "PAGING_LIMIT" });
}

// Mode intervals and delivery bars for a window. Glooko's graph takes its
// dates in the account's local clock, written as if UTC.
export async function readModes(session, startLocalZ, endLocalZ) {
  return getJson(session, "/api/v3/graph/data", {
    patient: session.patient,
    startDate: startLocalZ,
    endDate: endLocalZ,
    "series[]": [...Object.keys(MODE_SERIES), ...Object.keys(DELIVERY_SERIES)],
    locale: "en",
    insulinTooltips: false,
    filterBgReadings: false,
    splitByDay: false,
  });
}

// Units per calendar day, split into basal and bolus. In Automated Mode an
// Omnipod 5's basal is the insulin it gives on its own, and this daily figure is
// the only place Glooko states it as an amount. Asked for as
// totalInsulinPerDay; answered under series.dailyInsulinTotals.
export async function readDayTotals(session, startLocalZ, endLocalZ) {
  return getJson(session, "/api/v3/graph/data", {
    patient: session.patient,
    startDate: startLocalZ,
    endDate: endLocalZ,
    "series[]": ["totalInsulinPerDay"],
    locale: "en",
    insulinTooltips: true,
    filterBgReadings: false,
    splitByDay: false,
  });
}
