// ✅ NEW — pure helpers of the license flow (application → CMD → receipt →
// amount request → CMD → license issue). No DB here.
const mongoose = require("mongoose");

const IST_OFFSET_MS = 330 * 60000;
const nowIST = () => new Date(Date.now() + IST_OFFSET_MS);
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const escapeRegex = (str) => String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const badRequest = (message) => Object.assign(new Error(message), { statusCode: 400 });
const forbidden = (message) => Object.assign(new Error(message), { statusCode: 403 });
const notFound = (message) => Object.assign(new Error(message), { statusCode: 404 });
const isId = (v) => !!v && mongoose.Types.ObjectId.isValid(String(v));
// ✅ FIXED — authMiddleware sets req.user.userId (not _id), so the id was always saved as null
const userIdOf = (user) => (isId(user?._id) ? user._id : isId(user?.userId) ? user.userId : null);
const isSent = (v) => v !== undefined && v !== null && v !== "";

// ✅ CHANGED — the License & EB Executive login (7) is removed; the Rental Executive (1) creates / edits License + EB.
const LICENSE_EB_ROLE = 1;
const CMD_ROLE = 3;
// ✅ NEW — Rental Manager approves license applications (type 1 New / 4 Renewal Application)
// between the Rental Executive and the CMD; the CMD can still decide first (Manager step → Skipped).
const RENTAL_MANAGER_ROLE = 2;
// 7 stays only so older approval steps / history saved by the removed login still show a name
const ROLE_NAMES = { 1: "Rental Executive", 2: "Rental Manager", 3: "CMD", 4: "Other", 5: "Accounts", 6: "Admin", 7: "License & EB Executive" };
const ACTION_LABELS = { 1: "Approved", 2: "Rejected", 3: "Resubmitted", 4: "Edited" };
const APPLICATION_TYPES = { 1: "New", 2: "Renewal", 3: "Existing", 4: "Renewal Application" }; // ✅ CHANGED — + 4

// the 5 optional application documents (form-data key → label)
const APPLICATION_DOCUMENTS = {
  noObjectionPDF: "No Objection Certificate",
  electricalStabilityPDF: "Electrical Stability Certificate",
  topoSketchPDF: "Topo Sketch",
  siteStabilityPDF: "Site Stability Certificate",
  hoardingPlanPDF: "Plan Showing the Hoarding",
  settledDuesPropertyTaxPDF: "Settled Dues/Property Tax PDF",
  pattaPDF: "Patta PDF",
  applicationAckPDF: "Application Acknowledgement", // ✅ NEW — non-Chennai only (image / PDF, 1 MB)
};

// ✅ NEW — Chennai keeps the GCC flow; every other city uses the simplified flow
const isChennaiCity = (city) => /chennai|madras/i.test(String(city || ""));
const cityFlowOf = (city) => (isChennaiCity(city) ? "Chennai" : "Other");
/** documents mandatory on a New application: Chennai → all (+ electrical only if the site has electrical);
 *  other cities → NOC, Topo, Site Stability, Hoarding Plan + acknowledgement. Existing (type 3) → none. */
// ✅ CHANGED — Electrical Stability only when the lighting type is not "Normal" (no electrical question)
const requiredApplicationDocuments = ({ type, cityFlow, lightingType }) => {
  if (type !== 1) return [];
  if (cityFlow === "Other") return ["noObjectionPDF", "topoSketchPDF", "siteStabilityPDF", "hoardingPlanPDF", "applicationAckPDF"];
  const lit = !!String(lightingType || "").trim() && String(lightingType).trim().toLowerCase() !== "normal";
  return Object.keys(APPLICATION_DOCUMENTS).filter(
    (k) => k !== "applicationAckPDF" && (k !== "electricalStabilityPDF" || lit),
  );
};
// ✅ NEW — scanned uploads (acknowledgement / demand / cancel letter / DD ack): PDF or image, max 1 MB
const SCAN_MAX_BYTES = 1024 * 1024;
const SCAN_KEYS = new Set(["applicationAckPDF", "demandPDF", "cancelLetterPDF", "ddAcknowledgementPDF"]);

// ── body readers ─────────────────────────────────────────────
/** number ≥ 0; not sent → undefined; "" / null → 0 */
const readAmount = (body, key, label = key) => {
  const v = body?.[key];
  if (v === undefined) return undefined;
  if (v === null || v === "") return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw badRequest(`${label} must be a number 0 or more`);
  return n;
};
const readText = (body, key) => (body?.[key] === undefined ? undefined : String(body[key] ?? "").trim());

