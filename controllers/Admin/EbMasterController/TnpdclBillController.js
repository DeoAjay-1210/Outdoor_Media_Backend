// ─────────────────────────────────────────────────────────────
// ✅ NEW — TNPDCL EB bill fetch (user-assisted: the user types the website's CAPTCHA).
//   POST /admin/eb/tnpdcl/session          → enquiryId + CAPTCHA image
//   POST /admin/eb/tnpdcl/refresh-captcha  → new CAPTCHA (same website session)
//   POST /admin/eb/tnpdcl/fetch-bill       → submit + parse → stored bill (structured JSON)
//   GET  /admin/eb/tnpdcl/bills            → fetched bills (history; ?serviceConnectionNumber=)
//   GET  /admin/eb/tnpdcl/bills/:billId    → one stored bill
//   GET  /admin/eb/tnpdcl/bills/:billId/pdf → original TNPDCL PDF, else a system-generated summary PDF
// Website calls run only when TNPDCL_BILL_FETCH_ENABLED=true (awaiting TNPDCL authorization).
// No CAPTCHA solving, no scheduled / bulk requests. Cookies + ViewState stay on the server.
// ─────────────────────────────────────────────────────────────
const crypto = require("crypto");
const mongoose = require("mongoose");
const { successResponse, errorResponse } = require("../../../utils/response");
const { EbTnpdclConnection, EbTnpdclBill } = require("../../../models/Admin/EbMasterSchema/EbTnpdclSchema");
const EbMaster = require("../../../models/Admin/EbMasterSchema/EbMasterSchema");
const client = require("../../../utils/tnpdcl/tnpdclClient");
const P = require("../../../utils/tnpdcl/tnpdclHtml");
const store = require("../../../utils/tnpdcl/tnpdclEnquiryStore");
const { billSummaryPdf, summaryFileName } = require("../../../utils/tnpdcl/summaryPdf");
const { logUnreadReply } = require("../../../utils/tnpdcl/tnpdclDebugLog");

// Rental Executive, Rental Manager, CMD, Admin, License & EB Executive
const ALLOWED_ROLES = [1, 2, 3, 6, 7];
const LIMITS = { perUser: [10, 10 * 60 * 1000], overall: [60, 60 * 1000] };

/** replaceable in tests */
const deps = { client, fetchImpl: undefined, models: { EbTnpdclConnection, EbTnpdclBill, EbMaster } };

const enabled = () => String(process.env.TNPDCL_BILL_FETCH_ENABLED || "").toLowerCase() === "true";

const fail = (res, code, message, status) => errorResponse(res, message, { code }, status);
const failErr = (res, e) => {
  if (e instanceof client.TnpdclError) return fail(res, e.code, e.message, e.statusCode);
  console.error("[tnpdcl] unexpected error:", e && e.name, e && e.code); // no consumer data / cookies in logs
  return fail(res, "SERVER_ERROR", "Something went wrong while fetching the TNPDCL bill", 500);
};

const userOf = (req) => ({ id: String(req.user?.userId || ""), name: String(req.user?.userName || ""), role: Number(req.user?.userType) });
const guard = (req, res, { website = true } = {}) => {
  const u = userOf(req);
  if (!ALLOWED_ROLES.includes(u.role)) return fail(res, "FORBIDDEN", "You are not allowed to fetch TNPDCL bills", 403), null;
  if (website && !enabled())
    return fail(res, "FEATURE_DISABLED", "TNPDCL bill fetch is turned off (waiting for TNPDCL authorization)", 503), null;
  if (website && !store.allow(`u:${u.id}`, ...LIMITS.perUser))
    return fail(res, "RATE_LIMITED", "Too many TNPDCL requests — please wait a few minutes", 429), null;
  if (website && !store.allow("all", ...LIMITS.overall))
    return fail(res, "RATE_LIMITED", "TNPDCL is busy — please try again in a minute", 429), null;
  return u;
};

