// ✅ NEW — pure helpers of the EB Master (no DB).
// Generic readers (text / date / action / PDF / errors) are reused from the license flow helpers.
const H = require("../../../utils/licenseFlowHelpers");

const { badRequest, isSent, isId, round2, userIdOf, ROLE_NAMES, ACTION_LABELS } = H;

const RENTAL_EXECUTIVE_ROLE = 1; // Rental Executive
const EB_ROLE = RENTAL_EXECUTIVE_ROLE; // Rental Executive (1)
const EB_EDITOR_ROLES = [RENTAL_EXECUTIVE_ROLE]; // ✅ CHANGED — only Rental Executive (1) can edit EB (Site Executive on 7 has no EB access)
const CMD_ROLE = 3;
const RENTAL_MANAGER_ROLE = 2;
const EB_BILL_CMD_LIMIT = 5000; // bill amount ≥ this → CMD, below → Rental Manager
const ENTRY_TYPES = { 1: "New", 2: "Existing" };

// application documents (form-data key → label); applicantPhoto is an image, the rest PDFs
const EB_DOCUMENTS = {
  applicationPDF: "Application PDF", // ✅ NEW — TNPDCL application (the app reads its details to fill the form)
  saleDeedPDF: "Sale Deed",
  consentLetterPDF: "Consent Letter From Owner",
  applicantPhoto: "Applicant Photo",
  applicantIdCopyPDF: "Copy of Applicant ID",
  gstCertificatePDF: "GST Registration Certificate",
};
// ✅ NEW — optional application documents (all others are mandatory)
const OPTIONAL_EB_DOCUMENTS = new Set(["gstCertificatePDF"]);
// ✅ NEW — mandatory for a New line only (optional for Existing)
const NEW_ONLY_EB_DOCUMENTS = new Set(["applicationPDF"]);
const IMAGE_KEYS = new Set(["applicantPhoto", "meterPhoto"]);

const EB_STATUS_TYPES = {
  1: "Application waiting for approval", // ✅ CHANGED — Rental Manager / CMD (see ebStatusNameOf)
  2: "Application approved",
  3: "Receipt uploaded",
  4: "Other Amount waiting for approval",
  5: "Other Amount approved",
  6: "Balance waiting for approval",
  7: "Balance approved",
  8: "Active",
};