/** JSON value from an object / array or a JSON string (form-data); not sent → undefined */
const readJson = (body, key) => {
  const v = body?.[key];
  if (!isSent(v)) return undefined;
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    throw badRequest(`${key} must be valid JSON`);
  }
};

/** "YYYY-MM-DD" → Date (UTC midnight); not sent → undefined */
const readDate = (body, key) => {
  const v = body?.[key];
  if (!isSent(v)) return undefined;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v).trim());
  const d = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : null;
  if (!d || Number.isNaN(d.getTime()) || d.getUTCDate() !== Number(m[3])) throw badRequest(`${key} must be a valid date (YYYY-MM-DD)`);
  return d;
};

/** ✅ NEW — a readDate() value must not be after today (IST) */
const assertNotFutureDate = (d, key) => {
  if (!d) return;
  const n = nowIST();
  const todayUtcMidnight = Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate());
  if (d.getTime() > todayUtcMidnight) throw badRequest(`${key} cannot be a future date`);
};

/** action: 1 approve / 2 reject (number or numeric string) */
const readAction = (body) => {
  const a = Number(body?.action);
  if (![1, 2].includes(a) || !isSent(body?.action)) throw badRequest("action must be 1 (approve) or 2 (reject)");
  return a;
};

// ── files ────────────────────────────────────────────────────
const isPdfFile = (f) => f && (f.mimetype === "application/pdf" || /\.pdf$/i.test(f.originalname || ""));
/** uploaded PDF of a form-data key → stored file object; not uploaded → undefined */
const pdfFromReq = (req, key) => {
  const f = (req.files || []).find((x) => x.fieldname === key);
  if (!f) return undefined;
  if (SCAN_KEYS.has(key)) {
    const isImage = /^image\/(jpe?g|png)$/i.test(f.mimetype || "") || /\.(jpe?g|png)$/i.test(f.originalname || "");
    if (!isPdfFile(f) && !isImage) throw badRequest(`${key} must be a PDF or image file`);
    if ((f.size || 0) > SCAN_MAX_BYTES) throw badRequest(`${key} must be 1 MB or less`);
  } else if (!isPdfFile(f)) throw badRequest(`${key} must be a PDF file`);
  return typeof req.processFile === "function" ? req.processFile(f) : null;
};
const plainFile = (f) => {
  if (!f) return null;
  const o = f.toObject ? f.toObject() : f;
  return o && o.filePath ? { ...o } : null;
};

// ── property owners ──────────────────────────────────────────
/** [{name}] or ["name"] or JSON string → [{name}] (blank names dropped); not sent → undefined */
const readPropertyOwners = (body) => {
  const raw = readJson(body, "propertyOwners");
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw badRequest("propertyOwners must be an array like [{\"name\":\"Kumar\"}]");
  const owners = raw
    .map((o) => (typeof o === "string" ? o : o?.name))
    .map((n) => String(n ?? "").trim())
    .filter(Boolean)
    .map((name) => ({ name }));
  if (!owners.length) throw badRequest("propertyOwners: at least one name is required");
  return owners;
};