// ── validation ──
/** SC No → digits only (spaces / "-" removed), 9–13 digits (the website field allows 13 characters) */
const serviceNoOf = (v) => {
  const s = String(v ?? "").replace(/[\s-]+/g, "");
  return /^\d{9,13}$/.test(s) ? s : "";
};
const mobileOf = (v) => {
  const s = String(v ?? "").replace(/\D/g, "").replace(/^91(?=\d{10}$)/, "");
  return /^[6-9]\d{9}$/.test(s) ? s : "";
};
const captchaOf = (v) => {
  const s = String(v ?? "").trim();
  return /^[A-Za-z0-9]{3,6}$/.test(s) ? s : "";
};
const digits = (s) => String(s || "").replace(/\D/g, "");

// ── registered mobile: AES-256-GCM with TNPDCL_MOBILE_KEY (not stored when the key is missing) ──
const mobileKey = () => (process.env.TNPDCL_MOBILE_KEY ? crypto.createHash("sha256").update(process.env.TNPDCL_MOBILE_KEY).digest() : null);
const encryptMobile = (mobile) => {
  const key = mobileKey();
  if (!key) return "";
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([c.update(mobile, "utf8"), c.final()]);
  return [iv.toString("base64"), c.getAuthTag().toString("base64"), enc.toString("base64")].join(".");
};
const decryptMobile = (blob) => {
  const key = mobileKey();
  if (!key || !blob) return "";
  try {
    const [iv, tag, enc] = String(blob).split(".").map((x) => Buffer.from(x, "base64"));
    const d = crypto.createDecipheriv("aes-256-gcm", key, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(enc), d.final()]).toString("utf8");
  } catch {
    return "";
  }
};

/** "15-01-2027" / "15/01/2027" / "15-JAN-2027" / "2027-01-15" → Date (UTC) | null */
const parseDay = (v) => {
  const s = String(v || "").trim();
  let m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(s);
  if (m) return new Date(Date.UTC(+m[3], +m[2] - 1, +m[1]));
  m = /^(\d{1,2})[-/ ]([A-Za-z]{3,})[-/ ](\d{4})$/.exec(s);
  if (m && P.monthNumber(m[2])) return new Date(Date.UTC(+m[3], P.monthNumber(m[2]) - 1, +m[1]));
  m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return null;
};
const periodKeyOf = (bill) => {
  const y = digits(bill.billYear);
  const mn = P.monthNumber(bill.billMonth);
  if (y && mn) return `${y}-${String(mn).padStart(2, "0")}`;
  return `${y || "0000"}-${String(bill.billMonth || "NA").trim().toUpperCase() || "NA"}`;
};

// ── responses (no PDF bytes, no mobile number) ──
const toBillResponse = (b) => ({
  billId: String(b._id),
  connectionId: String(b.connectionId),
  serviceConnectionNumber: b.serviceConnectionNumber,
  ebLineId: b.ebLineId ? String(b.ebLineId) : "",
  consumer: b.consumer || {},
  currentBill: {
    billMonth: b.billMonth || "",
    billYear: b.billYear || "",
    billDate: b.billDate || "",
    billFromDate: b.billFromDate || "",
    billToDate: b.billToDate || "",
    units: b.units ?? null,
    billAmount: b.billAmount,
    dueDate: b.dueDateText || "",
    accountDescription: b.accountDescription || "",
    description: b.description || "",
    amountSource: b.amountSource || "",
    source: b.source || "TNPDCL",
  },
  verification: { status: b.verification?.status || "verified", warnings: b.verification?.warnings || [] },
  duesRows: b.duesRows || [],
  pdf: { kind: b.pdf?.kind || "none", available: true, label: b.pdf?.kind === "original" ? "TNPDCL bill PDF" : "Bill summary PDF (not an official TNPDCL invoice)" },
  fetchCount: b.fetchCount || 1,
  fetchedAt: b.fetchedAt,
  fetchedBy: b.fetchedBy || "",
});

