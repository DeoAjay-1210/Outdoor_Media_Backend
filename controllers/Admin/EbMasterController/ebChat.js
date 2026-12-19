// ─────────────────────────────────────────────────────────────
// ✅ NEW — EB flow Google Chat messages (EB steps → Rental Executive space, .env RENTAL_EXECUTIVE_URL). No icons, no phone numbers.
// No "For:" line. Requests → CMD space; EB bill < 5000 → Rental Manager space (no CMD wording),
// ≥ 5000 → CMD space; approve / reject → EB space. No receipt message. Edits while Pending send nothing
// (only a resubmit after a reject does).
// ─────────────────────────────────────────────────────────────
const { notifyChat, inr, val, byLine, lines, plain, fmtDate } = require("../../../utils/licenseEbChat");
const E = require("./ebHelpers");

const siteLine = (d) => {
  // ✅ NEW — faces with DIFFERENT site names (e.g. Left / Right) → every site with its own code, one per line
  const faces = (d.faces || []).filter((f) => f.mediaName || f.mediaCode);
  const names = [...new Set(faces.map((f) => f.mediaName || d.mediaName || ""))];
  if (names.length > 1) {
    const rows = names.map((n) => {
      const c = faces.filter((f) => (f.mediaName || d.mediaName || "") === n).map((f) => f.mediaCode).filter(Boolean).join(", ");
      return `${val(n)}${c ? ` (${c})` : ""}`;
    });
    return `Sites:\n${rows.map((r, i) => `${i + 1}. ${r}`).join("\n")}`;
  }
  const codes = (d.faces || []).map((f) => f.mediaCode).filter(Boolean).join(", ");
  return `Site: ${val(d.mediaName || d.faces?.[0]?.mediaName)}${codes ? ` (${codes})` : ""}`;
};
const changedLine = (changedFields) => (changedFields?.length ? `Changed: ${changedFields.join(", ")}` : null);
const resubmitLines = (b) => [
  `Resubmit Count: ${Number(b?.resubmitCount) || 0}`,
  b?.lastRejectReason ? `Last Reject Reason: ${b.lastRejectReason}` : null,
];
const approverStep = (b, role) => (b?.approvalSteps || []).find((s) => Number(s.role) === Number(role)) || {};
const decisionTitle = (what, action, roleName) => `*${what} - ${action === 1 ? "Approved" : "Rejected"} by ${roleName}*`;
const decisionLines = (b, action, role) => {
  const step = approverStep(b, role);
  return action === 1
    ? [step.remark ? `Remark: ${step.remark}` : null, byLine("Approved By", step.by, step.at)]
    : [`Reason: ${val(step.remark || b?.rejectReason)}`, byLine("Rejected By", step.by, step.at)];
};
const waitingTitle = (what, resubmitted, roleName) => `*${what} - ${resubmitted ? "Resubmitted, " : ""}Waiting for ${roleName} Approval*`;