// ── ✅ NEW — hoarding boundary details ───────────────────────
const HOARDING_BOUNDARY_KEYS = ["zone", "zoneCode", "ward", "wardCode", "area", "areaCode", "location", "localityId", "street", "roadId", "streetLocation", "panchayat"];
const emptyHoardingBoundary = () => ({
  zone: "",
  ward: "",
  area: "",
  location: "",
  street: "",
});
/** stored value → { zone, ward, area, location, street, [zoneCode, wardCode, areaCode, localityId, roadId, streetLocation] } */
const plainHoardingBoundary = (v) => {
  const o = v && v.toObject ? v.toObject() : v || {};
  const out = emptyHoardingBoundary();
  out.zone = String(o?.zone ?? o?.zone_name ?? "").trim();
  out.ward = String(o?.ward ?? o?.ward_name ?? "").trim();
  out.area = String(o?.area ?? o?.area_name ?? "").trim();
  out.location = String(o?.location ?? o?.locality ?? "").trim();
  out.street = String(o?.street ?? o?.road_name ?? "").trim();

  const zCode = String(o?.zoneCode ?? o?.zone_code ?? "").trim();
  if (zCode) out.zoneCode = zCode;

  const wCode = String(o?.wardCode ?? o?.ward_code ?? "").trim();
  if (wCode) out.wardCode = wCode;

  const aCode = String(o?.areaCode ?? o?.area_code ?? "").trim();
  if (aCode) out.areaCode = aCode;

  const locId = String(o?.localityId ?? o?.locality_id ?? "").trim();
  if (locId) out.localityId = locId;

  const rId = String(o?.roadId ?? o?.road_id ?? "").trim();
  if (rId) out.roadId = rId;

  const sLoc = String(o?.streetLocation ?? o?.street_location ?? "").trim();
  if (sLoc) out.streetLocation = sLoc;

  const panchayat = String(o?.panchayat ?? "").trim(); // ✅ NEW — non-Chennai cities
  if (panchayat) out.panchayat = panchayat;

  return out;
};
/**
 * hoardingBoundary: object / JSON string, or form-data keys hoardingBoundary[zone] …;
 * not sent → undefined. Every key is optional text; a sent value replaces the whole block.
 */
const readHoardingBoundary = (body) => {
  let raw = readJson(body, "hoardingBoundary");
  if (raw === undefined) {
    const flat = {};
    HOARDING_BOUNDARY_KEYS.forEach((k) => {
      const v = body?.[`hoardingBoundary[${k}]`];
      if (v !== undefined) flat[k] = v;
    });
    // Also check form-data snake_case aliases
    if (body?.["hoardingBoundary[locality_id]"] !== undefined) flat.localityId = body["hoardingBoundary[locality_id]"];
    if (body?.["hoardingBoundary[road_id]"] !== undefined) flat.roadId = body["hoardingBoundary[road_id]"];
    if (body?.["hoardingBoundary[street_location]"] !== undefined) flat.streetLocation = body["hoardingBoundary[street_location]"];
    if (Object.keys(flat).length) raw = flat;
  }
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw badRequest('hoardingBoundary must be an object like {"zone":"","ward":"","area":"","location":"","street":""}');
  }
  return plainHoardingBoundary(raw);
};

// ── financial year amounts ───────────────────────────────────
const FY_KEY = /^(\d{4})-(\d{4})$/;
/**
 * { "2026-2027": 20000, … } (object / JSON string / form-data keys
 * financialYearAmounts[2026-2027]) → [{ year, amount }] sorted; not sent → undefined.
 * Key YYYY-YYYY (end = start + 1), amount > 0, 1–3 years.
 */
const readFinancialYearAmounts = (body) => {
  let raw = readJson(body, "financialYearAmounts");
  if (raw === undefined) {
    const flat = {};
    Object.keys(body || {}).forEach((k) => {
      const m = /^financialYearAmounts\[(.+)\]$/.exec(k);
      if (m) flat[m[1]] = body[k];
    });
    if (Object.keys(flat).length) raw = flat;
  }
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw badRequest("financialYearAmounts must be an object like {\"2026-2027\":20000}");
  }
  const keys = Object.keys(raw);
  if (!keys.length) throw badRequest("financialYearAmounts is required");
  if (keys.length > 3) throw badRequest("financialYearAmounts: max 3 years");
  const rows = keys
    .map((k) => {
      const year = String(k).trim();
      const m = FY_KEY.exec(year);
      if (!m || Number(m[2]) !== Number(m[1]) + 1) throw badRequest(`financialYearAmounts key must be like 2026-2027 (got ${k})`);
      const amount = Number(raw[k]);
      if (!Number.isFinite(amount) || amount <= 0) throw badRequest(`financialYearAmounts[${year}] must be more than 0`);
      return { year, amount: round2(amount) };
    })
    .sort((a, b) => a.year.localeCompare(b.year));
  // ✅ NEW — years must be consecutive (e.g. 2025-2026, 2026-2027, 2027-2028)
  for (let i = 1; i < rows.length; i++) {
    if (Number(rows[i].year.slice(0, 4)) !== Number(rows[i - 1].year.slice(0, 4)) + 1) {
      throw badRequest("financialYearAmounts: years must be consecutive financial years");
    }
  }
  return rows;
};
/** [{ year, amount }] → { "2026-2027": 20000 } */
const toYearObject = (rows) => {
  const o = {};
  (rows || []).forEach((r) => {
    if (r && r.year) o[r.year] = Number(r.amount) || 0;
  });
  return o;
};