// ── 1. session ──
const startSession = async (req, res) => {
  const u = guard(req, res);
  if (!u) return;
  try {
    const session = await deps.client.openSession(deps.fetchImpl);
    const captcha = await deps.client.fetchCaptcha(session, deps.fetchImpl);
    const enquiryId = store.create(u.id, session);
    return successResponse(res, "Enter the CAPTCHA shown", { enquiryId, captcha, expiresInSeconds: store.TTL_MS / 1000 }, 200);
  } catch (e) {
    return failErr(res, e);
  }
};

// ── 2. refresh CAPTCHA (same website session) ──
const refreshCaptcha = async (req, res) => {
  const u = guard(req, res);
  if (!u) return;
  const { enquiry, error } = store.get(req.body?.enquiryId, u.id);
  if (error) return fail(res, error, error === "SESSION_EXPIRED" ? "The enquiry expired — start again" : "Enquiry not found", error === "SESSION_EXPIRED" ? 410 : 404);
  try {
    const captcha = await deps.client.fetchCaptcha(enquiry.session, deps.fetchImpl);
    store.touch(enquiry);
    return successResponse(res, "New CAPTCHA", { enquiryId: enquiry.id, captcha, expiresInSeconds: store.TTL_MS / 1000 }, 200);
  } catch (e) {
    return failErr(res, e);
  }
};

const ERROR_TEXT = {
  INVALID_CAPTCHA: ["The CAPTCHA was not accepted — enter the new CAPTCHA", 400],
  EXPIRED_CAPTCHA: ["The CAPTCHA expired — enter the new CAPTCHA", 400],
  INVALID_CAPTCHA_OR_INPUT: ["TNPDCL did not accept the CAPTCHA or the details — check them and enter the new CAPTCHA", 400],
  INVALID_SERVICE_NUMBER: ["Wrong service connection number — TNPDCL has no such SC No. Correct it in Connection Details", 400],
  INVALID_MOBILE: ["Wrong mobile number — it is not registered with TNPDCL for this SC No. Correct it in Connection Details", 400],
  SESSION_EXPIRED: ["The TNPDCL session expired — start again", 410],
  NO_CURRENT_BILL: ["No current bill is due for this connection on TNPDCL", 404],
  MISSING_BILL_AMOUNT: ["The bill amount could not be read from TNPDCL — nothing was saved", 422],
  UNEXPECTED_HTML: ["The TNPDCL page layout has changed — the bill could not be read safely", 502],
};
const RETRY_WITH_NEW_CAPTCHA = new Set(["INVALID_CAPTCHA", "EXPIRED_CAPTCHA", "INVALID_CAPTCHA_OR_INPUT", "INVALID_SERVICE_NUMBER", "INVALID_MOBILE"]);

