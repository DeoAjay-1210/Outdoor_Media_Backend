/**
 * GCC (Greater Chennai Corporation) ERP client for the hoarding location dropdowns.
 *
 * The eghordings module only answers for a logged-in citizen session, so this client:
 *  - logs in once via /portal/j_security_check with GCC_ERP_USERNAME / GCC_ERP_PASSWORD,
 *  - keeps the session cookies in memory and re-logs in once when the ERP bounces us
 *    to home.html / the login page (session expired),
 *  - parses the ERP AJAX shape { ResultSet: { Result: [{ Text, Value }] } } strictly.
 *
 * Zones are not served by an AJAX action: the portal renders them server-side as
 * <select id="zone"> on step 2 of hordingsApplication (reached via the "Next" button,
 * method:newform, which does not save anything). We read that select.
 *
 * Failures throw GccErpError — they are never turned into an empty successful list.
 */

const HOST = (process.env.GCC_ERP_HOST || "https://erp.chennaicorporation.gov.in").replace(/\/+$/, "");
const TX = "/eghordings/transactions/";
const TIMEOUT_MS = parseInt(process.env.GCC_TIMEOUT_MS, 10) || 20000;
const CACHE_TTL_MS = (parseInt(process.env.GCC_CACHE_TTL_MINUTES, 10) || 60) * 60 * 1000;
// The ERP drops idle sessions; log in afresh before using a session idle longer than this.
const SESSION_IDLE_MS = (parseInt(process.env.GCC_SESSION_IDLE_MINUTES, 10) || 15) * 60 * 1000;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
const LOG = "[GCC ERP]";

class GccErpError extends Error {
  /** status: HTTP status to return to our client (502 upstream error, 504 timeout, 503 misconfigured). */
  constructor(message, status = 502) {
    super(message);
    this.name = "GccErpError";
    this.status = status;
  }
}

// ── session ──────────────────────────────────────────────────
const jar = new Map();
let loginPromise = null;
let loggedIn = false;
let lastUsedAt = 0; // last successful authenticated request
let sessionGen = 0; // +1 on every login: a multi-step flow that spans two sessions must restart

const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");

function storeCookies(res) {
  const list = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  for (const c of list) {
    const pair = c.split(";")[0];
    const i = pair.indexOf("=");
    if (i <= 0) continue;
    const k = pair.slice(0, i).trim();
    const v = pair.slice(i + 1).trim();
    if (!v || v === "null" || /expires=thu, 01-jan-1970/i.test(c)) continue;
    jar.set(k, v);
  }
}

// The ERP's Apache drops idle keep-alive connections; a reused dead socket fails with these codes.
const STALE_SOCKET_CODES = new Set(["UND_ERR_SOCKET", "ECONNRESET", "EPIPE", "UND_ERR_CLOSED"]);

/**
 * One HTTP hop; retries once on a fresh connection if a pooled socket was already closed by the ERP,
 * or (GET only — safe to repeat) if the ERP stalled past the timeout, which it does intermittently.
 */
async function rawRequest(url, opts = {}) {
  try {
    return await rawRequestOnce(url, opts);
  } catch (err) {
    const isGet = (opts.method || "GET").toUpperCase() === "GET";
    if (err.staleSocket) {
      console.warn(`${LOG} connection closed by ERP (${err.staleSocket}), retrying once`);
    } else if (err.timedOut && isGet) {
      console.warn(`${LOG} ERP did not answer in ${TIMEOUT_MS} ms (${url.replace(HOST, "").split("?")[0]}), retrying once`);
    } else {
      throw err;
    }
    return rawRequestOnce(url, opts);
  }
}

/** One HTTP hop (no automatic redirects, so cookies on every hop are captured). */
async function rawRequestOnce(url, { method = "GET", body, headers = {} } = {}) {
  try {
    const res = await fetch(url, {
      method,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { "User-Agent": UA, Cookie: cookieHeader(), ...headers },
    });
    storeCookies(res);
    const text = await res.text();
    return { status: res.status, location: res.headers.get("location") || "", text };
  } catch (err) {
    if (err?.name === "TimeoutError" || err?.name === "AbortError") {
      const e = new GccErpError(`GCC ERP request timed out after ${TIMEOUT_MS} ms`, 504);
      e.timedOut = true;
      throw e;
    }
    const code = err?.cause?.code || err?.code;
    const e = new GccErpError(`GCC ERP unreachable: ${code || err.message}`, 502);
    if (STALE_SOCKET_CODES.has(code)) e.staleSocket = code;
    throw e;
  }
}

