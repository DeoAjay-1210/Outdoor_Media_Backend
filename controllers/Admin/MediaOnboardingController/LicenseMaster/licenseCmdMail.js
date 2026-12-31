// ─────────────────────────────────────────────────────────────
// ✅ CHANGED — License CMD approval mail → PHP (licenseCmdApproval.php,
// mailtype "licensecmdapproval"). Sent when the CMD APPROVES:
//   stage "application" — POST /admin/license-application-approval (action 1)
//   stage "amount"      — POST /admin/license-amount-approval (action 1)
//   ✅ NEW stage "otherAmount" — POST /admin/license-other-amount-approval (action 1): the main
//     Other Amount request and every additional (extra) request approved later (own PHP template)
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
        // ✅ NEW — Chennai application fee payment option (DD → beneficiary name)
        paymentType: a.applicationPaymentType || "",
        ddBeneficiaryName: a.applicationPaymentType === "DD" ? a.applicationDdBeneficiaryName || "" : "",
        documents: Object.keys(APPLICATION_DOCUMENTS)
          .map((k) => ({ label: APPLICATION_DOCUMENTS[k], url: a.documents?.[k]?.filePath || "" }))
          .filter((d) => d.url),
      }
    : null;

/**
 * mail payload. stage "application": { application }; stage "amount": { request, application?, license? }
 * (license = current license being renewed)
 */
// ✅ NEW — face media block (shared shape with the application / amount mail)
const mediaBlockOf = (face, src) => ({
  mediaCode: src.mediaCode || face.mediaCode || "",
  mediaName: src.mediaName || face.mediaName || "",
  mediaType: face.mediaType || "",
  state: face.state || "",
  city: src.city || face.city || "",
  location: face.location || "",
  fullAddress: [face.location, face.district, face.city, face.state].filter(Boolean).join(", "),
});

/**
 * ✅ NEW — stage "otherAmount" mail payload: { request } = the Other Amount request just approved.
 * Additional request → previousApprovedTotal = main request + earlier approved additional requests.
 */
async function buildLicenseOtherAmountMailPayload({ request }) {
  const r = plain(request);
  // lazy require: keeps this file loadable in unit tests that stub the models
  const LicenseApplication = require("../../../../models/Admin/MediaOnboardingSchema/LicenseApplicationSchema");
  const LicenseOtherAmountRequest = require("../../../../models/Admin/MediaOnboardingSchema/LicenseOtherAmountRequestSchema");
  const isAdditional = !!r.parentRequestId;
  const [media, application, parent, siblings] = await Promise.all([
    MediaOnboarding.findById(r.mediaId, "mediaDetails").lean(),
    r.licenseApplicationId ? LicenseApplication.findById(r.licenseApplicationId).lean() : null,
    isAdditional ? LicenseOtherAmountRequest.findById(r.parentRequestId, "totalAmount status").lean() : null,
    isAdditional ? LicenseOtherAmountRequest.find({ parentRequestId: r.parentRequestId, status: "Approved", _id: { $ne: r._id } }, "totalAmount").lean() : [],
  ]);
  const face = (media?.mediaDetails || []).find((d) => String(d._id) === String(r.mediaDetailId)) || {};
  const cmdStep = (r.approvalSteps || []).find((s) => Number(s.role) === CMD_ROLE) || {};
  const previousApprovedTotal = isAdditional
    ? Number(parent?.status === "Approved" ? parent.totalAmount || 0 : 0) + (siblings || []).reduce((s, x) => s + Number(x.totalAmount || 0), 0)
    : 0;
  const data = {
    stage: "otherAmount",
    media: mediaBlockOf(face, r),
    application: applicationBlock(application),
    otherAmount: {
      isAdditional,
      sequence: Number(r.sequence || 0),
      persons: (r.persons || []).map((p) => ({ name: p.name || "", amount: Number(p.amount || 0) })),
      totalAmount: Number(r.totalAmount || 0),
      previousApprovedTotal: Math.round(previousApprovedTotal * 100) / 100,
    },
    remark: r.remark || "",
    cmdRemark: cmdStep.remark || "",
    requestedBy: r.requestedBy || "",
    requestedAt: fmtDateTime(r.requestedAt),
    approvedBy: cmdStep.by || "",
    approvedAt: fmtDateTime(r.cmdApprovedAt),
    resubmitCount: Number(r.resubmitCount || 0),
    lastRejectReason: r.lastRejectReason || "",
  };
  return { mailtype: LICENSE_CMD_MAIL_TYPE, ...recipientFields("license"), data };
}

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
            // ✅ NEW — GST / LWF / application fee + payment option and DD beneficiaries
            gstEnabled: Number(r.gstEnabled || 0),
            gstAmount: Number(r.gstAmount || 0),
            lwfAmount: Number(r.lwfAmount || 0),
            applicationFeeAmount: Number(r.applicationFeeAmount || 0),
            paymentType: r.paymentType || "",
            ddBeneficiaries: r.paymentType === "DD" ? {
              applicationFee: r.ddBeneficiaries?.applicationFee || "",
              licenseLwf: r.ddBeneficiaries?.licenseLwf || "",
              gst: r.ddBeneficiaries?.gst || "",
            } : null,
            // ✅ NEW — flag amount payment option; DD → beneficiary name
            flagPaymentType: Number(r.flagAmountEnabled || 0) === 1 ? r.flagPaymentType || "" : "",
            flagDdBeneficiary: Number(r.flagAmountEnabled || 0) === 1 && r.flagPaymentType === "DD" ? r.ddBeneficiaries?.flag || "" : "",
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
    const mailPayload = input?.stage === "otherAmount" ? await buildLicenseOtherAmountMailPayload(input) : await buildLicenseCmdMailPayload(input); // ✅ CHANGED — + otherAmount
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

module.exports = { sendLicenseCmdMail, buildLicenseCmdMailPayload, buildLicenseOtherAmountMailPayload, LICENSE_CMD_MAIL_TYPE };
