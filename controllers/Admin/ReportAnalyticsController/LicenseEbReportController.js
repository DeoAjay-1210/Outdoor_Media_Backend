// ─────────────────────────────────────────────────────────────
// ✅ NEW — Report Analytics: License report / EB report (READ-ONLY).
// POST /admin/report-analytics/license
// POST /admin/report-analytics/eb
// Body: { fy?: 2026 | startDate?: "YYYY-MM-DD", endDate?: "YYYY-MM-DD", city?, mediaType? } (same period rules as the
// other report-analytics endpoints). Roles 1-7. Only find().lean() with field projections; nothing is written.
// ─────────────────────────────────────────────────────────────
const MediaOnboarding = require("../../../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema");
const LicenseMaster = require("../../../models/Admin/MediaOnboardingSchema/LicenseMasterSchema");
const LicenseApplication = require("../../../models/Admin/MediaOnboardingSchema/LicenseApplicationSchema");
const LicenseAmountRequest = require("../../../models/Admin/MediaOnboardingSchema/LicenseAmountRequestSchema");
const LicenseOtherAmountRequest = require("../../../models/Admin/MediaOnboardingSchema/LicenseOtherAmountRequestSchema"); // ✅ NEW — License Dashboard (person amounts)
const EbMaster = require("../../../models/Admin/EbMasterSchema/EbMasterSchema");
const { successResponse, errorResponse } = require("../../../utils/response");
const RA = require("../../../utils/reportAnalytics");
const { computeLicenseReport, computeEbReport } = require("../../../utils/licenseEbReport");
const { computeLicenseDashboard } = require("../../../utils/licenseDashboard"); // ✅ NEW

const REPORT_ROLES = [1, 2, 3, 4, 5, 6, 7];
const allowed = (req) => REPORT_ROLES.includes(Number(req.user?.userType));
const nowIST = () => new Date(Date.now() + 330 * 60000);

const FACES = "mediaDetails._id mediaDetails.mediaCode mediaDetails.mediaName mediaDetails.mediaType mediaDetails.city mediaDetails.status mediaDetails.location mediaDetails.state mediaDetails.width mediaDetails.height mediaDetails.totalSqFt mediaDetails.frontView.filePath"; // ✅ + location / state / size / front view (Combined Sites popup)
const LICENSE_VERSION = "requestType licenseNumber paymentType validFrom licenseValidTill licenseAmount otherAmount flagAmountEnabled flagAmount totalAmount issuedAt";
const SELECT = {
  license: `mediaId mediaDetailId mediaCode mediaName city licenseStatus renewalCount ${LICENSE_VERSION} ${LICENSE_VERSION.split(" ").map((k) => `licenseHistory.${k}`).join(" ")}`,
  application: "mediaId mediaDetailId mediaCode mediaName city applicationNumber applicationAmount applicationType status cmdApprovedAt receipt.uploadedAt createdAt updatedAt",
  request: "requestType licenseApplicationId licenseId mediaId mediaDetailId mediaCode mediaName city totalAmount status cmdApprovedAt requestedAt updatedAt",
  eb: "entryType mediaId mediaName city mediaDetailIds faces.mediaDetailId faces.mediaCode faces.mediaName faces.city lineStatus createdAt application.status application.applicationFee application.approvedAt application.createdAt application.updatedAt receipt.uploadedAt advanceRequest.status advanceRequest.amount advanceRequest.approvedAt advanceRequest.requestedAt advanceRequest.updatedAt balanceRequest.status balanceRequest.balanceAmount balanceRequest.totalAmount balanceRequest.approvedAt balanceRequest.requestedAt balanceRequest.updatedAt connection.serviceConnectionNumber connection.activatedAt bills._id bills.billFromDate bills.billToDate bills.units bills.amount bills.status bills.approvalRole",
};

