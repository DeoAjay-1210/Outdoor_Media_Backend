// ─────────────────────────────────────────────────────────────
// ✅ NEW — License flow Google Chat messages (License steps → Rental Executive space, .env RENTAL_EXECUTIVE_URL). No icons.
// No "For:" line. Requests → CMD space; CMD approve / reject → License space. No receipt message.
// Edits while Pending send nothing (only a resubmit after a reject does). No expiry cron messages.
// ─────────────────────────────────────────────────────────────
const LicenseMaster = require("../../../../models/Admin/MediaOnboardingSchema/LicenseMasterSchema");
const { notifyChat, inr, val, byLine, lines, plain, fmtDate } = require("../../../../utils/licenseEbChat");
const { LICENSE_STATUS_NAMES } = require("../../../../utils/licenseStatusSync");
const { CMD_ROLE } = require("../../../../utils/licenseFlowHelpers");

const mediaLine = (d) => `Media: ${val(d.mediaName)}${d.mediaCode ? ` (${d.mediaCode})` : ""}`;
const changedLine = (changedFields) => (changedFields?.length ? `Changed: ${changedFields.join(", ")}` : null);
const resubmitLines = (b) => [`Resubmit Count: ${Number(b?.resubmitCount) || 0}`, b?.lastRejectReason ? `Last Reject Reason: ${b.lastRejectReason}` : null];
const cmdStep = (b) => (b?.approvalSteps || []).find((s) => Number(s.role) === CMD_ROLE) || {};
const decisionLines = (b, action) => {
  const step = cmdStep(b);
  return action === 1
    ? [step.remark ? `CMD Remark: ${step.remark}` : null, byLine("Approved By", step.by, step.at)]
    : [`Reason: ${val(step.remark || b?.rejectReason)}`, byLine("Rejected By", step.by, step.at)];
};
// ✅ CHANGED — one line per field so each value is clear (null when nothing is filled):
//   Hoarding Boundary:
//   Zone -> Chennai
//   Ward -> Anna Nagar …
const boundaryLine = (a) => {
  const b = a?.hoardingBoundary || {};
  const parts = [["Zone", b.zone], ["Ward", b.ward], ["Area", b.area], ["Location", b.location], ["Street", b.street]]
    .filter(([, v]) => String(v ?? "").trim())
    .map(([k, v]) => `${k} -> ${String(v).trim()}`);
  return parts.length ? ["Hoarding Boundary:", ...parts] : null;
};
const statusName = (s) => (s ? LICENSE_STATUS_NAMES[s] || "" : "");
const isRenewal = (r) => r?.requestType === "Renewal";

