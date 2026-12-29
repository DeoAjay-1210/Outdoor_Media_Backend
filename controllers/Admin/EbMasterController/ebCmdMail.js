// ─────────────────────────────────────────────────────────────
// ✅ NEW — EB CMD approval mail → PHP (ebCmdApproval.php, mailtype "ebcmdapproval").
// Sent when the CMD APPROVES:
//   stage "application" — POST /admin/eb-application-approval (documents as attachments)
//   stage "advance"     — POST /admin/eb-advance-approval
//   stage "balance"     — POST /admin/eb-balance-approval (overall summary)
// Same rules as the license mail: to / cc → .env EB_TO_EMAIL / EB_CC_EMAIL (not set → T0_EMail / CC_EMail); CMD_APPROVAL_MAIL on +
// MAIL_MODE production → sent, otherwise skipped. URL: .env EB_CMD_MAIL_URL.
// A mail failure never fails the approval.
// ─────────────────────────────────────────────────────────────
const axios = require("axios");
const { isCmdApprovalMailOn, CMD_APPROVAL_MAIL_OFF_MESSAGE } = require("../../../utils/cmdApprovalMailSwitch");
const { fmtDate, fmtDateTime } = require("../../../utils/licenseFlowHelpers");
const E = require("./ebHelpers");
const { recipientFields, licenseEbMailRecipients } = require("../../../utils/licenseEbMailRecipients");

const EB_CMD_MAIL_TYPE = "ebcmdapproval";
const DEFAULT_EB_CMD_MAIL_URL = "https://adinndigital.com/api/outdoormedia/ebCmdApproval.php";
const STAGE_BLOCK = { application: "application", advance: "advanceRequest", balance: "balanceRequest" };
const plain = (d) => (d && d.toObject ? d.toObject() : d ? { ...d } : null);