// ── other amounts ────────────────────────────────────────────
/**
 * ✅ NEW — Other Amount fields mode, from env LICENSE_OTHER_AMOUNT_MODE (default 1):
 *   1  person: name, phoneNumber, amount (total), percentage + personAmount (own share);
 *      distribution: name, percentage, amount
 *   2  person: name, phoneNumber, amount (total);  distribution: name, percentage, amount
 *   3  person: name, phoneNumber, amount (total);  distribution: name only
 */
const OTHER_AMOUNT_MODES = [1, 2, 3];
const otherAmountMode = () => {
  const m = Number(process.env.LICENSE_OTHER_AMOUNT_MODE);
  return OTHER_AMOUNT_MODES.includes(m) ? m : 1;
};

/**
 * [{ name, phoneNumber, amount, percentage, personAmount, distribution: [{ name, percentage, amount }] }]
 * → cleaned per [mode] (default: env mode); not sent → undefined.
 * Every entry: name + amount (total) > 0, phoneNumber optional (10 digits), unique distribution names.
 * Mode 1: person share (percentage / personAmount; no distribution → 100% / total) + distribution
 *         amounts must not exceed the total (nor 100%).
 * Mode 2: distribution amounts must not exceed the total (nor 100%); no person share.
 * Mode 3: distribution = names only.
 * Each entry keeps the `mode` it was saved with, so screens show it correctly later.
 */
const readOtherAmounts = (body, mode = otherAmountMode()) => {
  const raw = readJson(body, "otherAmounts");
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw badRequest("otherAmounts must be an array");
  return raw.map((p, i) => {
    const label = `otherAmounts[${i}]`;
    const name = String(p?.name ?? "").trim();
    const amount = Number(p?.amount);
    if (!name || !Number.isFinite(amount) || amount <= 0) throw badRequest(`${label}: name and total amount are required`);
    const phoneNumber = String(p?.phoneNumber ?? "").trim();
    if (phoneNumber && !/^\d{10}$/.test(phoneNumber)) throw badRequest(`${label}: phoneNumber must be 10 digits`);
    const total = round2(amount);
    const distRaw = p?.distribution ?? [];
    if (!Array.isArray(distRaw)) throw badRequest(`${label}: distribution must be an array`);

    const distribution = distRaw.map((d, j) => {
      const dLabel = `${label}.distribution[${j}]`;
      const dName = String(d?.name ?? "").trim();
      if (!dName) throw badRequest(`${dLabel}: name is required`);
      if (mode === 3) return { name: dName, percentage: 0, amount: 0 }; // names only
      const dAmount = Number(d?.amount);
      if (!Number.isFinite(dAmount) || dAmount <= 0) throw badRequest(`${dLabel}: name and amount are required`);
      if (round2(dAmount) > total) throw badRequest(`${dLabel}: amount cannot be more than ${total}`);
      let percentage = 0;
      if (isSent(d?.percentage)) {
        percentage = Number(d.percentage);
        if (!Number.isFinite(percentage) || percentage < 0 || percentage > 100) throw badRequest(`${dLabel}: percentage must be 0 to 100`);
      }
      return { name: dName, percentage: round2(percentage), amount: round2(dAmount) };
    });
    // the same person cannot be added twice to a distribution
    const seen = new Set();
    distribution.forEach((d) => {
      const key = d.name.toLowerCase();
      if (seen.has(key)) throw badRequest(`${label}: "${d.name}" is added more than once in the distribution`);
      seen.add(key);
    });

    // person's own share — mode 1 only
    let personAmount = 0;
    let percentage = 0;
    if (mode === 1) {
      if (isSent(p?.personAmount)) {
        personAmount = Number(p.personAmount);
        if (!Number.isFinite(personAmount) || personAmount < 0) throw badRequest(`${label}: personAmount must be 0 or more`);
        personAmount = round2(personAmount);
      } else {
        personAmount = distribution.length ? 0 : total; // no distribution → the whole amount
      }
      if (personAmount > total) throw badRequest(`${label}: personAmount cannot be more than the total amount (${total})`);
      if (!distribution.length && personAmount <= 0) throw badRequest(`${label}: personAmount is required when there is no distribution`);
      if (isSent(p?.percentage)) {
        percentage = Number(p.percentage);
        if (!Number.isFinite(percentage) || percentage < 0 || percentage > 100) throw badRequest(`${label}: percentage must be 0 to 100`);
        percentage = round2(percentage);
      } else {
        percentage = total > 0 ? round2((personAmount / total) * 100) : 0;
      }
    }

    if (mode !== 3) {
      const allocated = round2(personAmount + distribution.reduce((s, d) => s + d.amount, 0));
      if (allocated > total) {
        throw badRequest(
          mode === 1
            ? `${label}: person amount + distribution (${allocated}) cannot be more than the total amount (${total})`
            : `${label}: distribution total (${allocated}) cannot be more than the total amount (${total})`,
        );
      }
      const pctTotal = round2(percentage + distribution.reduce((s, d) => s + d.percentage, 0));
      if (pctTotal > 100) throw badRequest(`${label}: percentage total (${pctTotal}%) cannot be more than 100%`);
    }
    return { name, phoneNumber, amount: total, percentage, personAmount, distribution, mode };
  });
};