// ── files ────────────────────────────────────────────────────
const isImageFile = (f) => f && (/^image\//.test(f.mimetype || "") || /\.(jpe?g|png|webp|gif)$/i.test(f.originalname || ""));
const imageFromReq = (req, key) => {
  const f = (req.files || []).find((x) => x.fieldname === key);
  if (!f) return undefined;
  if (!isImageFile(f)) throw badRequest(`${key} must be an image file`);
  return typeof req.processFile === "function" ? req.processFile(f) : null;
};
/** uploaded file of a key (image for applicantPhoto / meterPhoto, PDF otherwise); not uploaded → undefined */
const fileFromReq = (req, key) => (IMAGE_KEYS.has(key) ? imageFromReq(req, key) : H.pdfFromReq(req, key));

// ── readers ──────────────────────────────────────────────────
const readPhone = (v, label) => {
  const p = String(v ?? "").trim();
  if (!/^\d{10}$/.test(p)) throw badRequest(`${label} must be 10 digits`);
  return p;
};
const readPositive = (v, label) => {
  const n = Number(v);
  if (!isSent(v) || !Number.isFinite(n) || n <= 0) throw badRequest(`${label} must be greater than 0`);
  return round2(n);
};

/** entryType 1 New / 2 Existing; not sent → undefined */
const readEntryType = (body) => {
  if (!isSent(body?.entryType)) return undefined;
  const t = Number(body.entryType);
  if (![1, 2].includes(t)) throw badRequest("entryType must be 1 (New) or 2 (Existing)");
  return t;
};

/** mediaDetailIds: array / JSON string / "id1,id2" → unique ids; not sent → undefined */
const readFaceIds = (body) => {
  const v = body?.mediaDetailIds;
  if (v === undefined) return undefined;
  let arr;
  if (Array.isArray(v)) arr = v;
  else {
    const s = String(v ?? "").trim();
    if (s.startsWith("[")) {
      try {
        arr = JSON.parse(s);
      } catch {
        throw badRequest("mediaDetailIds must be a JSON array");
      }
    } else arr = s.split(",");
  }
  if (!Array.isArray(arr)) throw badRequest("mediaDetailIds must be an array");
  const ids = [...new Set(arr.map((x) => String(x ?? "").trim()).filter(Boolean))];
  if (!ids.length) throw badRequest("Select at least one face (mediaDetailIds)");
  ids.forEach((id) => {
    if (!isId(id)) throw badRequest(`mediaDetailId ${id} is not valid`);
  });
  return ids;
};

// ✅ NEW — Connection / Supply Type (replaces Category of Supply + Tariff Applied)
const SUPPLY_TYPES = ["Temporary Connection", "Permanent Connection", "Commercial Supply", "Industrial Supply", "Construction Purpose", "Other"];
/** supplyType: one of SUPPLY_TYPES (label, or its number 1-6); not sent → undefined */
const readSupplyType = (body) => {
  if (!isSent(body?.supplyType)) return undefined;
  const raw = String(body.supplyType).trim();
  const n = Number(raw);
  const v = Number.isInteger(n) && n >= 1 && n <= SUPPLY_TYPES.length ? SUPPLY_TYPES[n - 1] : SUPPLY_TYPES.find((t) => t.toLowerCase() === raw.toLowerCase());
  if (!v) throw badRequest(`supplyType must be one of ${SUPPLY_TYPES.join(", ")}`);
  return v;
};

/** phase 1 / 3; not sent → undefined */
const readPhase = (body) => {
  if (!isSent(body?.phase)) return undefined;
  const p = Number(body.phase);
  if (![1, 3].includes(p)) throw badRequest("phase must be 1 or 3");
  return p;
};

/** advance { payeeName, payeePhone, amount } (object / JSON string); not sent → undefined */
const readAdvance = (body) => {
  const raw = H.readJson(body, "advance");
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw badRequest("advance must be an object like {\"payeeName\":\"Ramesh\",\"payeePhone\":\"9876543210\",\"amount\":10000}");
  const payeeName = String(raw.payeeName ?? "").trim();
  if (!payeeName) throw badRequest("payeeName is required");
  return { payeeName, payeePhone: readPhone(raw.payeePhone, "payeePhone"), amount: readPositive(raw.amount, "amount") };
};

/** [{ name, amount }] checked: name, amount > 0, no name twice */
const readAmountItems = (items) => {
  const seen = new Set();
  return items.map((it, i) => {
    const name = String(it?.name ?? "").trim();
    if (!name) throw badRequest(`Item ${i + 1}: name is required`);
    const amount = Number(it?.amount);
    if (!isSent(it?.amount) || !Number.isFinite(amount) || amount <= 0) throw badRequest(`Item ${i + 1}: amount must be greater than 0`);
    const key = name.toLowerCase();
    if (seen.has(key)) throw badRequest(`Duplicate item name: ${name}`);
    seen.add(key);
    return { name, amount: round2(amount) };
  });
};
const readPayee = (payee) => {
  if (!payee || typeof payee !== "object" || Array.isArray(payee)) throw badRequest("payee must be an object like {\"payeeName\":\"Ramesh\",\"payeePhone\":\"9876543210\"}");
  const payeeName = String(payee.payeeName ?? "").trim();
  if (!payeeName) throw badRequest("payeeName is required");
  return { payeeName, payeePhone: readPhone(payee.payeePhone, "payeePhone") };
};

/**
 * Balance (New: the request, Existing: the paid record; the total EB amount is not asked): who gets how much, in ₹.
 * payee { payeeName, payeePhone } + items [{ name, amount }] + meterAmount with meterInvoicePDF.
 * balanceAmount = the sum of them. savedInvoice: invoice of the request being edited.
 * deduct: only for an older Existing line saved with the other amount taken off the items.
 */
const readBalanceRequest = (req, savedInvoice = null, deduct = 0) => {
  const body = req.body || {};
  const payee = H.readJson(body, "payee");
  const items = H.readJson(body, "items") ?? [];
  if (!Array.isArray(items)) throw badRequest("items must be an array");
  const clean = readAmountItems(items).map((it) => ({ ...it, percent: 0, fixed: true }));
  const who = readPayee(payee);
  const meterAmount = round2(H.readAmount(body, "meterAmount"));
  const total = round2(clean.reduce((s, it) => s + it.amount, meterAmount));
  if (!(total > 0)) throw badRequest("Add at least one item or the meter amount");
  if (total < deduct) throw badRequest(`Total (${total}) cannot be less than other amount paid (${deduct})`);
  const meterInvoicePDF = meterAmount > 0 ? H.plainFile(fileFromReq(req, "meterInvoicePDF") || savedInvoice) : null;
  if (meterAmount > 0 && !meterInvoicePDF) throw badRequest("meterInvoicePDF is required with the meter amount");
  return {
    ...who, items: clean, payeePercent: 0, payeeAmount: 0, payeeFixed: false, meterAmount, meterInvoicePDF,
    totalAmount: total, advancePaid: deduct, balanceAmount: round2(total - deduct),
  };
};
/** every balance request of a line, oldest first: the approved earlier ones, then the current one */
const balancesOf = (d) => [...(d?.earlierBalances || []), d?.balanceRequest].filter(Boolean);
/** older requests entered with a total: the other amount taken off the sum of the items; 0 otherwise */
const balanceDeduction = (b) => {
  const sum = (b?.items || []).reduce((s, it) => s + (Number(it.amount) || 0), (Number(b?.payeeAmount) || 0) + (Number(b?.meterAmount) || 0));
  return Math.max(0, round2(sum - (Number(b?.balanceAmount) || 0)));
};

const CONNECTION_KEYS = ["serviceConnectionNumber", "meterNumber", "registeredMobileNumber", "accountHolderName", "bankName", "accountNumber", "ifsc"];
/** connection fields sent (ifsc upper-cased + checked) */
const readConnection = (body) => {
  const out = {};
  CONNECTION_KEYS.forEach((k) => {
    const v = H.readText(body, k);
    if (v !== undefined) out[k] = v;
  });
  if (out.ifsc) {
    out.ifsc = out.ifsc.toUpperCase();
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(out.ifsc)) throw badRequest("ifsc is invalid");
  }
  // optional here: older app versions and lines saved before this field do not have it
  if (out.registeredMobileNumber && !/^[6-9]\d{9}$/.test(out.registeredMobileNumber)) throw badRequest("registeredMobileNumber must be a valid 10-digit mobile number");
  return out;
};
const checkConnection = (c) => {
  ["serviceConnectionNumber", "meterNumber", "bankName", "accountNumber", "ifsc"].forEach((k) => {
    if (!c[k]) throw badRequest(`${k} is required`);
  });
};

