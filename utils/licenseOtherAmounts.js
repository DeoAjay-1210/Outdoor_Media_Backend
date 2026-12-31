// ✅ NEW — pure helpers of the License "Other Amounts" step (between Payment Receipt and Amount Request).
// No DB here.
const H = require("./licenseFlowHelpers");

const { badRequest, round2, readJson, isSent } = H;

/** mandatory persons of every Other Amount request (in this order) */
const DEFAULT_OTHER_AMOUNT_PERSONS = ["AE", "AEE", "EE", "ZO", "RI", "AC", "DC", "ADDITIONAL"];
// ✅ NEW — default persons of non-Chennai cities (AE is shared)
const OTHER_CITY_OTHER_AMOUNT_PERSONS = ["CTPO", "ATPO", "AE", "OTHERS"];
/** every default person, in display order (Chennai first, then the other-city ones) */
const ALL_DEFAULT_PERSONS = [...new Set([...DEFAULT_OTHER_AMOUNT_PERSONS, ...OTHER_CITY_OTHER_AMOUNT_PERSONS])];
const OTHER_AMOUNT_STATUSES = ["Pending", "Approved", "Rejected", "Withdrawn"];
/** statuses of a request that still belongs to the current license cycle (not withdrawn) */
const LIVE_OTHER_AMOUNT_STATUSES = ["Pending", "Approved", "Rejected"];

const keyOf = (name) => String(name ?? "").trim().toUpperCase();
const isDefaultPerson = (name) => ALL_DEFAULT_PERSONS.includes(keyOf(name));
/** "zo" → "ZO" for default persons; other names kept as typed (trimmed, single spaces) */
const cleanPersonName = (name) => {
  const n = String(name ?? "").trim().replace(/\s+/g, " ");
  return isDefaultPerson(n) ? keyOf(n) : n;
};

/**
 * persons: [{ name, amount }] (array or JSON string) → [{ name, amount, isDefault }]
 * Default persons are shown by default but can be removed by the user (a sent default person may have
 * amount 0, e.g. "-" for ZO); an added person needs a name and an amount > 0; names are unique
 * (case-insensitive); the total must be more than 0.
 * Defaults come first in their fixed order, then the added persons in the sent order.
 * Not sent → undefined.
 */
const readOtherAmountPersons = (body, { requireDefaults = true } = {}) => {
  const raw = readJson(body, "persons");
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw badRequest('persons must be an array like [{"name":"AE","amount":5000}]');
  const seen = new Map();
  raw.forEach((p, i) => {
    const name = cleanPersonName(typeof p === "string" ? p : p?.name);
    if (!name) throw badRequest(`persons[${i}]: name is required`);
    const rawAmount = typeof p === "object" && p ? p.amount : 0;
    const amount = isSent(rawAmount) ? Number(rawAmount) : 0;
    if (!Number.isFinite(amount) || amount < 0) throw badRequest(`persons[${i}] (${name}): amount must be a number 0 or more`);
    const key = keyOf(name);
    if (seen.has(key)) throw badRequest(`"${name}" is added more than once`);
    const isDefault = isDefaultPerson(name);
    if (!isDefault && !(amount > 0)) throw badRequest(`${name}: amount is required`);
    seen.set(key, { name, amount: round2(amount), isDefault });
  });
  // ✅ additional (extra) request: only the persons that get an extra amount; no mandatory persons
  if (!requireDefaults) {
    const persons = [
      ...ALL_DEFAULT_PERSONS.filter((d) => seen.has(d)).map((d) => seen.get(d)),
      ...[...seen.values()].filter((p) => !p.isDefault),
    ].filter((p) => p.amount > 0);
    if (!persons.length) throw badRequest("Enter the extra amount of at least one person");
    return persons;
  }
  // ✅ default persons are no longer mandatory — the user can remove them from the form
  const defaults = ALL_DEFAULT_PERSONS.filter((d) => seen.has(d)).map((d) => seen.get(d));
  const added = [...seen.values()].filter((p) => !p.isDefault);
  const persons = [...defaults, ...added];
  if (!(otherAmountTotal(persons) > 0)) throw badRequest("Enter the other amount of at least one person");
  return persons;
};

const otherAmountTotal = (persons) => round2((persons || []).reduce((s, p) => s + (Number(p?.amount) || 0), 0));

/** comparable form of the persons of a request */
const personsKey = (persons) =>
  JSON.stringify((persons || []).map((p) => [keyOf(p?.name), round2(p?.amount)]));

/** the status a request can be moved to must be one of its persons → the stored spelling */
const matchPersonStatus = (persons, status) => {
  const key = keyOf(status);
  return (persons || []).find((p) => keyOf(p?.name) === key)?.name || null;
};