/** Follows redirects manually (max 8 hops). */
async function request(path, opts = {}) {
  let url = path.startsWith("http") ? path : HOST + path;
  let current = opts;
  for (let hop = 0; hop < 8; hop++) {
    const r = await rawRequest(url, current);
    if (r.status >= 300 && r.status < 400 && r.location) {
      url = new URL(r.location, url).href;
      current = { headers: opts.headers };
      continue;
    }
    return { ...r, url };
  }
  throw new GccErpError("GCC ERP redirect loop", 502);
}

/** The ERP sends anonymous/expired sessions to home.html (a "Not Found" page) or a login page. */
function looksLoggedOut(r) {
  return (
    /\/eghordings\/home\.html/i.test(r.url) ||
    /login(\.jsp|\/securityLogin)/i.test(r.url) ||
    /j_security_check/i.test(r.text)
  );
}

async function doLogin() {
  const username = process.env.GCC_ERP_USERNAME;
  const password = process.env.GCC_ERP_PASSWORD;
  if (!username || !password) {
    throw new GccErpError("GCC_ERP_USERNAME / GCC_ERP_PASSWORD are not configured on the server", 503);
  }
  jar.clear();
  loggedIn = false;
  await request("/portal/login.jsp");
  const r = await request("/portal/j_security_check", {
    method: "POST",
    body: new URLSearchParams({ j_username: username, j_password: password }),
    headers: { "Content-Type": "application/x-www-form-urlencoded", Referer: `${HOST}/portal/login.jsp` },
  });
  if (!/\/eghordings\//i.test(r.url) || looksLoggedOut(r)) {
    console.error(`${LOG} login failed — landed on ${r.url.replace(HOST, "")} (HTTP ${r.status})`);
    throw new GccErpError("GCC ERP login failed (check GCC_ERP_USERNAME / GCC_ERP_PASSWORD)", 502);
  }
  loggedIn = true;
  lastUsedAt = Date.now();
  sessionGen += 1;
  console.log(`${LOG} logged in`);
}

function ensureLogin(force = false) {
  if (loggedIn && !force && Date.now() - lastUsedAt > SESSION_IDLE_MS) {
    console.log(`${LOG} session idle for ${Math.round((Date.now() - lastUsedAt) / 60000)} min, logging in again`);
    loggedIn = false;
  }
  if (loggedIn && !force) return Promise.resolve();
  if (!loginPromise) {
    loginPromise = doLogin().finally(() => {
      loginPromise = null;
    });
  }
  return loginPromise;
}

/** Authenticated request: logs in if needed, re-logs in once when the session has expired. */
async function authRequest(path, opts = {}) {
  await ensureLogin();
  let r = await request(path, opts);
  if (looksLoggedOut(r)) {
    console.warn(`${LOG} session expired, logging in again`);
    loggedIn = false;
    await ensureLogin(true);
    r = await request(path, opts);
    if (looksLoggedOut(r)) throw new GccErpError("GCC ERP session could not be established", 502);
  }
  if (r.status === 403) throw new GccErpError(`GCC ERP denied access to ${path.split("?")[0]}`, 502);
  if (r.status >= 400) throw new GccErpError(`GCC ERP returned HTTP ${r.status}`, 502);
  lastUsedAt = Date.now();
  return r;
}

/**
 * Runs a whole ERP flow (e.g. open form → Next → read zones, or search → detail) and, if the
 * session was lost part-way, logs in again and reruns it once from the first step: the ERP keeps
 * per-session form state, so replaying only the failed request on a new session is not enough.
 */