// ── approval ─────────────────────────────────────────────────
/** steps on submit: submitter (role 7 / ✅ 1) Approved → approver Pending */
const submitterRole = (user) => (EB_EDITOR_ROLES.includes(Number(user?.userType)) ? Number(user.userType) : EB_ROLE); // ✅ NEW
const submitSteps = (user, at, approverRole = CMD_ROLE) => [
  { role: submitterRole(user), roleName: ROLE_NAMES[submitterRole(user)], status: "Approved", by: user?.userName || "", byUserId: userIdOf(user), at, remark: "" },
  { role: approverRole, roleName: ROLE_NAMES[approverRole], status: "Pending", by: "", byUserId: null, at: null, remark: "" },
];
const historyEntry = H.historyEntry;
const touch = (block, user, at, paths) => {
  block.updatedBy = user?.userName || "";
  block.updatedAt = at;
  if (typeof block.markModified === "function") paths.forEach((p) => block.markModified(p));
};

// ── ✅ NEW — Rental Manager step (New line: application / advance / balance; bills unchanged) ──
// Executive (submitter) → Rental Manager Pending → CMD Pending. The Manager approves first (block stays
// Pending for the CMD); the CMD can also decide directly — a Manager step still Pending becomes Skipped.
const STAGE_FLOW = { managerStep: true };
const plainSteps = (steps) => (steps || []).map((s) => (s && s.toObject ? s.toObject() : { ...s }));
const managerPendingStep = () => ({
  role: RENTAL_MANAGER_ROLE, roleName: ROLE_NAMES[RENTAL_MANAGER_ROLE], status: "Pending", by: "", byUserId: null, at: null, remark: "",
});
/** steps with a Rental Manager step (inserted before the CMD step when missing — blocks saved before this step) */
const withManagerStep = (steps) => {
  const out = plainSteps(steps);
  if (out.some((s) => Number(s.role) === RENTAL_MANAGER_ROLE)) return out;
  const cmdAt = out.findIndex((s) => Number(s.role) === CMD_ROLE);
  out.splice(cmdAt < 0 ? out.length : cmdAt, 0, managerPendingStep());
  return out;
};
/** steps on submit of a stage: submitter Approved → Rental Manager Pending → CMD Pending */
const stageSteps = (user, at) => {
  const [sub, cmd] = submitSteps(user, at, CMD_ROLE);
  return [sub, managerPendingStep(), cmd];
};
/**
 * Rental Manager status of a stage block: Pending / Approved / Rejected / Skipped; "" when there is none
 * (Existing line, or decided before this step existed). A Pending block saved before reads Pending.
 */
