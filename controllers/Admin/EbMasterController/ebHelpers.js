// ✅ NEW — pure helpers of the EB Master (no DB).
// Generic readers (text / date / action / PDF / errors) are reused from the license flow helpers.
const H = require("../../../utils/licenseFlowHelpers");

const { badRequest, isSent, isId, round2, userIdOf, ROLE_NAMES, ACTION_LABELS } = H;

const EB_ROLE = 7; // License & EB Executive
const RENTAL_EXECUTIVE_ROLE = 1; // ✅ NEW — Rental Executive: same EB flow as the License & EB Executive
const EB_EDITOR_ROLES = [EB_ROLE, RENTAL_EXECUTIVE_ROLE]; // ✅ NEW — who can create / edit / request in the EB flow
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

/** advance { payeeName, payeePhone, amount, totalAmount? } (object / JSON string); not sent → undefined
 *  ✅ NEW — totalAmount: the full EB amount known at advance time (e.g. 50000 total, 10000 advance); ≥ amount */
const readAdvance = (body) => {
  const raw = H.readJson(body, "advance");
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw badRequest("advance must be an object like {\"payeeName\":\"Ramesh\",\"payeePhone\":\"9876543210\",\"amount\":10000}");
  const payeeName = String(raw.payeeName ?? "").trim();
  if (!payeeName) throw badRequest("payeeName is required");
  const out = { payeeName, payeePhone: readPhone(raw.payeePhone, "payeePhone"), amount: readPositive(raw.amount, "amount") };
  if (isSent(raw.totalAmount) && String(raw.totalAmount).trim() !== "") {
    out.totalAmount = readPositive(raw.totalAmount, "totalAmount");
    if (out.totalAmount < out.amount) throw badRequest("totalAmount must be greater than or equal to the other amount");
  }
  return out;
};

/**
 * ✅ NEW — percentage split of the balance (advance sent with a totalAmount):
 * balance due = totalAmount − advance; items [{ name, percent }] must add up to exactly 100 %.
 * amount of each item = due × percent / 100 (2 decimals); the last item takes the rounding difference,
 * so Σ amounts = due exactly (never more).
 * ✅ NEW — reservedPercent: the Payment Receiver's own share; receiver + items must add up to 100 %,
 * the receiver's amount (due × reservedPercent / 100) is kept out of the items.
 */
const splitByPercent = (items, due, reservedPercent = 0) => {
  const seen = new Set();
  const rows = items.map((it, i) => {
    const name = String(it?.name ?? "").trim();
    if (!name) throw badRequest(`Item ${i + 1}: name is required`);
    const percent = Number(it?.percent);
    if (!isSent(it?.percent) || !Number.isFinite(percent) || percent <= 0 || percent > 100) {
      throw badRequest(`Item ${i + 1}: percent must be greater than 0 and at most 100`);
    }
    const key = name.toLowerCase();
    if (seen.has(key)) throw badRequest(`Duplicate item name: ${name}`);
    seen.add(key);
    return { name, percent: round2(percent) };
  });
  const reserved = round2(Number(reservedPercent) || 0);
  const sum = round2(rows.reduce((s, r) => s + r.percent, 0) + reserved);
  if (sum !== 100) throw badRequest(`Percentages must add up to 100% (now ${sum}%)`);
  const reservedAmount = round2((due * reserved) / 100);
  let used = 0;
  return rows.map((r, i) => {
    const amount = i === rows.length - 1 ? round2(due - reservedAmount - used) : round2((due * r.percent) / 100);
    used = round2(used + amount);
    return { ...r, amount };
  });
};

/**
 * ✅ NEW — split of the balance where some shares are fixed amounts (₹) and the others percentages.
 * items: [{ name, percent }] (percentage) or [{ name, amount }] (fixed — no percent sent);
 * payee: { amount } (fixed) or { percent } (0 = no share). Receiver + items must tally exactly with the balance:
 * % share = due × % / 100; the last % share takes a rounding difference of at most 1 paisa per % share.
 * Returns { items: [{ name, amount, percent (0 when fixed), fixed }], payeeAmount }.
 */