/** flagAmountEnabled 0/1 + flagAmount (> 0 when enabled; 0 when disabled) */
const readFlag = (body, current = { flagAmountEnabled: 0, flagAmount: 0 }) => {
  let enabled = Number(current.flagAmountEnabled) || 0;
  if (isSent(body?.flagAmountEnabled)) {
    enabled = Number(body.flagAmountEnabled);
    if (![0, 1].includes(enabled)) throw badRequest("flagAmountEnabled must be 0 or 1");
  }
  let amount = Number(current.flagAmount) || 0;
  if (body?.flagAmount !== undefined) amount = readAmount(body, "flagAmount");
  if (!enabled) return { flagAmountEnabled: 0, flagAmount: 0 };
  if (!(amount > 0)) throw badRequest("flagAmount is required when flagAmountEnabled is 1");
  return { flagAmountEnabled: 1, flagAmount: round2(amount) };
};

// ✅ NEW — GST (CGST 9% + SGST 9%) on the financial-year (license) amount
const GST_RATE = 0.18;

/**
 * ✅ NEW — GST switch, LWF, application fee (demand), payment option + DD beneficiaries of an
 * amount request. Not sent → current values. cityFlow "Other": GST is always on.
 */
const readAmountExtras = (body, current = {}, { cityFlow = "Chennai", isNew = true } = {}) => {
  const out = {};
  let gst = Number(current.gstEnabled ?? 1) ? 1 : 0;
  if (isSent(body?.gstEnabled)) gst = ["1", "true"].includes(String(body.gstEnabled).toLowerCase()) ? 1 : 0;
  out.gstEnabled = cityFlow === "Other" ? 1 : gst;
  // gstManualAmount: GST typed / corrected by the user (0 = auto 18% of the license amount)
  ["lwfAmount", "applicationFeeAmount", "gstManualAmount"].forEach((k) => {
    const v = readAmount(body, k);
    out[k] = v !== undefined ? round2(v) : Number(current[k]) || 0;
  });
  if (cityFlow !== "Other") out.applicationFeeAmount = 0; // Chennai: the application fee is paid at the receipt step
  if (!isNew) out.applicationFeeAmount = 0; // ✅ NEW — a renewal has no application fee
  if (body?.paymentType !== undefined) {
    const p = String(body.paymentType ?? "").trim();
    if (p && !["Online", "DD"].includes(p)) throw badRequest("paymentType must be Online or DD");
    out.paymentType = p;
  } else out.paymentType = current.paymentType || "";
  // ✅ NEW — flag amount payment option (Chennai default Online, other cities default DD)
  if (body?.flagPaymentType !== undefined) {
    const f = String(body.flagPaymentType ?? "").trim();
    if (f && !["Online", "DD"].includes(f)) throw badRequest("flagPaymentType must be Online or DD");
    out.flagPaymentType = f;
  } else out.flagPaymentType = current.flagPaymentType || "";
  const names = readJson(body, "ddBeneficiaries") ?? current.ddBeneficiaries ?? {};
  const clean = (k) => String(names?.[k] ?? "").trim();
  out.ddBeneficiaries = { applicationFee: clean("applicationFee"), licenseLwf: clean("licenseLwf"), gst: clean("gst"), flag: clean("flag") };
  // ✅ NEW — flag amount by DD → beneficiary name required
  const flagOn = isSent(body?.flagAmountEnabled) ? Number(body.flagAmountEnabled) === 1 : Number(current.flagAmountEnabled) === 1;
  if (flagOn && out.flagPaymentType === "DD" && !out.ddBeneficiaries.flag) throw badRequest("DD beneficiary name is required for: flag");
  if (!(flagOn && out.flagPaymentType === "DD")) out.ddBeneficiaries.flag = "";
  if (out.paymentType === "DD") {
    // Chennai: 2 DDs (license + LWF, GST); other cities, new license: + application fee DD
    const needed = ["licenseLwf", ...(out.gstEnabled ? ["gst"] : []), ...(cityFlow === "Other" && isNew ? ["applicationFee"] : [])];
    const missing = needed.filter((k) => !out.ddBeneficiaries[k]);
    if (missing.length) throw badRequest(`DD beneficiary name is required for: ${missing.join(", ")}`);
  }
  return out;
};