/** mail payload of an EB line at a stage */
function buildEbCmdMailPayload({ stage, line }) {
  const d = plain(line);
  const a = d.application || {};
  const block = d[STAGE_BLOCK[stage]] || {};
  const cmdStep = (block.approvalSteps || []).find((s) => Number(s.role) === E.CMD_ROLE) || {};
  const faces = (d.faces || []).map((f) => ({ mediaCode: f.mediaCode || "", mediaName: f.mediaName || "", mediaType: f.mediaType || "", location: f.location || "" }));
  const first = (d.faces || [])[0] || {};
  const adv = d.advanceRequest;
  const bal = d.balanceRequest;
  const added = stage === "balance" && (d.earlierBalances || []).length > 0; // added after an approval: the mail has only the new request

  const data = {
    stage,
    site: {
      mediaName: d.mediaName || first.mediaName || "",
      mediaCodes: faces.map((f) => f.mediaCode).filter(Boolean).join(", "),
      city: d.city || first.city || "",
      // ✅ CHANGED — the address entered in the application (e.g. "arapalayam"); not entered → the face address
      fullAddress: String(a.address || "").trim() || [first.location, first.district, first.city, first.state].filter(Boolean).join(", "),
      faces,
    },
    application: {
      applicantName: a.applicantName || "",
      address: a.address || "",
      applicationDate: fmtDate(a.applicationDate),
      applicationReferenceNo: a.applicationReferenceNo || "",
      supplyType: a.supplyType || "", // ✅ CHANGED — was categoryOfSupply + tariffApplied
      loadApplied: a.loadApplied || "",
      phase: a.phase ? `${a.phase} Phase` : "",
      applicationFee: Number(a.applicationFee || 0),
      // attachments — application stage only
      documents:
        stage === "application"
          ? Object.keys(E.EB_DOCUMENTS)
              .map((k) => ({ label: E.EB_DOCUMENTS[k], url: a.documents?.[k]?.filePath || "" }))
              .filter((x) => x.url)
          : [],
    },
    receipt: d.receipt ? { receiptNo: d.receipt.receiptNo || "", receiptDate: fmtDate(d.receipt.receiptDate), receiptAmount: E.receiptAmountOf(d) } : null,
    advance: ["advance", "balance"].includes(stage) && adv && !added ? { payeeName: adv.payeeName || "", payeePhone: adv.payeePhone || "", amount: Number(adv.amount || 0) } : null,
    balance:
      stage === "balance" && bal
        ? {
            payeeName: bal.payeeName || "",
            payeePhone: bal.payeePhone || "",
            // ✅ CHANGED — the Payment Receiver's share (if any) is the first item, so the PHP mail shows it unchanged
            items: [
              ...(Number(bal.payeeAmount || 0) > 0 // ✅ CHANGED — % or fixed (₹) share (percent 0 → no "(x%)")
                ? [{ name: `${bal.payeeName || "Payment Receiver"} (Payment Receiver)`, amount: Number(bal.payeeAmount || 0), percent: Number(bal.payeePercent || 0) }]
                : []),
              ...(bal.items || []).map((it) => ({ name: it.name, amount: Number(it.amount || 0), percent: Number(it.percent || 0) })), // ✅ + percent
              ...(Number(bal.meterAmount || 0) > 0 ? [{ name: "Meter", amount: Number(bal.meterAmount), percent: 0 }] : []),
            ],
            payeePercent: Number(bal.payeePercent || 0), // ✅ NEW
            payeeAmount: Number(bal.payeeAmount || 0),
            meterInvoiceUrl: bal.meterInvoicePDF?.filePath || "", // attached
            advancePaid: E.balanceDeduction(bal),
            balanceAmount: Number(bal.balanceAmount || 0),
          }
        : null,
    overall: stage === "balance" && !added ? E.overallOf(d) : null,
    remark: block.remark || "",
    cmdRemark: cmdStep.remark || "",
    requestedBy: (stage === "application" ? a.createdBy : block.requestedBy) || "",
    requestedAt: fmtDateTime(stage === "application" ? a.createdAt : block.requestedAt),
    approvedBy: cmdStep.by || "",
    approvedAt: fmtDateTime(block.approvedAt),
    resubmitCount: Number(block.resubmitCount || 0),
    lastRejectReason: block.lastRejectReason || "",
  };
  return {
    mailtype: EB_CMD_MAIL_TYPE,
    ...recipientFields("eb"),
    data,
  };
}

/** send the CMD approved mail; never throws */
async function sendEbCmdMail(input) {
  const base = { mailtype: EB_CMD_MAIL_TYPE, stage: input?.stage, sent: false };
  if (!isCmdApprovalMailOn()) return { ...base, message: CMD_APPROVAL_MAIL_OFF_MESSAGE };
  const mailMode = process.env.MAIL_MODE || "development";
  if (mailMode !== "production") return { ...base, message: `Mail skipped (MAIL_MODE=${mailMode}) — not sent` };
  try {
    const mailPayload = buildEbCmdMailPayload(input);
    if (!mailPayload.to.length) return { ...base, message: `Mail skipped (${licenseEbMailRecipients("eb").toKey} not set) — not sent` };
    const url = process.env.EB_CMD_MAIL_URL || DEFAULT_EB_CMD_MAIL_URL;
    const response = await axios.post(url, mailPayload, { headers: { "Content-Type": "application/json" } });
    const sent = !!(response.data && (response.data.status === "success" || response.data.success === true));
    return { ...base, sent, message: sent ? "EB CMD approval mail sent successfully" : response.data?.message || "EB CMD approval mail failed" };
  } catch (err) {
    console.error("❌ EB CMD mail error:", err?.response?.data || err?.message || err);
    return { ...base, message: err?.response?.data?.message || err?.message || "Mail error" };
  }
}

module.exports = { sendEbCmdMail, buildEbCmdMailPayload, EB_CMD_MAIL_TYPE };
