// ─────────────────────────────────────────────────────────────
// ✅ NEW — EB bill approved mail → PHP (ebBillManager.php, mailtype "ebbillapproval").
// Sent when an EB bill is APPROVED — POST /admin/eb-bill-approval (action 1):
//   amount < 5000 → approved by Rental Manager, ≥ 5000 → approved by CMD.
// No CMD wording / CMD header image in this mail (approver role name only).
// The TNPDCL bill summary PDF goes as the only attachment (base64 in the payload: it has consumer details, so no public URL).
// Rules: to / cc → .env EB_TO_EMAIL / EB_CC_EMAIL (not set → T0_EMail / CC_EMail);
// CMD_APPROVAL_MAIL on + MAIL_MODE production → sent, otherwise skipped. URL: .env EB_BILL_MAIL_URL.
// A mail failure never fails the approval.
// ─────────────────────────────────────────────────────────────
const axios = require("axios");
const { isCmdApprovalMailOn, CMD_APPROVAL_MAIL_OFF_MESSAGE } = require("../../../utils/cmdApprovalMailSwitch");
const { fmtDate } = require("../../../utils/licenseFlowHelpers");
const { recipientFields, licenseEbMailRecipients } = require("../../../utils/licenseEbMailRecipients");
const { EbTnpdclBill } = require("../../../models/Admin/EbMasterSchema/EbTnpdclSchema");
const { billSummaryPdf, summaryFileName } = require("../../../utils/tnpdcl/summaryPdf");
const E = require("./ebHelpers");

const EB_BILL_MAIL_TYPE = "ebbillapproval";
const DEFAULT_EB_BILL_MAIL_URL = "https://adinndigital.com/api/outdoormedia/ebBillManager.php";
const plain = (d) => (d && d.toObject ? d.toObject() : d ? { ...d } : null);

/** summary PDF of the TNPDCL bill this EB bill was filled from; none / not readable → null (the mail still goes) */
async function loadBillPdf(bill) {
  const id = plain(bill)?.tnpdclBillId;
  if (!id) return null;
  try {
    const fetched = await EbTnpdclBill.findById(id).lean();
    if (!fetched) return null;
    return { fileName: summaryFileName(fetched), contentBase64: billSummaryPdf(fetched).toString("base64") };
  } catch (err) {
    console.error("❌ EB bill summary PDF error:", err?.message || err);
    return null;
  }
}

/** mail payload of an approved bill of a line */
function buildEbBillMailPayload({ line, bill, billPdf = null }) {
  const d = plain(line);
  const b = plain(bill);
  const faces = (d.faces || []).map((f) => ({ mediaCode: f.mediaCode || "", mediaName: f.mediaName || "", mediaType: f.mediaType || "", location: f.location || "" }));
  const first = (d.faces || [])[0] || {};
  const approverStep = (b.approvalSteps || []).find((s) => Number(s.role) === Number(b.approvalRole)) || {};
  return {
    mailtype: EB_BILL_MAIL_TYPE,
    ...recipientFields("eb"),
    data: {
      site: {
        mediaName: d.mediaName || first.mediaName || "",
        mediaCodes: faces.map((f) => f.mediaCode).filter(Boolean).join(", "),
        city: d.city || first.city || "",
        // ✅ CHANGED — the address entered in the application (e.g. "arapalayam"); not entered → the face address
        fullAddress: String(d.application?.address || "").trim() || [first.location, first.district, first.city, first.state].filter(Boolean).join(", "),
        faces,
      },
      connection: {
        serviceConnectionNumber: d.connection?.serviceConnectionNumber || "",
        meterNumber: d.connection?.meterNumber || "",
        accountHolderName: d.connection?.accountHolderName || d.application?.applicantName || "",
        // ✅ NEW — bank details of the line (mail shows them under EB Connection)
        bankName: d.connection?.bankName || "",
        accountNumber: d.connection?.accountNumber || "",
        ifsc: d.connection?.ifsc || "",
      },
      bill: {
        billFromDate: fmtDate(b.billFromDate),
        billToDate: fmtDate(b.billToDate),
        billDays: Number(b.billDays || 0),
        units: Number(b.units || 0),
        amount: Number(b.amount || 0),
        remark: b.remark || "",
        billPdf, // { fileName, contentBase64 } | null
      },
      approvedByRole: E.ROLE_NAMES[b.approvalRole] || "", // "Rental Manager" / "CMD"
      approvalRemark: approverStep.remark || "",
    },
  };
}

/** send the bill approved mail; never throws. pdfAttached: the summary PDF was in the sent mail's payload */
async function sendEbBillMail(input) {
  const base = { mailtype: EB_BILL_MAIL_TYPE, sent: false };
  if (!isCmdApprovalMailOn()) return { ...base, message: CMD_APPROVAL_MAIL_OFF_MESSAGE };
  const mailMode = process.env.MAIL_MODE || "development";
  if (mailMode !== "production") return { ...base, message: `Mail skipped (MAIL_MODE=${mailMode}) — not sent` };
  try {
    const billPdf = await loadBillPdf(input.bill);
    const mailPayload = buildEbBillMailPayload({ ...input, billPdf });
    if (!mailPayload.to.length) return { ...base, message: `Mail skipped (${licenseEbMailRecipients("eb").toKey} not set) — not sent` };
    const url = process.env.EB_BILL_MAIL_URL || DEFAULT_EB_BILL_MAIL_URL;
    const response = await axios.post(url, mailPayload, { headers: { "Content-Type": "application/json" } });
    const sent = !!(response.data && (response.data.status === "success" || response.data.success === true));
    return { ...base, sent, pdfAttached: sent && !!billPdf, message: sent ? "EB bill approval mail sent successfully" : response.data?.message || "EB bill approval mail failed" };
  } catch (err) {
    console.error("❌ EB bill mail error:", err?.response?.data || err?.message || err);
    return { ...base, message: err?.response?.data?.message || err?.message || "Mail error" };
  }
}

module.exports = { sendEbBillMail, buildEbBillMailPayload, loadBillPdf, EB_BILL_MAIL_TYPE };