/** totals of an amount request */
// ✅ CHANGED — + LWF, GST 18% (on the license amount, when enabled) and the demand's application fee
const amountTotals = ({
  financialYearAmounts = [], otherAmounts = [], flagAmountEnabled = 0, flagAmount = 0,
  gstEnabled = 0, lwfAmount = 0, applicationFeeAmount = 0, gstManualAmount = 0,
}) => {
  const licenseAmount = round2(financialYearAmounts.reduce((s, r) => s + (Number(r.amount) || 0), 0));
  const otherAmount = round2(otherAmounts.reduce((s, p) => s + (Number(p.amount) || 0), 0));
  const flag = Number(flagAmountEnabled) === 1 ? round2(flagAmount) : 0;
  const manualGst = Number(gstManualAmount) || 0;
  const gstAmount = Number(gstEnabled) ? (manualGst > 0 ? round2(manualGst) : round2(licenseAmount * GST_RATE)) : 0;
  const lwf = round2(Number(lwfAmount) || 0);
  const appFee = round2(Number(applicationFeeAmount) || 0);
  return { licenseAmount, otherAmount, gstAmount, totalAmount: round2(licenseAmount + otherAmount + flag + gstAmount + lwf + appFee) };
};

// ── approval ─────────────────────────────────────────────────
/** steps on submit: Rental Executive (1) Created (submitter — only the CMD approves), CMD Pending */
const executiveCmdSteps = (user, at) => [
  { role: LICENSE_EB_ROLE, roleName: ROLE_NAMES[LICENSE_EB_ROLE], status: "Created", by: user?.userName || "", byUserId: userIdOf(user), at, remark: "" },
  { role: CMD_ROLE, roleName: ROLE_NAMES[CMD_ROLE], status: "Pending", by: "", byUserId: null, at: null, remark: "" },
];
// ✅ CHANGED — every approval (application, other amount, license amount) now has the
// Rental Manager step: Rental Executive Created → Rental Manager Pending → CMD Pending
const submittedSteps = (user, at) => submittedApplicationSteps(user, at);
/**
 * ✅ NEW — approval steps for a response: the submitter (non-CMD) step reads "Created"
 * (records saved before the change stored "Approved"); the CMD step is unchanged.
 * ✅ CHANGED — the Rental Manager step keeps its own status (Approved is a real approval).
 */
const presentSteps = (steps) =>
  (steps || []).map((s) => {
    const o = s && s.toObject ? s.toObject() : { ...s };
    if (![CMD_ROLE, RENTAL_MANAGER_ROLE].includes(Number(o.role)) && o.status === "Approved") o.status = "Created";
    return o;
  });