const BUILDERS = {
  // E1 / E2 — application submitted / resubmitted (to CMD)
  application: ({ line: d, resubmitted, changedFields }) => {
    const a = d.application || {};
    return lines(
      waitingTitle("EB Application", resubmitted, "CMD"),
      siteLine(d),
      `Applicant: ${val(a.applicantName)}`,
      `Application Ref No: ${val(a.applicationReferenceNo)}`,
      `Connection / Supply Type: ${val(a.supplyType)}`, // ✅ CHANGED — was Category / Tariff
      `Load / Phase: ${val(a.loadApplied)} / ${a.phase ? `${a.phase} Phase` : "-"}`,
      `Application Fee: ${inr(a.applicationFee)}`,
      resubmitted ? [changedLine(changedFields), ...resubmitLines(a)] : null,
      byLine(resubmitted ? "Resubmitted By" : "Submitted By", resubmitted ? a.updatedBy : a.createdBy, resubmitted ? a.updatedAt : a.createdAt),
    );
  },
  // E3 / E4
  applicationDecision: ({ line: d, action }) => {
    const a = d.application || {};
    return lines(
      decisionTitle("EB Application", action, "CMD"),
      siteLine(d),
      `Application Ref No: ${val(a.applicationReferenceNo)}`,
      decisionLines(a, action, E.CMD_ROLE),
      `Next: ${action === 1 ? "Upload receipt" : "Edit and resubmit"}`,
    );
  },
  // E6
  advance: ({ line: d, resubmitted, changedFields }) => {
    const r = d.advanceRequest || {};
    return lines(
      waitingTitle("EB Advance", resubmitted, "CMD"),
      siteLine(d),
      `Paid To: ${val(r.payeeName)}`,
      r.totalAmount ? `Total Amount: ${inr(r.totalAmount)}` : null, // ✅ NEW
      `Advance Amount: ${inr(r.amount)}`,
      r.totalAmount ? `Balance after Advance: ${inr(Math.max(0, r.totalAmount - r.amount))}` : null, // ✅ NEW
      r.remark ? `Remark: ${r.remark}` : null,
      resubmitted ? [changedLine(changedFields), ...resubmitLines(r)] : null,
      byLine(resubmitted ? "Resubmitted By" : "Requested By", resubmitted ? r.updatedBy : r.requestedBy, resubmitted ? r.updatedAt : r.requestedAt),
    );
  },
  // E7
  advanceDecision: ({ line: d, action }) => {
    const r = d.advanceRequest || {};
    return lines(
      decisionTitle("EB Advance", action, "CMD"),
      siteLine(d),
      `Paid To: ${val(r.payeeName)}`,
      r.totalAmount ? `Total Amount: ${inr(r.totalAmount)}` : null, // ✅ NEW
      `Advance Amount: ${inr(r.amount)}`,
      r.totalAmount ? `Balance after Advance: ${inr(Math.max(0, r.totalAmount - r.amount))}` : null, // ✅ NEW
      decisionLines(r, action, E.CMD_ROLE),
      `Next: ${action === 1 ? "Send balance request" : "Edit and resubmit"}`,
    );
  },
  // E8
  balance: ({ line: d, resubmitted, changedFields }) => {
    const r = d.balanceRequest || {};
    return lines(
      waitingTitle("EB Balance", resubmitted, "CMD"),
      siteLine(d),
      `Paid To: ${val(r.payeeName)}${Number(r.payeePercent || 0) > 0 ? ` - ${inr(r.payeeAmount)} (${r.payeePercent}%)` : ""}`, // ✅ + receiver's share
      "Items:",
      (r.items || []).map((it) => `  ${it.name} - ${inr(it.amount)}${it.percent ? ` (${it.percent}%)` : ""}`), // ✅ + percent
      `Total Amount: ${inr(r.totalAmount)}`,
      `Less Advance Paid: ${inr(r.advancePaid)}`,
      `Balance Amount: ${inr(r.balanceAmount)}`,
      r.remark ? `Remark: ${r.remark}` : null,
      resubmitted ? [changedLine(changedFields), ...resubmitLines(r)] : null,
      byLine(resubmitted ? "Resubmitted By" : "Requested By", resubmitted ? r.updatedBy : r.requestedBy, resubmitted ? r.updatedAt : r.requestedAt),
    );
  },
  // E9
  balanceDecision: ({ line: d, action }) => {
    const r = d.balanceRequest || {};
    const o = E.overallOf(d);
    return lines(
      decisionTitle("EB Balance", action, "CMD"),
      siteLine(d),
      // ✅ NEW — approved: receiver's share + distribution (balance items) + totals
      action === 1
        ? [
            `Paid To: ${val(r.payeeName)}${Number(r.payeePercent || 0) > 0 ? ` - ${inr(r.payeeAmount)} (${r.payeePercent}%)` : ""}`,
            (r.items || []).length ? "Distribution:" : null,
            ...(r.items || []).map((it) => `  ${it.name} - ${inr(it.amount)}${it.percent ? ` (${it.percent}%)` : ""}`),
            `Total Amount: ${inr(r.totalAmount)}`,
            `Less Advance Paid: ${inr(r.advancePaid)}`,
          ]
        : null,
      `Balance Amount: ${inr(r.balanceAmount)}`,
      action === 1 ? `Overall: Application Fee ${inr(o.applicationFee)} | Advance ${inr(o.advanceAmount)} | Balance ${inr(o.balanceAmount)} | Grand Total ${inr(o.grandTotal)}` : null,
      decisionLines(r, action, E.CMD_ROLE),
      `Next: ${action === 1 ? "Save connection details" : "Edit and resubmit"}`,
    );
  },
  // E10
  active: ({ line: d }) => {
    const c = d.connection || {};
    return lines(
      "*EB Line Active*",
      siteLine(d),
      `Service Connection No: ${val(c.serviceConnectionNumber)}`,
      `Meter No: ${val(c.meterNumber)}`,
      `Account Holder: ${val(c.accountHolderName)}`,
      byLine("Saved By", c.savedBy, c.activatedAt),
      "Next: Add EB bills",
    );
  },
  // E11 — Existing line entered (no approval)
  existing: ({ line: d }) => {
    const c = d.connection || {};
    return lines(
      "*Existing EB Line Entered*",
      siteLine(d),
      `Service Connection No: ${val(c.serviceConnectionNumber)}`,
      `Meter No: ${val(c.meterNumber)}`,
      `Applicant: ${val(d.application?.applicantName)}`,
      byLine("Entered By", d.createdBy, d.createdAt),
    );
  },
  // E12 / E13 / E14 — bill submitted / resubmitted (< 5000 Rental Manager, ≥ 5000 CMD)
  bill: ({ line: d, bill: b, resubmitted, changedFields }) => {
    const roleName = E.ROLE_NAMES[b.approvalRole] || "";
    return lines(
      waitingTitle("EB Bill", resubmitted, roleName),
      siteLine(d),
      `Service Connection No: ${val(d.connection?.serviceConnectionNumber)}`,
      `Bill Period: ${fmtDate(b.billFromDate)} to ${fmtDate(b.billToDate)} (${Number(b.billDays) || 0} days)`,
      `Units: ${Number(b.units) || 0}`,
      `Bill Amount: ${inr(b.amount)}`,
      b.remark ? `Remark: ${b.remark}` : null,
      resubmitted ? [changedLine(changedFields), ...resubmitLines(b)] : null,
      byLine(resubmitted ? "Resubmitted By" : "Submitted By", resubmitted ? b.updatedBy : b.createdBy, resubmitted ? b.updatedAt : b.createdAt),
    );
  },
  // E15
  billDecision: ({ line: d, bill: b, action }) => {
    const roleName = E.ROLE_NAMES[b.approvalRole] || "";
    return lines(
      decisionTitle("EB Bill", action, roleName),
      siteLine(d),
      `Bill Period: ${fmtDate(b.billFromDate)} to ${fmtDate(b.billToDate)}`,
      `Bill Amount: ${inr(b.amount)}`,
      decisionLines(b, action, b.approvalRole),
      action === 2 ? "Next: Edit and resubmit" : null,
    );
  },
};

/** message text of an EB event */
const ebChatText = (event, ctx) => BUILDERS[event]({ ...ctx, line: plain(ctx.line), bill: ctx.bill ? plain(ctx.bill) : undefined });

/** which space gets the event: requests → approver space (CMD, or Rental Manager for a bill < 5000); the rest → EB space */
const CMD_EVENTS = ["application", "advance", "balance"];
const ebSpaceOf = (event, ctx) => {
  if (CMD_EVENTS.includes(event)) return "cmd";
  if (event === "bill") return Number(ctx?.bill?.approvalRole) === E.CMD_ROLE ? "cmd" : "manager";
  return "eb";
};

/** send an EB event message (snapshot taken now, sent in the background) */
const notifyEbChat = (event, ctx) => {
  try {
    notifyChat(ebSpaceOf(event, ctx), ebChatText(event, ctx));
  } catch (err) {
    console.error("❌ eb chat build error:", err?.message || err); // never fails the API
  }
};

module.exports = { notifyEbChat, ebChatText, ebSpaceOf };