const BUILDERS = {
  // L1 / L2 — application submitted / resubmitted (type 1)
  application: ({ application: a, resubmitted, changedFields }) =>
    lines(
      `*License Application - ${resubmitted ? "Resubmitted, " : ""}Waiting for CMD Approval*`,
      mediaLine(a),
      `City: ${val(a.city)}`,
      `Application No: ${val(a.applicationNumber)}`,
      `Application Amount: ${inr(a.applicationAmount)}`,
      `Property Owners: ${val((a.propertyOwners || []).map((o) => o.name).filter(Boolean).join(", "))}`,
      boundaryLine(a),
      resubmitted ? [changedLine(changedFields), ...resubmitLines(a)] : null,
      byLine(resubmitted ? "Resubmitted By" : "Submitted By", resubmitted ? a.updatedBy : a.createdBy, resubmitted ? a.updatedAt : a.createdAt),
    ),
  // L4 / L5
  applicationDecision: ({ application: a, action }) =>
    lines(
      `*License Application - ${action === 1 ? "Approved" : "Rejected"} by CMD*`,
      mediaLine(a),
      `Application No: ${val(a.applicationNumber)}`,
      decisionLines(a, action),
      `Next: ${action === 1 ? "Upload receipt" : "Edit and resubmit"}`,
    ),
  // L7 — type 2 Renewal application saved
  renewalSaved: ({ application: a }) =>
    lines(
      "*License Renewal Application Saved*",
      mediaLine(a),
      `Application No: ${val(a.applicationNumber)}`,
      byLine("Saved By", a.createdBy, a.createdAt),
      "Next: Send renewal amount request",
    ),
  // L8 — type 3 Existing license entered
  existing: ({ application: a, license: l }) =>
    lines(
      "*Existing License Entered*",
      mediaLine(l || a),
      `License No: ${val(l?.licenseNumber)}`,
      `Valid Till: ${val(fmtDate(l?.licenseValidTill))}`,
      `Total Amount: ${inr(l?.totalAmount)}`,
      byLine("Entered By", a.createdBy, a.createdAt),
    ),
  // L9 / L10 — amount request submitted / resubmitted (First / Renewal)
  amount: ({ request: r, currentLicense: cur, resubmitted, changedFields }) => {
    const years = (r.financialYearAmounts || []).map((y) => `${y.year} ${inr(y.amount)}`).join(" | ");
    return lines(
      `*${isRenewal(r) ? "License Renewal Amount" : "License Amount"} - ${resubmitted ? "Resubmitted, " : ""}Waiting for CMD Approval*`,
      mediaLine(r),
      `Request Type: ${isRenewal(r) ? "License Renewal" : "First License"}`,
      isRenewal(r) && cur ? `Current License No: ${val(cur.licenseNumber)}` : null,
      isRenewal(r) && cur ? `Current Valid Till: ${val(fmtDate(cur.licenseValidTill))}${statusName(cur.licenseStatus) ? ` (${statusName(cur.licenseStatus)})` : ""}` : null,
      years ? `Years: ${years}` : null,
      `License Amount: ${inr(r.licenseAmount)}`,
      `Other Amount: ${inr(r.otherAmount)}`,
      Number(r.flagAmountEnabled) === 1 ? `Flag Amount: ${inr(r.flagAmount)}` : null,
      `Total Amount: ${inr(r.totalAmount)}`,
      resubmitted ? [changedLine(changedFields), ...resubmitLines(r)] : null,
      byLine(resubmitted ? "Resubmitted By" : "Requested By", resubmitted ? r.updatedBy : r.requestedBy, resubmitted ? r.updatedAt : r.requestedAt),
    );
  },
  // L11 / L12
  amountDecision: ({ request: r, action }) =>
    lines(
      `*${isRenewal(r) ? "License Renewal Amount" : "License Amount"} - ${action === 1 ? "Approved" : "Rejected"} by CMD*`,
      mediaLine(r),
      `Request Type: ${isRenewal(r) ? "License Renewal" : "First License"}`,
      `Total Amount: ${inr(r.totalAmount)}`,
      decisionLines(r, action),
      `Next: ${action === 1 ? "Issue license" : "Edit and resubmit"}`,
    ),
  // ✅ NEW — Other Amounts request submitted / resubmitted (waiting for CMD)
  otherAmount: ({ request: r, resubmitted }) =>
    lines(
      `*License ${r.parentRequestId ? "Additional " : ""}Other Amounts - ${resubmitted ? "Resubmitted, " : ""}Waiting for CMD Approval*`,
      mediaLine(r),
      `Persons: ${val((r.persons || []).filter((p) => Number(p.amount) > 0).map((p) => `${p.name} ${inr(p.amount)}`).join(" | "))}`,
      `Total Other Amount: ${inr(r.totalAmount)}`,
      resubmitted ? resubmitLines(r) : null,
      byLine(resubmitted ? "Resubmitted By" : "Requested By", resubmitted ? r.updatedBy : r.requestedBy, resubmitted ? r.updatedAt : r.requestedAt),
    ),
  // ✅ NEW — CMD decision on the Other Amounts
  otherAmountDecision: ({ request: r, action }) =>
    lines(
      `*License ${r.parentRequestId ? "Additional " : ""}Other Amounts - ${action === 1 ? "Approved" : "Rejected"} by CMD*`,
      mediaLine(r),
      `Total Other Amount: ${inr(r.totalAmount)}`,
      decisionLines(r, action),
      `Next: ${action === 1 ? "Update status and send the license amount request" : "Edit and resubmit"}`,
    ),
  // L13 — license issued / renewed
  issued: ({ license: l }) => {
    const history = l.licenseHistory || [];
    const renewed = (Number(l.renewalCount) || 0) > 0;
    return lines(
      renewed ? "*License Renewed*" : "*License Issued*",
      mediaLine(l),
      `License No: ${val(l.licenseNumber)}`,
      renewed && history.length ? `Previous License No: ${val(history[history.length - 1].licenseNumber)}` : null,
      `Payment Type: ${val(l.paymentType)}`,
      `Valid Till: ${val(fmtDate(l.licenseValidTill))}`,
      `Total Amount: ${inr(l.totalAmount)}`,
      byLine("Issued By", l.issuedBy, l.issuedAt),
    );
  },
};

const snap = (ctx) => ({
  ...ctx,
  application: ctx.application ? plain(ctx.application) : undefined,
  request: ctx.request ? plain(ctx.request) : undefined,
  license: ctx.license ? plain(ctx.license) : undefined,
});

/** message text of a license event (currentLicense: renewal amount — looked up when not given) */
async function licenseChatText(event, ctx) {
  const c = snap(ctx);
  if (event === "amount" && isRenewal(c.request) && c.request.licenseId && c.currentLicense === undefined) {
    c.currentLicense = await LicenseMaster.findById(c.request.licenseId, "licenseNumber licenseValidTill licenseStatus").lean().catch(() => null);
  }
  return BUILDERS[event](c);
}

/** which space gets the event: requests waiting for CMD → CMD space; the rest → License space */
const licenseSpaceOf = (event) => (["application", "amount", "otherAmount"].includes(event) ? "cmd" : "license");

/** send a license event message (snapshot taken now, sent in the background) */
const notifyLicenseChat = (event, ctx) => {
  try {
    const c = snap(ctx);
    notifyChat(licenseSpaceOf(event), () => licenseChatText(event, c));
  } catch (err) {
    console.error("❌ license chat build error:", err?.message || err); // never fails the API
  }
};

module.exports = { notifyLicenseChat, licenseChatText, licenseSpaceOf };