// ── 3. fetch bill ──
const fetchBill = async (req, res) => {
  const u = guard(req, res);
  if (!u) return;
  const body = req.body || {};
  const serviceNumber = serviceNoOf(body.serviceConnectionNumber);
  const mobile = mobileOf(body.registeredMobileNumber);
  const captcha = captchaOf(body.captcha);
  if (!serviceNumber) return fail(res, "INVALID_SERVICE_NUMBER", "Enter a valid service connection number (9 to 13 digits)", 400);
  if (!mobile) return fail(res, "INVALID_MOBILE", "Enter a valid 10-digit registered mobile number", 400);
  if (!captcha) return fail(res, "INVALID_CAPTCHA", "Enter the CAPTCHA shown in the image", 400);
  const { enquiry, error } = store.get(body.enquiryId, u.id);
  if (error) return fail(res, error, error === "SESSION_EXPIRED" ? "The enquiry expired — start again" : "Enquiry not found", error === "SESSION_EXPIRED" ? 410 : 404);
  if (enquiry.busy) return fail(res, "BUSY", "This enquiry is already being submitted", 409);
  enquiry.busy = true;
  try {
    const { html, url } = await deps.client.submitEnquiry(enquiry.session, { serviceNumber, mobile, captcha }, deps.fetchImpl);
    const parsed = P.parseBillResponse(html, url);
    if (!parsed.ok) {
      logUnreadReply(parsed.code, html); // only with TNPDCL_DEBUG_LOG=true; masked
      const [message, status] = ERROR_TEXT[parsed.code] || ERROR_TEXT.UNEXPECTED_HTML;
      // the used CAPTCHA is spent: give a fresh one on the same session so the user can retry
      if (RETRY_WITH_NEW_CAPTCHA.has(parsed.code)) {
        try {
          const fresh = await deps.client.fetchCaptcha(enquiry.session, deps.fetchImpl);
          store.touch(enquiry);
          return errorResponse(res, message, { code: parsed.code, enquiryId: enquiry.id, captcha: fresh }, status);
        } catch {
          store.remove(enquiry.id);
        }
      } else store.remove(enquiry.id);
      return fail(res, parsed.code || "UNEXPECTED_HTML", message, status);
    }
    store.remove(enquiry.id); // one successful enquiry per CAPTCHA
    if (!parsed.currentBill.dueDate) logUnreadReply("DUE_DATE_NOT_FOUND", html);
    else if (!parsed.currentBill.billToDate) logUnreadReply("BILL_PERIOD_NOT_FOUND", html);

    // original PDF, only when the result page links one on the TNPDCL host
    let pdf = null;
    for (const href of parsed.pdfLinks || []) {
      pdf = await deps.client.fetchPdf(enquiry.session, href, deps.fetchImpl);
      if (pdf) break;
    }
    const saved = await saveBill({ serviceNumber, mobile, parsed, pdf, user: u });
    return successResponse(res, parsed.verification.status === "verified" ? "Bill fetched from TNPDCL" : "Bill fetched — please verify the warnings", toBillResponse(saved), 200);
  } catch (e) {
    store.remove(enquiry.id);
    return failErr(res, e);
  } finally {
    enquiry.busy = false;
  }
};

/** upsert connection + bill (unique per connection + period; earlier periods kept) */
const saveBill = async ({ serviceNumber, mobile, parsed, pdf, user }) => {
  const { EbTnpdclConnection: Conn, EbTnpdclBill: Bill, EbMaster: Eb } = deps.models;
  const now = new Date();
  const line = await Eb.findOne({ "connection.serviceConnectionNumber": { $in: [...new Set([serviceNumber, digits(serviceNumber)])] } })
    .select("_id mediaId mediaName")
    .lean();
  const mobileEnc = encryptMobile(mobile);
  const conn = await Conn.findOneAndUpdate(
    { serviceConnectionNumber: serviceNumber },
    {
      $set: {
        connectionName: parsed.consumer.name || "",
        ...(mobileEnc ? { mobileEnc } : {}),
        mobileLast4: mobile.slice(-4),
        ...(line ? { ebLineId: line._id, mediaId: line.mediaId || null, mediaName: line.mediaName || "" } : {}),
        lastFetchedAt: now,
        updatedAt: now,
      },
      $setOnInsert: { serviceConnectionNumber: serviceNumber, status: "Active", createdBy: user.name, createdByUserId: mongoose.isValidObjectId(user.id) ? user.id : null, createdAt: now },
    },
    { upsert: true, new: true },
  );
  const cb = parsed.currentBill;
  const set = {
    serviceConnectionNumber: serviceNumber,
    ebLineId: line ? line._id : null,
    billMonth: cb.billMonth,
    billYear: cb.billYear,
    billDate: cb.billDate,
    billFromDate: cb.billFromDate,
    billToDate: cb.billToDate,
    units: cb.units,
    billAmount: cb.billAmount,
    amountSource: cb.amountSource,
    dueDateText: cb.dueDate,
    dueDate: parseDay(cb.dueDate),
    accountDescription: cb.accountDescription,
    description: cb.description,
    consumer: parsed.consumer,
    duesRows: parsed.dues.rows,
    latestConsumption: parsed.consumption.latest,
    verification: parsed.verification,
    source: "TNPDCL",
    fetchStatus: "Fetched",
    fetchedAt: now,
    fetchedBy: user.name,
    fetchedByUserId: mongoose.isValidObjectId(user.id) ? user.id : null,
    updatedAt: now,
    ...(pdf ? { "pdf.kind": "original", "pdf.data": pdf, "pdf.size": pdf.length } : {}),
  };
  return Bill.findOneAndUpdate(
    { connectionId: conn._id, periodKey: periodKeyOf(cb) },
    { $set: set, $inc: { fetchCount: 1 }, $setOnInsert: { createdAt: now } },
    { upsert: true, new: true },
  ).lean();
};

