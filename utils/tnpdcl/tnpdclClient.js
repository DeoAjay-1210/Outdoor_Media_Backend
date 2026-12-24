// ─────────────────────────────────────────────────────────────
// ✅ NEW — TNPDCL bill-status website client (server-side only, user-assisted).
//   1 GET  billstatus.xhtml      → session cookies + current ViewState + form fields
//   2 GET  captcha.jpg           → CAPTCHA image (same session); shown to the user, never solved here
//   3 POST billstatus.xhtml      → multipart form (id, serviceno, mob, cap, submit3, ViewState)
// Cookies / ViewState never leave the server. Only the configured TNPDCL host is contacted.
// ─────────────────────────────────────────────────────────────
const P = require("./tnpdclHtml");

const DEFAULT_URL = "https://www.tnebltd.gov.in/BillStatus/billstatus.xhtml";
const TIMEOUT_MS = 20000;
const MAX_CAPTCHA_BYTES = 300 * 1024;
const MAX_PDF_BYTES = 5 * 1024 * 1024;
const MAX_HTML_BYTES = 3 * 1024 * 1024;
const UA = "Mozilla/5.0 (compatible; AdinnOneView/1.0)";

class TnpdclError extends Error {
  constructor(code, message, statusCode = 502) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

const pageUrl = () => process.env.TNPDCL_BILL_STATUS_URL || DEFAULT_URL;
const allowedHost = () => new URL(pageUrl()).host;

/** resolve a page-relative URL and refuse anything outside the TNPDCL host (no SSRF) */
const safeUrl = (href, base = pageUrl()) => {
  const u = new URL(href, base);
  if (u.protocol !== "https:" || u.host !== allowedHost()) throw new TnpdclError("UNEXPECTED_HTML", "The website pointed to an unexpected address");
  return u.toString();
};

/** cookie jar: name → value (Set-Cookie attributes ignored; session cookies only) */
const absorbCookies = (jar, res) => {
  const list = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [res.headers.get("set-cookie")].filter(Boolean);
  for (const line of list) {
    const [pair] = String(line).split(";");
    const i = pair.indexOf("=");
    if (i > 0) jar[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
  }
};
const cookieHeader = (jar) =>
  Object.entries(jar || {})
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");

/** one request with the session cookies; follows up to 3 same-host redirects (as GET) */
const request = async (session, url, init = {}, fetchImpl = globalThis.fetch) => {
  let target = safeUrl(url);
  let opts = { ...init };
  for (let hop = 0; hop < 4; hop += 1) {
    let res;
    try {
      res = await fetchImpl(target, {
        ...opts,
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { "User-Agent": UA, Referer: pageUrl(), ...(opts.headers || {}), Cookie: cookieHeader(session.cookies) },
      });
    } catch (e) {
      if (e && (e.name === "TimeoutError" || e.name === "AbortError")) throw new TnpdclError("TNPDCL_TIMEOUT", "TNPDCL website did not respond in time", 504);
      throw new TnpdclError("TNPDCL_UNAVAILABLE", "TNPDCL website is not reachable", 502);
    }
    absorbCookies(session.cookies, res);
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      target = safeUrl(res.headers.get("location"), target);
      opts = { method: "GET" };
      continue;
    }
    if (res.status >= 500) throw new TnpdclError("TNPDCL_HTTP_500", `TNPDCL website error (HTTP ${res.status})`, 502);
    if (res.status >= 400) throw new TnpdclError("TNPDCL_UNAVAILABLE", `TNPDCL website refused the request (HTTP ${res.status})`, 502);
    return { res, url: target };
  }
  throw new TnpdclError("TNPDCL_UNAVAILABLE", "Too many redirects from the TNPDCL website", 502);
};

const readCapped = async (res, max, code) => {
  const len = Number(res.headers.get("content-length") || 0);
  if (len > max) throw new TnpdclError(code, "The website response is too large");
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > max) throw new TnpdclError(code, "The website response is too large");
  return buf;
};