/** status can be changed: CMD approved and the License Amount Request is not sent yet */
const isOtherAmountLocked = (r) => !!r?.amountRequestId;

const NEXT_ACTION = {
  Pending: "Waiting for CMD approval (other amounts)",
  Rejected: "Edit & resubmit",
  Approved: "Update status / send amount request",
  Withdrawn: "Withdrawn",
};

const plainDoc = (d) => (d && d.toObject ? d.toObject() : d ? { ...d } : null);

const isAdditionalRequest = (r) => !!r?.parentRequestId;

/** person names a main request's status can be set to: its persons + persons of its approved additional requests */
const statusOptionsOf = (main, additional = []) => {
  const seen = new Map();
  [main, ...additional.filter((a) => a.status === "Approved")].forEach((r) =>
    (r?.persons || []).forEach((p) => {
      const k = keyOf(p.name);
      if (k && !seen.has(k)) seen.set(k, p.name);
    }),
  );
  return [...seen.values()];
};

/**
 * API shape of an Other Amount request. A main request gets its additional (extra) requests
 * ([additional], newest last), the approved total of all of them and the status options.
 */
const toOtherAmountResponse = (doc, additional = null) => {
  const r = plainDoc(doc);
  if (!r) return null;
  const locked = isOtherAmountLocked(r);
  const persons = (r.persons || []).map((p) => ({ name: p.name, amount: Number(p.amount) || 0, isDefault: !!p.isDefault }));
  const extras = (additional || []).map(plainDoc).filter(Boolean)
    .sort((a, b) => new Date(a.requestedAt || 0) - new Date(b.requestedAt || 0));
  const ownTotal = Number(r.totalAmount) || otherAmountTotal(persons);
  const approvedExtras = round2(extras.filter((a) => a.status === "Approved").reduce((s, a) => s + (Number(a.totalAmount) || 0), 0));
  return {
    otherAmountRequestId: r._id,
    parentRequestId: r.parentRequestId || null, // ✅ additional request: the main request it adds to
    isAdditional: isAdditionalRequest(r),
    sequence: Number(r.sequence) || 0,
    licenseApplicationId: r.licenseApplicationId || null,
    licenseId: r.licenseId || null,
    applicationType: Number(r.applicationType) || 1,
    mediaId: r.mediaId,
    mediaDetailId: r.mediaDetailId,
    mediaCode: r.mediaCode || "",
    mediaName: r.mediaName || "",
    city: r.city || "",
    persons,
    totalAmount: Number(r.totalAmount) || otherAmountTotal(persons),
    status: r.status,
    approvalSteps: H.presentApplicationSteps(r), // ✅ CHANGED — + Rental Manager step
    managerApprovalStatus: H.managerApprovalStatusOf(r), // ✅ NEW
    pendingManagerApproval: r.status === "Pending" && H.managerApprovalStatusOf(r) === "Pending", // ✅ NEW
    approvalHistory: r.approvalHistory || [],
    cmdApprovedAt: r.cmdApprovedAt || null,
    cmdApprovedBy: (r.approvalSteps || []).find((s) => Number(s.role) === H.CMD_ROLE && s.status === "Approved")?.by || "",
    rejectReason: r.rejectReason || "",
    rejectedAt: r.rejectedAt || null,
    lastRejectReason: r.lastRejectReason || "",
    resubmitCount: r.resubmitCount || 0,
    workStatus: r.workStatus || "",
    workStatusAt: r.workStatusAt || null,
    workStatusBy: r.workStatusBy || "",
    workStatusHistory: (r.workStatusHistory || []).map((h) => ({ status: h.status, remark: h.remark || "", by: h.by || "", at: h.at || null })),
    statusOptions: isAdditionalRequest(r) ? [] : statusOptionsOf(r, extras), // dropdown values of the status
    additionalRequests: isAdditionalRequest(r) ? [] : extras.map((a) => toOtherAmountResponse(a)),
    approvedTotalAmount: r.status === "Approved" ? round2(ownTotal + approvedExtras) : approvedExtras,
    pendingAdditionalCount: extras.filter((a) => a.status === "Pending").length,
    openAdditional: extras.some((a) => ["Pending", "Rejected"].includes(a.status)),
    amountRequestId: r.amountRequestId || null,
    locked,
    lockedAt: r.lockedAt || null,
    canChangeStatus: r.status === "Approved" && !locked,
    remark: r.remark || "",
    nextAction: locked ? "Amount request sent" : NEXT_ACTION[r.status] || "",
    requestedBy: r.requestedBy || "",
    requestedAt: r.requestedAt || null,
    withdrawnAt: r.withdrawnAt || null,
    updatedBy: r.updatedBy || "",
    updatedAt: r.updatedAt || null,
  };
};

