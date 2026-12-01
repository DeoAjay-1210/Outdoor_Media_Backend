// ─────────────────────────────────────────────────────────────
// ✅ NEW — License CMD approval mail → PHP (licenseCmdApproval.php, mailtype
// "licensecmdapproval"). Sent once when CMD approves a license request
// (POST /admin/license-request/approve, role 3).
// Same rules as the New Bill / Advance CMD mail:
//   to / cc  → .env T0_EMail / CC_EMail
//   CMD_APPROVAL_MAIL on + MAIL_MODE production → sent; otherwise skipped.
// URL: .env LICENSE_CMD_MAIL_URL (optional), default below.
// A mail failure never fails the approval.
// ─────────────────────────────────────────────────────────────
const axios = require("axios");
const MediaOnboarding = require("../../../../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema");
const LicenseMaster = require("../../../../models/Admin/MediaOnboardingSchema/LicenseMasterSchema");
const { isCmdApprovalMailOn, CMD_APPROVAL_MAIL_OFF_MESSAGE } = require("../../../../utils/cmdApprovalMailSwitch");
const { LICENSE_STATUS_NAMES } = require("../../../../utils/licenseStatusSync");
const { plainFinancialYears } = require("../../../../utils/licenseFinancialYears"); // ✅ NEW

const LICENSE_CMD_MAIL_TYPE = "licensecmdapproval";
const DEFAULT_LICENSE_CMD_MAIL_URL = "https://adinndigital.com/api/outdoormedia/licenseCmdApproval.php";
const mailEmailList = (v) => String(v || "").split(",").map((e) => e.trim()).filter(Boolean);
const pad = (n) => String(n).padStart(2, "0");

// stored dates are IST wall-clock (nowIST) → read with UTC getters
const fmtDate = (d) => {
  const x = d ? new Date(d) : null;
  return x && !Number.isNaN(x.getTime()) ? `${pad(x.getUTCDate())}-${pad(x.getUTCMonth() + 1)}-${x.getUTCFullYear()}` : "";
};
const fmtDateTime = (d) => {
  const x = d ? new Date(d) : null;
  return x && !Number.isNaN(x.getTime()) ? `${fmtDate(x)} ${pad(x.getUTCHours())}:${pad(x.getUTCMinutes())}` : "";
};

/** mail payload of a CMD approved license request (face / current license looked up) */
async function buildLicenseCmdMailPayload(request) {
  const r = request && request.toObject ? request.toObject() : { ...request };
  const media = await MediaOnboarding.findById(r.mediaId, "mediaDetails").lean();
  const face = (media?.mediaDetails || []).find((d) => String(d._id) === String(r.mediaDetailId)) || {};
  const license = r.requestType === "RENEWAL" ? await LicenseMaster.findOne({ mediaDetailId: r.mediaDetailId }).lean() : null;
  const cmdStep = (r.approvalSteps || []).find((s) => Number(s.role) === 3) || {};
  const typeLabel = r.requestType === "RENEWAL" ? "License Renewal" : "New License";

  const data = {
    requestType: r.requestType,
    billNo: r.adinn_ooh_bills || "", // ✅ NEW — ADINN OOH bill number (mail heading shows it)
    label: typeLabel, // ✅ CHANGED — no request number in the mail
    media: {
      mediaCode: r.mediaCode || face.mediaCode || "",
      mediaName: r.mediaName || face.mediaName || "",
      mediaType: face.mediaType || "",
      state: face.state || "",
      city: r.city || face.city || "",
      location: face.location || "",
      fullAddress: [face.location, face.district, face.city, face.state].filter(Boolean).join(", "),
    },
    license: {
      length: Number(r.length || 0),
      width: Number(r.width || 0),
      totalSqFt: Number(r.totalSqFt || 0),
      lightingType: r.lightingType || "",
      yearAmounts: {
        year1: Number(r.yearAmounts?.year1 || 0),
        year2: Number(r.yearAmounts?.year2 || 0),
        year3: Number(r.yearAmounts?.year3 || 0),
      },
      financialYears: plainFinancialYears(r.financialYears), // ✅ NEW — "2025-2026" label per year ("" = none)
      totalAmount: Number(r.totalAmount || 0),
      gstApplicable: Number(r.gstApplicable || 0),
      gstPercentage: Number(r.gstPercentage || 0),
      gstAmount: Number(r.gstAmount || 0),
      totalAmountWithGst: Number(r.totalAmountWithGst || 0),
      applicationAmount: Number(r.applicationAmount || 0),
      bribeAmount: Number(r.bribeAmount || 0), // shown as "Other Charges" in the mail
      grandTotal: Number(r.grandTotal || 0),
    },
    currentLicense: license
      ? {
          licenseNumber: license.licenseNumber || "",
          licenseValidTill: fmtDate(license.licenseValidTill),
          licenseStatusName: license.licenseStatus ? LICENSE_STATUS_NAMES[license.licenseStatus] || "" : "",
        }
      : null,
    requestRemark: r.requestRemark || "",
    cmdRemark: cmdStep.remark || "",
    requestedBy: r.requestedBy || "",
    requestedAt: fmtDateTime(r.requestedAt),
    quotationUrl: r.quotationPDF?.filePath || "",
  };
  return {
    mailtype: LICENSE_CMD_MAIL_TYPE,
    to: mailEmailList(process.env.T0_EMail),
    ...(mailEmailList(process.env.CC_EMail).length ? { cc: mailEmailList(process.env.CC_EMail) } : {}),
    data,
  };
}

/** send the CMD approval mail of a license request; never throws */
async function sendLicenseCmdMail(request) {
  const base = { mailtype: LICENSE_CMD_MAIL_TYPE, sent: false, grandTotal: Number(request?.grandTotal || 0) };
  // switch / mode checked first → no lookups when the mail is off
  if (!isCmdApprovalMailOn()) return { ...base, message: CMD_APPROVAL_MAIL_OFF_MESSAGE };
  const mailMode = process.env.MAIL_MODE || "development";
  if (mailMode !== "production") return { ...base, message: `Mail skipped (MAIL_MODE=${mailMode}) — not sent` };
  try {
    const mailPayload = await buildLicenseCmdMailPayload(request);
    if (!mailPayload.to.length) return { ...base, message: "Mail skipped (T0_EMail not set) — not sent" };
    console.log("📧 LICENSE CMD MAIL PAYLOAD:", JSON.stringify(mailPayload, null, 2));
    const url = process.env.LICENSE_CMD_MAIL_URL || DEFAULT_LICENSE_CMD_MAIL_URL;
    const response = await axios.post(url, mailPayload, { headers: { "Content-Type": "application/json" } });
    console.log("📬 LICENSE CMD MAIL RESPONSE:", response.data);
    const sent = !!(response.data && (response.data.status === "success" || response.data.success === true));
    return { ...base, sent, message: sent ? "License CMD approval mail sent successfully" : response.data?.message || "License CMD approval mail failed" };
  } catch (err) {
    console.error("❌ License CMD mail error:", err?.response?.data || err?.message || err);
    return { ...base, message: err?.response?.data?.message || err?.message || "Mail error" };
  }
}

module.exports = { sendLicenseCmdMail, buildLicenseCmdMailPayload, LICENSE_CMD_MAIL_TYPE };