// ── ✅ NEW — Rental Manager approval (license applications type 1 / 4 only) ──
const managerPendingStep = () => ({
  role: RENTAL_MANAGER_ROLE, roleName: ROLE_NAMES[RENTAL_MANAGER_ROLE], status: "Pending", by: "", byUserId: null, at: null, remark: "",
});
/** application types that go through the Rental Manager step */
const hasManagerApproval = (app) => [1, 4].includes(Number(app?.applicationType) || 1);
/** steps on submit of an application: Rental Executive Created → Rental Manager Pending → CMD Pending */
function submittedApplicationSteps(user, at) {
  const [exec, cmd] = executiveCmdSteps(user, at);
  return [exec, managerPendingStep(), cmd];
}
const plainSteps = (steps) => (steps || []).map((s) => (s && s.toObject ? s.toObject() : { ...s }));
/** steps with a Rental Manager step (inserted before the CMD step when missing — older records) */
const withManagerStep = (steps) => {
  const out = plainSteps(steps);
  if (out.some((s) => Number(s.role) === RENTAL_MANAGER_ROLE)) return out;
  const cmdAt = out.findIndex((s) => Number(s.role) === CMD_ROLE);
  out.splice(cmdAt < 0 ? out.length : cmdAt, 0, managerPendingStep());
  return out;
};
/**
 * Rental Manager status of an application: Pending / Approved / Rejected / Skipped,
 * "" when the application has no Manager step (type 2 / 3, or decided before this step existed).
 * A Pending application saved before the step existed reads Pending (the Manager can still approve).
 */
const managerApprovalStatusOf = (app) => {
  if (!app || !hasManagerApproval(app)) return "";
  const step = (app.approvalSteps || []).find((s) => Number(s.role) === RENTAL_MANAGER_ROLE);
  if (step) return step.status || "";
  return app.status === "Pending" ? "Pending" : "";
};
/** response steps of an application: + a virtual Manager step for an older Pending application */
const presentApplicationSteps = (app) => {
  const steps = presentSteps(app?.approvalSteps);
  if (!app || !hasManagerApproval(app) || app.status !== "Pending") return steps;
  return withManagerStep(steps);
};
/**
 * Rental Manager decision on a Pending application whose Manager step is Pending, in place.
 * action 1 → Manager Approved (application stays Pending for the CMD);
 * action 2 → Rejected (remark required) — back to the Rental Executive like a CMD reject.
 */
const applyManagerDecision = (doc, action, remark, user, at) => {
  if (action === 2 && !remark) throw badRequest("remark is required to reject");
  const steps = withManagerStep(doc.approvalSteps);
  const mgr = steps.find((s) => Number(s.role) === RENTAL_MANAGER_ROLE);
  Object.assign(mgr, {
    status: action === 1 ? "Approved" : "Rejected",
    by: user?.userName || ROLE_NAMES[RENTAL_MANAGER_ROLE],
    byUserId: userIdOf(user),
    at,
    remark: remark || "",
  });
  doc.approvalSteps = steps;
  doc.approvalHistory = [...(doc.approvalHistory || []), { ...historyEntry(action, user, at, remark), role: RENTAL_MANAGER_ROLE }];
  if (action === 2) {
    doc.status = "Rejected";
    doc.rejectReason = remark;
    doc.rejectedAt = at;
    doc.lastRejectReason = remark;
  }
  doc.updatedBy = user?.userName || "";
  doc.updatedAt = at;
  if (typeof doc.markModified === "function") {
    doc.markModified("approvalSteps");
    doc.markModified("approvalHistory");
  }
};
const historyEntry = (action, user, at, remark = "", changedFields) => ({
  action,
  actionLabel: ACTION_LABELS[action],
  role: Number(user?.userType) || null,
  by: user?.userName || "",
  byUserId: userIdOf(user),
  at,
  remark: remark || "",
  ...(changedFields ? { changedFields } : {}),
});

/** ✅ NEW — the Rental Manager may act only while the doc is Pending and their step is Pending */
const assertManagerPending = (doc, what) => {
  if (doc.status !== "Pending") throw badRequest(`${what} is no longer pending — CMD has already decided`);
  const st = managerApprovalStatusOf(doc);
  if (st !== "Pending") throw badRequest(`Rental Manager approval is already ${st || "closed"}`);
};

/**
 * CMD decision on a Pending doc (application / amount request), in place.
 * action 1 → Approved; 2 → Rejected (remark required).
 * ✅ NEW — opts.managerStep (applications type 1 / 4): the CMD does not wait for the Rental
 * Manager; a Manager step still Pending is marked Skipped (the Manager can no longer act).
 */