/** DB access (tests replace these) */
const db = {
  media: () => MediaOnboarding.find({}).select(FACES).maxTimeMS(25000).lean(),
  licenses: () => LicenseMaster.find({}).select(SELECT.license).maxTimeMS(25000).lean(),
  applications: () => LicenseApplication.find({ status: { $ne: "Rejected" } }).select(SELECT.application).maxTimeMS(25000).lean(),
  requests: () => LicenseAmountRequest.find({ status: { $ne: "Rejected" } }).select(SELECT.request).maxTimeMS(25000).lean(),
  ebLines: () => EbMaster.find({}).select(SELECT.eb).maxTimeMS(25000).lean(),
  // ✅ NEW — License Dashboard: rejected records included (CMD "not approved" counts)
  allApplications: () =>
    LicenseApplication.find({})
      .select(`${SELECT.application} licenseId rejectReason lastRejectReason applicationStatus applicationStatusAt applicationStatusHistory.status applicationStatusHistory.statusAt applicationStatusHistory.at`)
      .maxTimeMS(25000)
      .lean(),
  allRequests: () => LicenseAmountRequest.find({}).select(`${SELECT.request} rejectReason lastRejectReason createdAt licensedAt`).maxTimeMS(25000).lean(),
  dashboardLicenses: () => LicenseMaster.find({}).select(`${SELECT.license} licenseApplicationId applicationNumber licenseHistory.licenseApplicationId`).maxTimeMS(25000).lean(),
  otherAmounts: () =>
    LicenseOtherAmountRequest.find({ status: { $nin: ["Rejected", "Withdrawn"] } })
      .select("licenseApplicationId licenseId mediaId mediaDetailId mediaCode mediaName city parentRequestId sequence persons totalAmount status workStatus requestedAt cmdApprovedAt")
      .maxTimeMS(25000)
      .lean(),
};

const handler = (message, build) => async (req, res) => {
  try {
    if (!allowed(req)) return errorResponse(res, "Forbidden", null, 403);
    const parsed = RA.parseFilters({ ...(req.query || {}), ...(req.body || {}) });
    if (parsed.error) return errorResponse(res, parsed.error, null, 400);
    return successResponse(res, message, await build(parsed.filters));
  } catch (error) {
    return errorResponse(res, "Failed to build report", error.message, 500);
  }
};

const getLicenseReport = handler("License report fetched", async (f) => {
  const [media, licenses, applications, requests] = await Promise.all([db.media(), db.licenses(), db.applications(), db.requests()]);
  return computeLicenseReport({ media, licenses, applications, requests }, f, nowIST());
});

const getEbReport = handler("EB report fetched", async (f) => {
  const [media, lines] = await Promise.all([db.media(), db.ebLines()]);
  return computeEbReport({ media, lines }, f, nowIST());
});

// ✅ NEW — POST /admin/report-analytics/license-dashboard  Body: { city?, mediaType? } (no period: current state)
const getLicenseDashboard = async (req, res) => {
  try {
    if (!allowed(req)) return errorResponse(res, "Forbidden", null, 403);
    const body = { ...(req.query || {}), ...(req.body || {}) };
    const pick = (v) => (typeof v === "string" && v.trim() && !/^all\b/i.test(v.trim()) ? v.trim() : undefined);
    const [media, licenses, applications, requests, otherAmounts] = await Promise.all([db.media(), db.dashboardLicenses(), db.allApplications(), db.allRequests(), db.otherAmounts()]);
    const data = computeLicenseDashboard({ media, licenses, applications, requests, otherAmounts }, { city: pick(body.city), mediaType: pick(body.mediaType) }, nowIST());
    // echoed like every report-analytics answer: the app checks source / siteStatus before showing it
    const parsed = RA.parseFilters(body);
    const pf = parsed.error ? {} : parsed.filters;
    data.filters = {
      source: pf.source || body.source || "rentalMaster",
      siteStatus: pf.siteStatus || body.siteStatus || "all",
      city: pick(body.city) || null,
      mediaType: pick(body.mediaType) || null,
    };
    return successResponse(res, "License dashboard fetched", data);
  } catch (error) {
    return errorResponse(res, "Failed to build license dashboard", error.message, 500);
  }
};

module.exports = { getLicenseReport, getEbReport, getLicenseDashboard, db, REPORT_ROLES };