async function withSession(name, flow) {
  await ensureLogin();
  const gen = sessionGen;
  try {
    return await flow();
  } catch (err) {
    const sessionChanged = sessionGen !== gen;
    const retry = err instanceof GccErpError && (err.sessionSuspect || sessionChanged);
    if (!retry) throw err;
    console.warn(`${LOG} ${name}: ${err.message} — ${sessionChanged ? "session was renewed mid-flow" : "possible stale session"}, retrying with a fresh login`);
    if (!sessionChanged) {
      loggedIn = false;
      await ensureLogin(true);
    }
    return flow();
  }
}

/** An error caused by an unexpected page — often a dead session — worth one retry on a fresh login. */
const suspect = (err) => {
  err.sessionSuspect = true;
  return err;
};

// ── parsing ──────────────────────────────────────────────────
/**
 * Parses { ResultSet: { Result: [{ Text, Value }] } } into [{ label, value }].
 * IDs and labels are kept as strings exactly as sent (trimmed only).
 * Throws on invalid JSON or a missing ResultSet / Result; an empty Result array is a valid empty list.
 */
function parseErpResultSet(text, context = "ERP") {
  let json;
  try {
    json = typeof text === "string" ? JSON.parse(text) : text;
  } catch {
    console.error(`${LOG} ${context}: invalid JSON — ${String(text).slice(0, 200).replace(/\s+/g, " ")}`);
    throw suspect(new GccErpError(`GCC ERP returned an unexpected (non-JSON) response for ${context}`, 502));
  }
  if (!json || typeof json !== "object" || !json.ResultSet || typeof json.ResultSet !== "object") {
    console.error(`${LOG} ${context}: missing ResultSet`);
    throw new GccErpError(`GCC ERP response for ${context} has no ResultSet`, 502);
  }
  const result = json.ResultSet.Result;
  if (!Array.isArray(result)) {
    console.error(`${LOG} ${context}: missing ResultSet.Result array`);
    throw new GccErpError(`GCC ERP response for ${context} has no ResultSet.Result`, 502);
  }
  return result
    .map((item) => ({
      label: item?.Text == null ? "" : String(item.Text).trim(),
      value: item?.Value == null ? "" : String(item.Value).trim(),
    }))
    .filter((o) => o.label && o.value && o.value !== "-1" && o.value !== "null");
}

const decodeHtml = (s) =>
  s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ");

/** Reads <option value="…">label</option> from the <select id="{id}"> in an HTML page. */
function parseSelectOptions(html, id) {
  const select = new RegExp(`<select[^>]*\\bid="${id}"[^>]*>([\\s\\S]*?)</select>`, "i").exec(html);
  if (!select) return null;
  const out = [];
  const re = /<option[^>]*\bvalue="([^"]*)"[^>]*>([\s\S]*?)<\/option>/gi;
  let m;
  while ((m = re.exec(select[1]))) {
    const value = decodeHtml(m[1]).trim();
    const label = decodeHtml(m[2].replace(/<[^>]*>/g, "")).trim();
    if (value && value !== "-1" && label) out.push({ label, value });
  }
  return out;
}

// ── cache (successes only, keyed by parent ERP id) ───────────
const cache = new Map();
const inflight = new Map();