const managerStatusOf = (block) => {
  if (!block || !block.status || block.status === "Existing") return "";
  const step = (block.approvalSteps || []).find((s) => Number(s.role) === RENTAL_MANAGER_ROLE);
  if (step) return step.status || "";
  return block.status === "Pending" ? "Pending" : "";
};
/** response steps of a stage block: + a virtual Manager step for an older Pending block */
const presentStageSteps = (block) => (block?.status === "Pending" ? withManagerStep(block.approvalSteps) : plainSteps(block?.approvalSteps));
/** Rental Manager decision on a Pending stage block (in place). 1 → Manager Approved (block stays Pending for the CMD); 2 → Rejected */
const managerDecide = (block, action, remark, user, at) => {
  if (action === 2 && !remark) throw badRequest("remark is required to reject");
  const steps = withManagerStep(block.approvalSteps);
  const mgr = steps.find((s) => Number(s.role) === RENTAL_MANAGER_ROLE);
  Object.assign(mgr, { status: action === 1 ? "Approved" : "Rejected", by: user?.userName || ROLE_NAMES[RENTAL_MANAGER_ROLE], byUserId: userIdOf(user), at, remark: remark || "" });
  block.approvalSteps = steps;
  block.approvalHistory = [...(block.approvalHistory || []), { ...historyEntry(action, user, at, remark), role: RENTAL_MANAGER_ROLE }];
  if (action === 2) {
    block.status = "Rejected";
    block.rejectReason = remark;
    block.rejectedAt = at;
    block.lastRejectReason = remark;
  }
  touch(block, user, at, ["approvalSteps", "approvalHistory"]);
};

/**
 * approver decision on a Pending block (in place). action 1 → Approved; 2 → Rejected (remark required)
 * ✅ NEW — opts.managerStep (stages): the CMD step is decided and a Manager step still Pending becomes Skipped.
 * Without opts (bills) — unchanged.
 */