const splitMixed = (items, due, payee = {}) => {
  const seen = new Set();
  const rows = items.map((it, i) => {
    const name = String(it?.name ?? "").trim();
    if (!name) throw badRequest(`Item ${i + 1}: name is required`);
    const key = name.toLowerCase();
    if (seen.has(key)) throw badRequest(`Duplicate item name: ${name}`);
    seen.add(key);
    if (isFixedShare(it)) {
      const amount = Number(it.amount);
      if (!Number.isFinite(amount) || amount <= 0) throw badRequest(`Item ${i + 1}: amount must be greater than 0`);
      return { name, amount: round2(amount), percent: 0, fixed: true };
    }
    const percent = Number(it?.percent);
    if (!isSent(it?.percent) || !Number.isFinite(percent) || percent <= 0 || percent > 100) {
      throw badRequest(`Item ${i + 1}: percent must be greater than 0 and at most 100`);
    }
    return { name, amount: round2((due * percent) / 100), percent: round2(percent), fixed: false };
  });
  const payeeAmount = payee.fixed ? round2(payee.amount) : round2((due * (payee.percent || 0)) / 100);
  const pctRows = rows.filter((r) => !r.fixed);
  if (!payee.fixed && payee.percent > 0) pctRows.unshift(null); // the receiver's % share counts as a % share
  const sum = () => round2(payeeAmount + rows.reduce((s, r) => s + r.amount, 0));
  const diff = round2(due - sum());
  const last = rows.filter((r) => !r.fixed).pop();
  if (diff !== 0 && last && Math.abs(diff) <= 0.01 * pctRows.length + 1e-9) last.amount = round2(last.amount + diff);
  if (sum() !== due) throw badRequest(`Receiver + distribution must add up to the Balance Amount ${due} (now ${sum()})`);
  return { items: rows, payeeAmount };
};
/** an item / payee entered as a fixed amount: amount sent and no percent */
const isFixedShare = (it) => (!isSent(it?.percent) || String(it.percent).trim() === "") && isSent(it?.amount) && String(it.amount).trim() !== "";

/**
 * balance: payee { payeeName, payeePhone } + items [{ name, amount }] (objects / JSON strings).
 * Not sent (neither payee nor items) → undefined. total = Σ items, balance = total − advancePaid.
 * ✅ NEW — advanceTotal > 0 (advance sent with a totalAmount): items [{ name, percent }] split
 * balance = advanceTotal − advancePaid (see splitByPercent); total = advanceTotal.
 */
const readBalance = (body, advancePaid = 0, advanceTotal = 0) => {
  const payee = H.readJson(body, "payee");
  const items = H.readJson(body, "items");
  if (payee === undefined && items === undefined) return undefined;
  if (!Array.isArray(items) || !items.length) throw badRequest("Add at least one item");
  if (advanceTotal > 0) {
    const due = round2(advanceTotal - advancePaid);
    if (!(due > 0)) throw badRequest("Nothing left to pay — the other amount covers the total amount");
    if (!payee || typeof payee !== "object" || Array.isArray(payee)) throw badRequest("payee must be an object like {\"payeeName\":\"Ramesh\",\"payeePhone\":\"9876543210\"}");
    // ✅ NEW — payee.payeePercent: the receiver's own share (optional, 0 – below 100); receiver + items = 100 %
    let payeePercent = 0;
    if (isSent(payee.payeePercent) && String(payee.payeePercent).trim() !== "") {
      payeePercent = Number(payee.payeePercent);
      if (!Number.isFinite(payeePercent) || payeePercent < 0 || payeePercent >= 100) {
        throw badRequest("payeePercent must be 0 or more and below 100");
      }
      payeePercent = round2(payeePercent);
    }
    // ✅ NEW — payee.payeeAmount (no payeePercent): the receiver's share as a fixed amount (₹), below the balance
    const payeeFixed = !(payeePercent > 0) && isSent(payee.payeeAmount) && String(payee.payeeAmount).trim() !== "" && Number(payee.payeeAmount) !== 0;
    let payeeFixedAmount = 0;
    if (payeeFixed) {
      payeeFixedAmount = Number(payee.payeeAmount);
      if (!Number.isFinite(payeeFixedAmount) || payeeFixedAmount < 0 || payeeFixedAmount >= due) throw badRequest("payeeAmount must be 0 or more and below the balance amount");
      payeeFixedAmount = round2(payeeFixedAmount);
    }
    const anyFixed = payeeFixed || items.some(isFixedShare);
    // ✅ NEW — one way for the whole split: every share a percentage, or every share a fixed amount (₹)
    if (anyFixed && (!items.every(isFixedShare) || payeePercent > 0)) {
      throw badRequest("Enter every share as a percentage or every share as a fixed amount — not both");
    }
    // only percentages → unchanged; any fixed amount (₹) → mixed split (receiver + items = the balance)
    const mixed = anyFixed ? splitMixed(items, due, { fixed: payeeFixed, amount: payeeFixedAmount, percent: payeePercent }) : null;
    const split = mixed ? mixed.items : splitByPercent(items, due, payeePercent);
    const payeeName = String(payee.payeeName ?? "").trim();
    if (!payeeName) throw badRequest("payeeName is required");
    const payeePhone = readPhone(payee.payeePhone, "payeePhone");
    return {
      payeeName, payeePhone, items: split, totalAmount: round2(advanceTotal), advancePaid: round2(advancePaid), balanceAmount: due,
      payeePercent: payeeFixed ? 0 : payeePercent, payeeAmount: mixed ? mixed.payeeAmount : round2((due * payeePercent) / 100), // ✅ NEW
      payeeFixed, // ✅ NEW
    };
  }
  const seen = new Set();
  const clean = items.map((it, i) => {
    const name = String(it?.name ?? "").trim();
    if (!name) throw badRequest(`Item ${i + 1}: name is required`);
    const amount = Number(it?.amount);
    if (!isSent(it?.amount) || !Number.isFinite(amount) || amount <= 0) throw badRequest(`Item ${i + 1}: amount must be greater than 0`);
    const key = name.toLowerCase();
    if (seen.has(key)) throw badRequest(`Duplicate item name: ${name}`);
    seen.add(key);
    return { name, amount: round2(amount) };
  });
  if (!payee || typeof payee !== "object" || Array.isArray(payee)) throw badRequest("payee must be an object like {\"payeeName\":\"Ramesh\",\"payeePhone\":\"9876543210\"}");
  const payeeName = String(payee.payeeName ?? "").trim();
  if (!payeeName) throw badRequest("payeeName is required");
  const payeePhone = readPhone(payee.payeePhone, "payeePhone");
  return { payeeName, payeePhone, items: clean, ...balanceTotals(clean, advancePaid) };
};
const balanceTotals = (items, advancePaid = 0) => {
  const totalAmount = round2((items || []).reduce((s, it) => s + (Number(it.amount) || 0), 0));
  const paid = round2(advancePaid);
  if (totalAmount < paid) throw badRequest(`Total (${totalAmount}) cannot be less than other amount paid (${paid})`);
  return { totalAmount, advancePaid: paid, balanceAmount: round2(totalAmount - paid) };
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
  if (d.lineStatus === "Active") return 8;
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
  return NEXT_ACTION[t] || "";
};