/** timeline entries of Other Amount requests (detail screen) */
const otherAmountTimeline = (requests) => {
  const t = [];
  (requests || []).forEach((r) => {
    const total = `₹${(Number(r.totalAmount) || 0).toLocaleString("en-IN")}`;
    const kind = isAdditionalRequest(r) ? "Additional other amount" : "Other amount";
    t.push({ action: `${kind} request sent (${total})`, by: r.requestedBy || "", at: r.requestedAt || null, remark: "" });
    const TEXT = isAdditionalRequest(r)
      ? { 1: "Additional other amounts approved by CMD", 2: "Additional other amounts rejected by CMD", 3: "Additional other amount request resubmitted", 4: "Additional other amount request edited" }
      : { 1: "Other amounts approved by CMD", 2: "Other amounts rejected by CMD", 3: "Other amount request resubmitted", 4: "Other amount request edited" };
    // ✅ FIX — a Rental Manager (role 2) decision reads "… by Rental Manager", not "by CMD"
    (r.approvalHistory || []).forEach((h) => {
      const byManager = Number(h.role) === 2 && [1, 2].includes(Number(h.action));
      const text = byManager ? TEXT[h.action].replace(/by CMD$/, "by Rental Manager") : TEXT[h.action] || h.actionLabel;
      t.push({ action: text, by: h.by || "", at: h.at || null, remark: h.remark || "" });
    });
    (r.workStatusHistory || []).forEach((h) => t.push({ action: `Other amount status: ${h.status}`, by: h.by || "", at: h.at || null, remark: h.remark || "" }));
    if (r.status === "Withdrawn" && r.withdrawnAt) t.push({ action: "Other amount request withdrawn", by: r.updatedBy || "", at: r.withdrawnAt, remark: "" });
  });
  return t;
};

/** newest live (not withdrawn) main request of a face from a list (any order; additional requests skipped) */
const latestLiveOf = (requests) =>
  [...(requests || [])]
    .filter((r) => LIVE_OTHER_AMOUNT_STATUSES.includes(r.status) && !isAdditionalRequest(r))
    .sort((a, b) => new Date(b.requestedAt || 0) - new Date(a.requestedAt || 0) || String(b._id).localeCompare(String(a._id)))[0] || null;

/** "2026-12" of a date (IST dates are stored shifted, so UTC parts) */
const monthKeyOf = (d) => {
  const x = d ? new Date(d) : null;
  if (!x || Number.isNaN(x.getTime())) return "";
  return `${x.getUTCFullYear()}-${String(x.getUTCMonth() + 1).padStart(2, "0")}`;
};
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const monthLabelOf = (key) => {
  const m = /^(\d{4})-(\d{2})$/.exec(key || "");
  return m ? `${MONTHS[Number(m[2]) - 1]} ${m[1]}` : "";
};

/** every person column of a set of requests: defaults first, then added persons (A → Z) */
const personColumnsOf = (requests) => {
  const extra = new Map();
  (requests || []).forEach((r) =>
    (r.persons || []).forEach((p) => {
      if (!isDefaultPerson(p.name)) {
        const k = keyOf(p.name);
        if (!extra.has(k)) extra.set(k, cleanPersonName(p.name));
      }
    }),
  );
  return [...DEFAULT_OTHER_AMOUNT_PERSONS, ...[...extra.values()].sort((a, b) => a.localeCompare(b))];
};
/** amount of [column] in a request (0 when the person is not on it) */
const personAmountOf = (r, column) => {
  const k = keyOf(column);
  return round2((r.persons || []).filter((p) => keyOf(p.name) === k).reduce((s, p) => s + (Number(p.amount) || 0), 0));
};

module.exports = {
  DEFAULT_OTHER_AMOUNT_PERSONS,
  OTHER_CITY_OTHER_AMOUNT_PERSONS,
  ALL_DEFAULT_PERSONS,
  OTHER_AMOUNT_STATUSES,
  LIVE_OTHER_AMOUNT_STATUSES,
  keyOf,
  isDefaultPerson,
  cleanPersonName,
  readOtherAmountPersons,
  otherAmountTotal,
  personsKey,
  matchPersonStatus,
  isOtherAmountLocked,
  isAdditionalRequest,
  statusOptionsOf,
  toOtherAmountResponse,
  otherAmountTimeline,
  latestLiveOf,
  monthKeyOf,
  monthLabelOf,
  personColumnsOf,
  personAmountOf,
};