async function cached(key, loader) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.data;
  if (inflight.has(key)) return inflight.get(key);
  const p = loader()
    .then((data) => {
      cache.set(key, { at: Date.now(), data });
      return data;
    })
    .catch((err) => {
      // ERP down / stalled: fall back to the last list GCC actually returned (never an invented or empty one).
      if (hit && err instanceof GccErpError && err.status >= 502) {
        console.warn(`${LOG} ${key}: ${err.message} — serving the last good list from ${new Date(hit.at).toISOString()}`);
        return hit.data;
      }
      throw err;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

// ── public API ───────────────────────────────────────────────
async function fetchAjaxList(action, param, id, context) {
  const r = await authRequest(`${TX}ajaxHordings!${action}.action?${param}=${encodeURIComponent(id)}`, {
    headers: {
      Accept: "application/json, text/javascript, */*; q=0.01",
      "X-Requested-With": "XMLHttpRequest",
      Referer: `${HOST}${TX}hordingsApplication.action`,
    },
  });
  return parseErpResultSet(r.text, context);
}

/** Zones from the official application form's server-rendered <select id="zone">. */
async function fetchZones() {
  await authRequest(`${TX}hordingsApplication!newform.action`);
  // Step 1 needs a category / sub-category / lighting type to show step 2; the zone list is the same for all.
  const subs = await fetchAjaxList("loadSubCategories", "categoryId", "1", "sub-categories");
  if (!subs.length) throw suspect(new GccErpError("GCC ERP returned no sub-categories; cannot open the zone step", 502));

  const form = new FormData();
  form.append("appType", "new");
  form.append("categoryId", "1");
  form.append("subcategoryId", subs[0].value);
  form.append("lightingType.id", "2");
  form.append("applicationNo", "");
  form.append("method:newform", "Next"); // the portal's "Next" button: re-renders the form, saves nothing
  const r = await authRequest(`${TX}hordingsApplication.action`, {
    method: "POST",
    body: form,
    headers: { Referer: `${HOST}${TX}hordingsApplication!newform.action` },
  });
  const zones = parseSelectOptions(r.text, "zone");
  if (!zones) {
    console.error(`${LOG} zone <select> not found on step 2 (HTTP ${r.status}, ${r.text.length} bytes)`);
    throw suspect(new GccErpError("GCC ERP zone list not found on the application form", 502));
  }
  return zones;
}

/** One dependent-dropdown list, retried once on a fresh login if the session turned out to be dead. */
const ajaxList = (action, param, id, context) => withSession(context, () => fetchAjaxList(action, param, id, context));

// ── application lookup (read-only) ───────────────────────────
const normLabel = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();

/** Page text as "|"-separated cell tokens, scripts removed. */
function htmlTokens(html) {
  return decodeHtml(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<[^>]+>/g, "|")
      .replace(/&#8377;/g, "₹"),
  )
    .split("|")
    .map((t) => t.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

/** Value printed after a "Label:" cell on the detail page; "" when the cell is blank. */
function detailField(tokens, label) {
  const want = normLabel(label);
  const i = tokens.findIndex((t) => normLabel(t.replace(/\s*[₹]?\s*:\s*$/, "")) === want);
  if (i < 0) return "";
  const next = tokens[i + 1] || "";
  return /:\s*$/.test(next) ? "" : next;
}

const pickByLabel = (options, label) => options.find((o) => normLabel(o.label) === normLabel(label)) || null;

/** Maps the detail page's Zone → Street labels onto official dropdown options; stops at the first mismatch. */
async function resolveLocation(labels) {
  const loaders = [
    () => module.exports.getZones(),
    (id) => module.exports.getWards(id),
    (id) => module.exports.getAreas(id),
    (id) => module.exports.getLocations(id),
    (id) => module.exports.getStreets(id),
  ];
  const keys = ["zone", "ward", "area", "location", "street"];
  const out = { zone: null, ward: null, area: null, location: null, street: null };
  let parentId = null;
  for (let i = 0; i < keys.length; i++) {
    if (!labels[i]) break;
    const match = pickByLabel(await loaders[i](parentId), labels[i]);
    if (!match) {
      console.warn(`${LOG} application ${keys[i]} "${labels[i]}" not found in the official dropdown list`);
      break;
    }
    out[keys[i]] = match;
    parentId = match.value;
  }
  return out;
}

/**
 * Finds a hoarding application of the logged-in GCC account by its application number
 * (e.g. "2/00981/2026-27") and returns its details. Read-only: search + detail pages only.
 */
async function fetchApplication(applicationNo) {
  const wanted = applicationNo.trim();
  const details = await withSession(`application ${wanted}`, () => readApplication(wanted));
  // Location lookups run outside the search → detail flow; each is its own session-safe call.
  const l = details.locationLabels;
  return { ...details, location: await resolveLocation([l.zone, l.ward, l.area, l.location, l.street]) };
}

/** Search → detail pages for one application (one ERP session). */
async function readApplication(wanted) {
  await authRequest(`${TX}hordingsApplication!view.action`);
  const search = await authRequest(`${TX}hordingsApplication.action`, {
    method: "POST",
    body: new URLSearchParams({ fromDate: "", toDate: "", applicationNo: wanted, "method:view": "Submit" }),
    headers: { "Content-Type": "application/x-www-form-urlencoded", Referer: `${HOST}${TX}hordingsApplication!view.action` },
  });

  // Each result row: <tr> … cells … getHordingAppDetails('appId','appDetId',0) … </tr>
  let row = null;
  for (const tr of search.text.match(/<tr[\s\S]*?<\/tr>/gi) || []) {
    const link = /getHordingAppDetails\('(\d+)',\s*'(\d+)'/.exec(tr);
    if (!link) continue;
    const cells = (tr.match(/<td[\s\S]*?<\/td>/gi) || []).map((td) => decodeHtml(td.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim());
    if (cells.some((c) => normLabel(c) === normLabel(wanted))) {
      row = { appId: link[1], appDetId: link[2], cells };
      break;
    }
  }
  if (!row) throw new GccErpError(`Application ${wanted} was not found in the GCC account`, 404);

  const detail = await authRequest(
    `${TX}hordingsApplication!showDetail.action?hordingAppId=${row.appId}&hordingAppDetId=${row.appDetId}&screenType=0`,
    {
      method: "POST",
      body: new URLSearchParams({ fromDate: "", toDate: "", applicationNo: wanted }),
      headers: { "Content-Type": "application/x-www-form-urlencoded", Referer: `${HOST}${TX}hordingsApplication.action` },
    },
  );
  const t = htmlTokens(detail.text);
  const f = (label) => detailField(t, label);
  if (normLabel(f("Applicant No")) !== normLabel(wanted)) {
    console.error(`${LOG} detail page for ${wanted} did not show the expected application (got "${f("Applicant No")}")`);
    throw suspect(new GccErpError("GCC ERP application detail page could not be read", 502));
  }

  const num = (s) => {
    const n = parseFloat(String(s).replace(/[^0-9.]/g, ""));
    return Number.isFinite(n) ? n : null;
  };
  // Row cells: Serial, Application Number, Applicant Name, Applicant Type, Property Id, Owner, No of Year, Status, User, …
  const years = num(row.cells[6]);
  const labels = [f("Zone"), f("Ward"), f("Area"), f("Location"), f("Street")];

  return {
    applicationNo: f("Applicant No"),
    applicantName: f("Application Name"),
    applicationType: f("Application Type"),
    status: row.cells[7] || "",
    category: f("Category"),
    subCategory: f("Sub Category"),
    propertyId: f("Property ID"),
    newPropertyId: f("New Property ID"),
    propertyOwners: f("Property Own By").split(",").map((s) => s.trim()).filter(Boolean),
    doorNo: f("Door No"),
    // GCC labels these "(meter)" but its own Area(Sq ft) = length × breadth, so they are copied unconverted.
    length: num(f("Length(meter)")),
    breadth: num(f("Breadth(meter)")),
    width: num(f("Width(meter)")),
    areaSqFt: num(f("Area(Sq ft)")),
    lightingType: f("Lightning Type") || f("Lighting Type"),
    noOfYears: years,
    admissionFee: num(f("Admission Fees")),
    totalLicenseFee: num(f("Total License Fees")),
    locationLabels: { zone: labels[0], ward: labels[1], area: labels[2], location: labels[3], street: labels[4] },
  };
}

module.exports = {
  GccErpError,
  authRequest,
  HOST,
  TX,
  fetchApplication,
  parseErpResultSet,
  parseSelectOptions,
  getZones: () => cached("zones", () => withSession("zones", fetchZones)),
  getWards: (zoneId) => cached(`wards:${zoneId}`, () => ajaxList("populateDivisions", "zoneId", zoneId, `wards of zone ${zoneId}`)),
  getAreas: (wardId) => cached(`areas:${wardId}`, () => ajaxList("populateAreas", "wardId", wardId, `areas of ward ${wardId}`)),
  getLocations: (areaId) => cached(`locations:${areaId}`, () => ajaxList("populateLocations", "areaId", areaId, `locations of area ${areaId}`)),
  getStreets: (locationId) => cached(`streets:${locationId}`, () => ajaxList("populateStreets", "locationId", locationId, `streets of location ${locationId}`)),
};
