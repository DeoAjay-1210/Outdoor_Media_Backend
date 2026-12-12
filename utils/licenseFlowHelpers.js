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
const userIdOf = (user) => (isId(user?._id) ? user._id : null);
const isSent = (v) => v !== undefined && v !== null && v !== "";

// ✅ CHANGED — the License & EB Executive login (7) is removed; the Rental Executive (1) creates / edits License + EB.
const LICENSE_EB_ROLE = 1;
const CMD_ROLE = 3;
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
};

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
  if (!isPdfFile(f)) throw badRequest(`${key} must be a PDF file`);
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
  return keys
    .map((k) => {
      const year = String(k).trim();
      const m = FY_KEY.exec(year);
      if (!m || Number(m[2]) !== Number(m[1]) + 1) throw badRequest(`financialYearAmounts key must be like 2026-2027 (got ${k})`);
      const amount = Number(raw[k]);
      if (!Number.isFinite(amount) || amount <= 0) throw badRequest(`financialYearAmounts[${year}] must be more than 0`);
      return { year, amount: round2(amount) };
    })
    .sort((a, b) => a.year.localeCompare(b.year));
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
 * [{ name, phoneNumber, amount, distribution: [{ name, amount }] }] → cleaned; not sent → undefined.
 * name + amount > 0 required; phoneNumber optional (10 digits); distribution optional,
 * its total must equal the person's amount.
 */
const readOtherAmounts = (body) => {
  const raw = readJson(body, "otherAmounts");
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw badRequest("otherAmounts must be an array");
  return raw.map((p, i) => {
    const label = `otherAmounts[${i}]`;
    const name = String(p?.name ?? "").trim();
    const amount = Number(p?.amount);
    if (!name || !Number.isFinite(amount) || amount <= 0) throw badRequest(`${label}: name and amount are required`);
    const phoneNumber = String(p?.phoneNumber ?? "").trim();
    if (phoneNumber && !/^\d{10}$/.test(phoneNumber)) throw badRequest(`${label}: phoneNumber must be 10 digits`);
    const distRaw = p?.distribution ?? [];
    if (!Array.isArray(distRaw)) throw badRequest(`${label}: distribution must be an array`);
    const distribution = distRaw.map((d, j) => {
      const dName = String(d?.name ?? "").trim();
      const dAmount = Number(d?.amount);
      if (!dName || !Number.isFinite(dAmount) || dAmount <= 0) throw badRequest(`${label}.distribution[${j}]: name and amount are required`);
      return { name: dName, amount: round2(dAmount) };
    });
    if (distribution.length) {
      const total = round2(distribution.reduce((s, d) => s + d.amount, 0));
      if (total !== round2(amount)) throw badRequest(`${label}: distribution total (${total}) must equal amount (${round2(amount)})`);
    }
    return { name, phoneNumber, amount: round2(amount), distribution };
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

/** totals of an amount request */
const amountTotals = ({ financialYearAmounts = [], otherAmounts = [], flagAmountEnabled = 0, flagAmount = 0 }) => {
  const licenseAmount = round2(financialYearAmounts.reduce((s, r) => s + (Number(r.amount) || 0), 0));
  const otherAmount = round2(otherAmounts.reduce((s, p) => s + (Number(p.amount) || 0), 0));
  const flag = Number(flagAmountEnabled) === 1 ? round2(flagAmount) : 0;
  return { licenseAmount, otherAmount, totalAmount: round2(licenseAmount + otherAmount + flag) };
};

// ── approval ─────────────────────────────────────────────────
/** steps on submit: Rental Executive (1) Created (submitter — only the CMD approves), CMD Pending */
const submittedSteps = (user, at) => [
  { role: LICENSE_EB_ROLE, roleName: ROLE_NAMES[LICENSE_EB_ROLE], status: "Created", by: user?.userName || "", byUserId: userIdOf(user), at, remark: "" },
  { role: CMD_ROLE, roleName: ROLE_NAMES[CMD_ROLE], status: "Pending", by: "", byUserId: null, at: null, remark: "" },
];
/**
 * ✅ NEW — approval steps for a response: the submitter (non-CMD) step reads "Created"
 * (records saved before the change stored "Approved"); the CMD step is unchanged.
 */
const presentSteps = (steps) =>
  (steps || []).map((s) => {
    const o = s && s.toObject ? s.toObject() : { ...s };
    if (Number(o.role) !== CMD_ROLE && o.status === "Approved") o.status = "Created";
    return o;
  });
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

/**
 * CMD decision on a Pending doc (application / amount request), in place.
 * action 1 → Approved; 2 → Rejected (remark required).
 */
const applyCmdDecision = (doc, action, remark, user, at) => {
  if (action === 2 && !remark) throw badRequest("remark is required to reject");
  const steps = (doc.approvalSteps || []).map((s) => (s.toObject ? s.toObject() : { ...s }));
  const cmd = steps.find((s) => Number(s.role) === CMD_ROLE);
  if (cmd) Object.assign(cmd, { status: action === 1 ? "Approved" : "Rejected", by: user?.userName || "CMD", byUserId: userIdOf(user), at, remark: remark || "" });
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
const applyResubmit = (doc, user, at, remark, changedFields) => {
  const wasRejected = doc.status === "Rejected";
  if (wasRejected) {
    doc.resubmitCount = (Number(doc.resubmitCount) || 0) + 1;
    doc.rejectReason = "";
    doc.rejectedAt = null;
  }
  doc.status = "Pending";
  doc.cmdApprovedAt = null;
  doc.approvalSteps = submittedSteps(user, at);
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
  LICENSE_EB_ROLE, CMD_ROLE, ROLE_NAMES, ACTION_LABELS, APPLICATION_TYPES, APPLICATION_DOCUMENTS,
  readAmount, readText, readJson, readDate, readAction, pdfFromReq, plainFile,
  readPropertyOwners, readFinancialYearAmounts, toYearObject, readOtherAmounts, readFlag, amountTotals,
  submittedSteps, presentSteps, historyEntry, applyCmdDecision, applyResubmit, fmtDate, fmtDateTime,
};