const decide = (block, action, remark, user, at, opts = {}) => {
  if (action === 2 && !remark) throw badRequest("remark is required to reject");
  const steps = opts.managerStep ? withManagerStep(block.approvalSteps) : (block.approvalSteps || []).map((s) => (s.toObject ? s.toObject() : { ...s }));
  const step = opts.managerStep
    ? steps.find((s) => Number(s.role) === CMD_ROLE)
    : steps.find((s) => s.status === "Pending" && Number(s.role) !== EB_ROLE);
  if (step) Object.assign(step, { status: action === 1 ? "Approved" : "Rejected", by: user?.userName || "", byUserId: userIdOf(user), at, remark: remark || "" });
  const mgr = opts.managerStep ? steps.find((s) => Number(s.role) === RENTAL_MANAGER_ROLE) : null;
  if (mgr && mgr.status === "Pending") {
    Object.assign(mgr, { status: "Skipped", by: "", byUserId: null, at, remark: `Skipped — CMD ${action === 1 ? "approved" : "rejected"} before the Rental Manager` });
  }
  block.approvalSteps = steps;
  block.approvalHistory = [...(block.approvalHistory || []), historyEntry(action, user, at, remark)];
  if (action === 1) {
    block.status = "Approved";
    block.approvedAt = at;
    block.rejectReason = "";
    block.rejectedAt = null;
  } else {
    block.status = "Rejected";
    block.rejectReason = remark;
    block.rejectedAt = at;
    block.lastRejectReason = remark;
  }
  touch(block, user, at, ["approvalSteps", "approvalHistory"]);
};

/** edit of a Pending / Rejected block: Rejected → Pending + resubmitCount (history 3), Pending → history 4 */
const resubmit = (block, user, at, remark, changedFields, approverRole = CMD_ROLE, opts = {}) => {
  const wasRejected = block.status === "Rejected";
  if (wasRejected) {
    block.resubmitCount = (Number(block.resubmitCount) || 0) + 1;
    block.rejectReason = "";
    block.rejectedAt = null;
  }
  block.status = "Pending";
  block.approvedAt = null;
  block.approvalSteps = opts.managerStep ? stageSteps(user, at) : submitSteps(user, at, approverRole); // ✅ + Rental Manager step (stages)
  block.approvalHistory = [...(block.approvalHistory || []), historyEntry(wasRejected ? 3 : 4, user, at, remark || "", changedFields)];
  touch(block, user, at, ["approvalSteps", "approvalHistory"]);
  return wasRejected;
};

/** fresh approval block fields (new request) */
const newBlock = (user, at, approverRole = CMD_ROLE, opts = {}) => ({
  status: "Pending",
  approvalSteps: opts.managerStep ? stageSteps(user, at) : submitSteps(user, at, approverRole), // ✅ + Rental Manager step (stages)
  approvalHistory: [],
  approvedAt: null,
  rejectReason: "",
  rejectedAt: null,
  lastRejectReason: "",
  resubmitCount: 0,
  updatedBy: user?.userName || "",
  updatedAt: at,
});

// ✅ NEW — receipt amount = the CMD-approved application fee (receiptAmount no longer entered; older 0 → fee)
const receiptAmountOf = (d) => Number(d?.receipt?.receiptAmount) || Number(d?.application?.applicationFee) || 0;

// ── status ───────────────────────────────────────────────────
/** EB line → ebStatusType 1–8 */
const ebStatusTypeOf = (d) => {
  if (!d) return null;
  // a balance request added after the line became Active: back to 6 until it is approved
  if (d.lineStatus === "Active" && !(d.earlierBalances?.length && d.balanceRequest?.status !== "Approved")) return 8;
  if (d.balanceRequest?.status) return d.balanceRequest.status === "Approved" ? 7 : 6;
  if (d.advanceRequest?.status) return d.advanceRequest.status === "Approved" ? 5 : 4;
  if (d.receipt?.uploadedAt) return 3;
  if (d.application?.status === "Approved") return 2;
  return 1;
};
const NEXT_ACTION = {
  2: "Upload receipt",
  3: "Send other amount request",
  5: "Send balance request",
  7: "Save connection details",
  8: "Add EB bill",
};
// ✅ CHANGED — Manager step Pending → "Waiting for Rental Manager approval"; Manager approved → "Waiting for CMD approval"
const waitingFor = (block) => (managerStatusOf(block) === "Pending" ? "Rental Manager" : "CMD");
// ✅ NEW — status name of a line: a pending request says who it waits for, a rejected one says rejected
const STAGE_OF_STATUS = { 1: ["Application", "application"], 4: ["Other Amount", "advanceRequest"], 6: ["Balance", "balanceRequest"] };
const ebStatusNameOf = (d) => {
  const t = ebStatusTypeOf(d);
  const stage = STAGE_OF_STATUS[t];
  if (!stage || d?.entryType === 2) return EB_STATUS_TYPES[t] || "";
  const b = d[stage[1]];
  if (b?.status === "Rejected") return `${stage[0]} rejected`;
  if (b?.status === "Pending") return `${stage[0]} waiting for ${waitingFor(b)} approval`;
  return EB_STATUS_TYPES[t] || "";
};
const nextActionOf = (d) => {
  const t = ebStatusTypeOf(d);
  if (t === 1) return d.application?.status === "Rejected" ? "Edit & resubmit application" : `Waiting for ${waitingFor(d.application)} approval (application)`;
  if (t === 4) return d.advanceRequest?.status === "Rejected" ? "Edit & resubmit other amount" : `Waiting for ${waitingFor(d.advanceRequest)} approval (other amount)`;
  if (t === 6) return d.balanceRequest?.status === "Rejected" ? "Edit & resubmit balance" : `Waiting for ${waitingFor(d.balanceRequest)} approval (balance)`;
  if (t === 8 && d.landownerPlan) return d.landownerPlan.active ? "EB bills are created automatically" : "Landowner EB Payment is stopped";
  return NEXT_ACTION[t] || "";
};