/** Request 1: new session → { cookies, form, viewState, captchaUrl } */
const openSession = async (fetchImpl) => {
  const session = { cookies: {} };
  const { res, url } = await request(session, pageUrl(), { method: "GET" }, fetchImpl);
  const html = (await readCapped(res, MAX_HTML_BYTES, "UNEXPECTED_HTML")).toString("utf8");
  const viewState = P.extractViewState(html);
  const form = P.extractForm(html);
  if (!viewState || !form.captchaSrc) throw new TnpdclError("UNEXPECTED_HTML", "The TNPDCL page layout has changed (form / CAPTCHA not found)");
  session.viewState = viewState;
  session.form = form;
  session.action = safeUrl(form.action || url, url);
  session.captchaUrl = safeUrl(form.captchaSrc, url);
  return session;
};

/** image type from the first bytes ("" = not an image): the live website sends the CAPTCHA without a Content-Type */
const imageMimeOf = (buf) => {
  const hex = buf.subarray(0, 4).toString("hex");
  if (hex.startsWith("ffd8ff")) return "image/jpeg";
  if (hex === "89504e47") return "image/png";
  if (hex === "47494638") return "image/gif";
  return "";
};

/** Request 2: a fresh CAPTCHA image of the same session → { mime, base64 } */
const fetchCaptcha = async (session, fetchImpl) => {
  const u = new URL(session.captchaUrl);
  u.searchParams.set("_", String(Date.now())); // no cached image
  const { res } = await request(session, u.toString(), { method: "GET", headers: { Accept: "image/*" } }, fetchImpl);
  const sent = String(res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  const buf = await readCapped(res, MAX_CAPTCHA_BYTES, "CAPTCHA_UNAVAILABLE");
  const mime = sent || imageMimeOf(buf);
  if (!mime.startsWith("image/") || !buf.length) throw new TnpdclError("CAPTCHA_UNAVAILABLE", "The CAPTCHA image could not be loaded");
  return { mime, base64: buf.toString("base64") };
};

/** Request 3: submit the enquiry with the user's CAPTCHA → { html, url } (ViewState of the reply kept) */
const submitEnquiry = async (session, { serviceNumber, mobile, captcha }, fetchImpl) => {
  const f = session.form;
  const fields = [
    [f.formId || "id", f.formId || "id"],
    [f.serviceField, serviceNumber],
    [f.mobileField, mobile],
    [f.captchaField, captcha],
    [f.submitName, f.submitValue],
    ["javax.faces.ViewState", session.viewState],
  ];
  let body;
  const headers = { Accept: "text/html,application/xhtml+xml" };
  if (/multipart/i.test(f.enctype)) {
    body = new FormData();
    for (const [k, v] of fields) body.append(k, v);
  } else {
    body = new URLSearchParams(fields).toString();
    headers["Content-Type"] = "application/x-www-form-urlencoded";
  }
  const { res, url } = await request(session, session.action, { method: "POST", body, headers }, fetchImpl);
  const type = String(res.headers.get("content-type") || "").toLowerCase();
  const buf = await readCapped(res, MAX_HTML_BYTES, "UNEXPECTED_HTML");
  if (type && !/html|xml|text/.test(type)) throw new TnpdclError("UNEXPECTED_HTML", "The website returned an unexpected response type");
  const html = buf.toString("utf8");
  const vs = P.extractViewState(html);
  if (vs) session.viewState = vs; // a retry (new CAPTCHA) needs the reply's ViewState
  const form = P.extractForm(html);
  if (form.captchaSrc) session.captchaUrl = safeUrl(form.captchaSrc, url);
  if (form.action) session.action = safeUrl(form.action, url);
  return { html, url };
};

/** an original bill PDF linked from the result page (same host, %PDF, ≤ 5 MB) → Buffer | null */
const fetchPdf = async (session, href, fetchImpl) => {
  try {
    const { res } = await request(session, href, { method: "GET", headers: { Accept: "application/pdf" } }, fetchImpl);
    const buf = await readCapped(res, MAX_PDF_BYTES, "PDF_UNAVAILABLE");
    return buf.slice(0, 5).toString("latin1") === "%PDF-" ? buf : null;
  } catch {
    return null;
  }
};

module.exports = { TnpdclError, openSession, fetchCaptcha, submitEnquiry, fetchPdf, safeUrl, pageUrl, cookieHeader, absorbCookies };