const applyCmdDecision = (doc, action, remark, user, at, opts = {}) => {
  if (action === 2 && !remark) throw badRequest("remark is required to reject");
  const withMgr = opts.managerStep !== false; // ✅ CHANGED — default on (amount / other amount too)
  const steps = withMgr ? withManagerStep(doc.approvalSteps) : plainSteps(doc.approvalSteps);
  const cmd = steps.find((s) => Number(s.role) === CMD_ROLE);
  if (cmd) Object.assign(cmd, { status: action === 1 ? "Approved" : "Rejected", by: user?.userName || "CMD", byUserId: userIdOf(user), at, remark: remark || "" });
  const mgr = withMgr ? steps.find((s) => Number(s.role) === RENTAL_MANAGER_ROLE) : null;
  if (mgr && mgr.status === "Pending") {
    Object.assign(mgr, { status: "Skipped", by: "", byUserId: null, at, remark: `Skipped — CMD ${action === 1 ? "approved" : "rejected"} before the Rental Manager` });
  }
  doc.approvalSteps = steps;
  doc.approvalHistory = [...(doc.approvalHistory || []), historyEntry(action, user, at, remark)];
  if (action === 1) {
    doc.status = "Approved";
    doc.cmdApprovedAt = at;
    doc.rejectReason = "";
    doc.rejectedAt = null;
  } else {
    doc.status = "Rejected";
    doc.rejectReason = remark;
    doc.rejectedAt = at;
    doc.lastRejectReason = remark;
  }
  doc.updatedBy = user?.userName || "";
  doc.updatedAt = at;
  if (typeof doc.markModified === "function") {
    doc.markModified("approvalSteps");
    doc.markModified("approvalHistory");
  }
};

/** edit of a Pending / Rejected doc: Rejected → Pending + resubmitCount (history 3), Pending → history 4 */
const applyResubmit = (doc, user, at, remark, changedFields, opts = {}) => {
  const wasRejected = doc.status === "Rejected";
  if (wasRejected) {
    doc.resubmitCount = (Number(doc.resubmitCount) || 0) + 1;
    doc.rejectReason = "";
    doc.rejectedAt = null;
  }
  doc.status = "Pending";
  doc.cmdApprovedAt = null;
  doc.approvalSteps = opts.managerStep === false ? executiveCmdSteps(user, at) : submittedApplicationSteps(user, at); // ✅ CHANGED — + Rental Manager step
  doc.approvalHistory = [...(doc.approvalHistory || []), historyEntry(wasRejected ? 3 : 4, user, at, remark, changedFields)];
  doc.updatedBy = user?.userName || "";
  doc.updatedAt = at;
  if (typeof doc.markModified === "function") {
    doc.markModified("approvalSteps");
    doc.markModified("approvalHistory");
  }
  return wasRejected;
};

// ── dates for mail ───────────────────────────────────────────
const pad = (n) => String(n).padStart(2, "0");
const fmtDate = (d) => {
  const x = d ? new Date(d) : null;
  return x && !Number.isNaN(x.getTime()) ? `${pad(x.getUTCDate())}-${pad(x.getUTCMonth() + 1)}-${x.getUTCFullYear()}` : "";
};
const fmtDateTime = (d) => {
  const x = d ? new Date(d) : null;
  return x && !Number.isNaN(x.getTime()) ? `${fmtDate(x)} ${pad(x.getUTCHours())}:${pad(x.getUTCMinutes())}` : "";
};

module.exports = {
  nowIST, round2, escapeRegex, badRequest, forbidden, notFound, isId, userIdOf, isSent,
  LICENSE_EB_ROLE, CMD_ROLE, RENTAL_MANAGER_ROLE, ROLE_NAMES, ACTION_LABELS, APPLICATION_TYPES, APPLICATION_DOCUMENTS,
  readAmount, readText, readJson, readDate, assertNotFutureDate, readAction, pdfFromReq, plainFile,
  readPropertyOwners, HOARDING_BOUNDARY_KEYS, plainHoardingBoundary, readHoardingBoundary, readFinancialYearAmounts, toYearObject, readOtherAmounts, otherAmountMode, readFlag, amountTotals,
  submittedSteps, presentSteps, historyEntry, applyCmdDecision, applyResubmit, fmtDate, fmtDateTime,
  submittedApplicationSteps, hasManagerApproval, withManagerStep, managerApprovalStatusOf, presentApplicationSteps, applyManagerDecision, assertManagerPending, // ✅ NEW
  isChennaiCity, cityFlowOf, requiredApplicationDocuments, SCAN_KEYS, // ✅ NEW — Chennai / other-city flows
  GST_RATE, readAmountExtras, // ✅ NEW — GST / LWF / DD beneficiaries of an amount request

};