/** application fee + advance + balance of a line */
const overallOf = (d) => {
  const fee = Number(d?.application?.applicationFee) || 0;
  const advance = Number(d?.advanceRequest?.amount) || 0;
  const balance = balancesOf(d).reduce((s, b) => s + (Number(b.balanceAmount) || 0), 0);
  return {
    applicationFee: round2(fee),
    advanceAmount: round2(advance),
    balanceAmount: round2(balance),
    totalAmount: round2(advance + balance),
    grandTotal: round2(fee + advance + balance),
  };
};

// ── bill ─────────────────────────────────────────────────────
const billApprovalRole = (amount) => (Number(amount) >= EB_BILL_CMD_LIMIT ? CMD_ROLE : RENTAL_MANAGER_ROLE);
// landowner bill (EbLandownerController): waits for the Rental Executive first, or was skipped by them
const LANDOWNER_BILL = "landowner";
const EXECUTIVE_PENDING = "Executive Pending";
const SKIPPED = "Skipped";
const isLandownerBill = (b) => b?.billType === LANDOWNER_BILL;
/** date that decides the bill month: month of billToDate; landowner bills are made on their first day → month of billFromDate */
const billMonthDate = (b) => (isLandownerBill(b) ? b.billFromDate : b.billToDate);
const DAY_MS = 86400000;
const billDaysOf = (from, to) => Math.round((new Date(to) - new Date(from)) / DAY_MS) + 1;

module.exports = {
  SUPPLY_TYPES, readSupplyType, OPTIONAL_EB_DOCUMENTS, NEW_ONLY_EB_DOCUMENTS, // ✅ NEW
  EB_ROLE, RENTAL_EXECUTIVE_ROLE, EB_EDITOR_ROLES, CMD_ROLE, RENTAL_MANAGER_ROLE, EB_BILL_CMD_LIMIT, ENTRY_TYPES, EB_DOCUMENTS, EB_STATUS_TYPES, ROLE_NAMES, ACTION_LABELS,
  fileFromReq, imageFromReq, readPhone, readPositive, readEntryType, readFaceIds, readPhase, readAdvance, readBalanceRequest, balancesOf, balanceDeduction,
  CONNECTION_KEYS, readConnection, checkConnection,
  submitSteps, decide, resubmit, newBlock,
  STAGE_FLOW, stageSteps, withManagerStep, managerStatusOf, presentStageSteps, managerDecide, // ✅ NEW — Rental Manager step
  ebStatusTypeOf, ebStatusNameOf, nextActionOf, overallOf, billApprovalRole, billDaysOf, receiptAmountOf,
  LANDOWNER_BILL, EXECUTIVE_PENDING, SKIPPED, isLandownerBill, billMonthDate,
};