/** application fee + advance + balance of a line */
const overallOf = (d) => {
  const fee = Number(d?.application?.applicationFee) || 0;
  const advance = Number(d?.advanceRequest?.amount) || 0;
  const total = Number(d?.balanceRequest?.totalAmount) || 0;
  const balance = Number(d?.balanceRequest?.balanceAmount) || 0;
  return {
    applicationFee: round2(fee),
    advanceAmount: round2(advance),
    balanceAmount: round2(balance),
    totalAmount: round2(total || advance),
    grandTotal: round2(fee + (total || advance)),
  };
};

// ── bill ─────────────────────────────────────────────────────
const billApprovalRole = (amount) => (Number(amount) >= EB_BILL_CMD_LIMIT ? CMD_ROLE : RENTAL_MANAGER_ROLE);
const DAY_MS = 86400000;
const billDaysOf = (from, to) => Math.round((new Date(to) - new Date(from)) / DAY_MS) + 1;

module.exports = {
  SUPPLY_TYPES, readSupplyType, OPTIONAL_EB_DOCUMENTS, NEW_ONLY_EB_DOCUMENTS, // ✅ NEW
  EB_ROLE, RENTAL_EXECUTIVE_ROLE, EB_EDITOR_ROLES, CMD_ROLE, RENTAL_MANAGER_ROLE, EB_BILL_CMD_LIMIT, ENTRY_TYPES, EB_DOCUMENTS, EB_STATUS_TYPES, ROLE_NAMES, ACTION_LABELS,
  fileFromReq, imageFromReq, readPhone, readPositive, readEntryType, readFaceIds, readPhase, readAdvance, readBalance, splitByPercent, splitMixed, balanceTotals,
  CONNECTION_KEYS, readConnection, checkConnection,
  submitSteps, decide, resubmit, newBlock,
  STAGE_FLOW, stageSteps, withManagerStep, managerStatusOf, presentStageSteps, managerDecide, // ✅ NEW — Rental Manager step
  ebStatusTypeOf, ebStatusNameOf, nextActionOf, overallOf, billApprovalRole, billDaysOf, receiptAmountOf,
};