// ── 4. stored bills ──
const listBills = async (req, res) => {
  const u = guard(req, res, { website: false });
  if (!u) return;
  try {
    const q = {};
    const sc = serviceNoOf(req.query?.serviceConnectionNumber);
    if (req.query?.serviceConnectionNumber && !sc) return fail(res, "INVALID_SERVICE_NUMBER", "serviceConnectionNumber is not valid", 400);
    if (sc) q.serviceConnectionNumber = sc;
    const limit = Math.min(100, Math.max(1, Number(req.query?.limit) || 50));
    const rows = await deps.models.EbTnpdclBill.find(q).sort({ fetchedAt: -1 }).limit(limit).lean();
    return successResponse(res, "TNPDCL bills", { bills: rows.map(toBillResponse), enabled: enabled() }, 200);
  } catch (e) {
    return failErr(res, e);
  }
};

const getBill = async (req, res) => {
  const u = guard(req, res, { website: false });
  if (!u) return;
  if (!mongoose.isValidObjectId(req.params.billId)) return fail(res, "NOT_FOUND", "Bill not found", 404);
  try {
    const b = await deps.models.EbTnpdclBill.findById(req.params.billId).lean();
    if (!b) return fail(res, "NOT_FOUND", "Bill not found", 404);
    return successResponse(res, "TNPDCL bill", toBillResponse(b), 200);
  } catch (e) {
    return failErr(res, e);
  }
};

const billPdf = async (req, res) => {
  const u = guard(req, res, { website: false });
  if (!u) return;
  if (!mongoose.isValidObjectId(req.params.billId)) return fail(res, "NOT_FOUND", "Bill not found", 404);
  try {
    const b = await deps.models.EbTnpdclBill.findById(req.params.billId).select("+pdf.data").lean();
    if (!b) return fail(res, "NOT_FOUND", "Bill not found", 404);
    const original = b.pdf?.kind === "original" && b.pdf?.data;
    const buf = original ? Buffer.from(b.pdf.data.buffer || b.pdf.data) : billSummaryPdf(b);
    const name = original ? `TNPDCL_Bill_${digits(b.serviceConnectionNumber)}_${b.periodKey}.pdf` : summaryFileName(b);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${name}"`);
    res.setHeader("X-Bill-Pdf-Kind", original ? "original" : "summary");
    res.setHeader("Access-Control-Expose-Headers", "Content-Disposition, X-Bill-Pdf-Kind");
    res.setHeader("Cache-Control", "private, no-store");
    return res.status(200).send(buf);
  } catch (e) {
    return failErr(res, e);
  }
};

module.exports = {
  startSession, refreshCaptcha, fetchBill, listBills, getBill, billPdf,
  deps, serviceNoOf, mobileOf, captchaOf, parseDay, periodKeyOf, encryptMobile, decryptMobile, ALLOWED_ROLES,
};
