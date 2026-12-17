// ─────────────────────────────────────────────────────────────
// ✅ CHANGED — License CMD approval mail → PHP (licenseCmdApproval.php,
// mailtype "licensecmdapproval"). Sent when the CMD APPROVES:
//   stage "application" — POST /admin/license-application-approval (action 1)
//   stage "amount"      — POST /admin/license-amount-approval (action 1)
// ✅ CHANGED — to / cc → .env LICENSE_TO_EMAIL / LICENSE_CC_EMAIL (not set → T0_EMail / CC_EMail); CMD_APPROVAL_MAIL on +
// MAIL_MODE production → sent, otherwise skipped. URL: .env LICENSE_CMD_MAIL_URL.
// Other Amount → total only (no per-person distribution in the mail).
// A mail failure never fails the approval.
// ─────────────────────────────────────────────────────────────
const axios = require("axios");
const MediaOnboarding = require("../../../../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema");
const { isCmdApprovalMailOn, CMD_APPROVAL_MAIL_OFF_MESSAGE } = require("../../../../utils/cmdApprovalMailSwitch");
const { LICENSE_STATUS_NAMES } = require("../../../../utils/licenseStatusSync");
const { APPLICATION_DOCUMENTS, APPLICATION_TYPES, CMD_ROLE, fmtDate, fmtDateTime, plainHoardingBoundary } = require("../../../../utils/licenseFlowHelpers");

const { recipientFields, licenseEbMailRecipients } = require("../../../../utils/licenseEbMailRecipients"); // ✅ NEW — License & EB to / cc

const LICENSE_CMD_MAIL_TYPE = "licensecmdapproval";
const DEFAULT_LICENSE_CMD_MAIL_URL = "https://adinndigital.com/api/outdoormedia/licenseCmdApproval.php";
const mailEmailList = (v) => String(v || "").split(",").map((e) => e.trim()).filter(Boolean);
const plain = (d) => (d && d.toObject ? d.toObject() : d ? { ...d } : null);

const applicationBlock = (a) =>
  a
    ? {
        applicationNumber: a.applicationNumber || "",
        applicationAmount: Number(a.applicationAmount || 0),
        applicationTypeName: APPLICATION_TYPES[a.applicationType] || "New",
        propertyId: a.propertyId || "",
        lightingType: a.lightingType || "",
        length: Number(a.length || 0),
        breadth: Number(a.breadth || 0),
        width: Number(a.width || 0),
        totalSqFt: Number(a.totalSqFt || 0),
        propertyOwners: (a.propertyOwners || []).map((o) => o.name).filter(Boolean),
        noOfYears: Number(a.noOfYears || 0),
        hoardingBoundary: plainHoardingBoundary(a.hoardingBoundary), // ✅ NEW — zone / ward / area / location / street
        documents: Object.keys(APPLICATION_DOCUMENTS)
          .map((k) => ({ label: APPLICATION_DOCUMENTS[k], url: a.documents?.[k]?.filePath || "" }))
          .filter((d) => d.url),
      }
    : null;

/**
 * mail payload. stage "application": { application }; stage "amount": { request, application?, license? }
 * (license = current license being renewed)
 */
async function buildLicenseCmdMailPayload({ stage, application = null, request = null, license = null }) {
  const a = plain(application);
  const r = plain(request);
  const lic = plain(license);
  const src = stage === "amount" ? r : a;
  const media = await MediaOnboarding.findById(src.mediaId, "mediaDetails").lean();
  const face = (media?.mediaDetails || []).find((d) => String(d._id) === String(src.mediaDetailId)) || {};
  const cmdStep = (src.approvalSteps || []).find((s) => Number(s.role) === CMD_ROLE) || {};

  const data = {
    stage,
    requestType: stage === "amount" ? r.requestType : "First",
    media: {
      mediaCode: src.mediaCode || face.mediaCode || "",
      mediaName: src.mediaName || face.mediaName || "",
      mediaType: face.mediaType || "",
      state: face.state || "",
      city: src.city || face.city || "",
      location: face.location || "",
      fullAddress: [face.location, face.district, face.city, face.state].filter(Boolean).join(", "),
    },
    application: applicationBlock(a),
    amount:
      stage === "amount"
        ? {
            years: (r.financialYearAmounts || []).map((y) => ({ year: y.year, amount: Number(y.amount || 0) })),
            licenseAmount: Number(r.licenseAmount || 0),
            otherAmount: Number(r.otherAmount || 0),
            flagAmountEnabled: Number(r.flagAmountEnabled || 0),
            flagAmount: Number(r.flagAmount || 0),
            totalAmount: Number(r.totalAmount || 0),
          }
        : null,
    currentLicense:
      stage === "amount" && r.requestType === "Renewal" && lic
        ? {
            licenseNumber: lic.licenseNumber || "",
            licenseValidTill: fmtDate(lic.licenseValidTill),
            licenseStatusName: lic.licenseStatus ? LICENSE_STATUS_NAMES[lic.licenseStatus] || "" : "",
          }
        : null,
    remark: src.remark || "",
    cmdRemark: cmdStep.remark || "",
    requestedBy: (stage === "amount" ? src.requestedBy : src.createdBy) || "",
    requestedAt: fmtDateTime(stage === "amount" ? src.requestedAt : src.createdAt),
    approvedBy: cmdStep.by || "",
    approvedAt: fmtDateTime(src.cmdApprovedAt),
    resubmitCount: Number(src.resubmitCount || 0),
    lastRejectReason: src.lastRejectReason || "",
  };
  return {
    mailtype: LICENSE_CMD_MAIL_TYPE,
    ...recipientFields("license"), // ✅ CHANGED — License to / cc (LICENSE_TO_EMAIL / LICENSE_CC_EMAIL)
    data,
  };
}

/** send the CMD approved mail; never throws */
async function sendLicenseCmdMail(input) {
  const base = { mailtype: LICENSE_CMD_MAIL_TYPE, stage: input?.stage, sent: false };
  if (!isCmdApprovalMailOn()) return { ...base, message: CMD_APPROVAL_MAIL_OFF_MESSAGE };
  const mailMode = process.env.MAIL_MODE || "development";
  if (mailMode !== "production") return { ...base, message: `Mail skipped (MAIL_MODE=${mailMode}) — not sent` };
  try {
    const mailPayload = await buildLicenseCmdMailPayload(input);
    if (!mailPayload.to.length) return { ...base, message: `Mail skipped (${licenseEbMailRecipients("license").toKey} not set) — not sent` };
    const url = process.env.LICENSE_CMD_MAIL_URL || DEFAULT_LICENSE_CMD_MAIL_URL;
    const response = await axios.post(url, mailPayload, { headers: { "Content-Type": "application/json" } });
    const sent = !!(response.data && (response.data.status === "success" || response.data.success === true));
    return { ...base, sent, message: sent ? "License CMD approval mail sent successfully" : response.data?.message || "License CMD approval mail failed" };
  } catch (err) {
    console.error("❌ License CMD mail error:", err?.response?.data || err?.message || err);
    return { ...base, message: err?.response?.data?.message || err?.message || "Mail error" };
  }
}

module.exports = { sendLicenseCmdMail, buildLicenseCmdMailPayload, LICENSE_CMD_MAIL_TYPE };
