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
const { computeLicenseDashboard, parseDashboardFilters } = require("../../../utils/licenseDashboard"); // ✅ NEW
const { computeEbDashboard } = require("../../../utils/ebDashboard"); // ✅ NEW — Dashboard → EB tab

const REPORT_ROLES = [1, 2, 3, 4, 5, 6, 7];
const allowed = (req) => REPORT_ROLES.includes(Number(req.user?.userType));
const nowIST = () => new Date(Date.now() + 330 * 60000);

const FACES = "mediaDetails._id mediaDetails.mediaCode mediaDetails.mediaName mediaDetails.mediaType mediaDetails.city mediaDetails.status mediaDetails.location mediaDetails.state mediaDetails.width mediaDetails.height mediaDetails.totalSqFt mediaDetails.frontView.filePath"; // ✅ + location / state / size / front view (Combined Sites popup)
const LICENSE_VERSION = "requestType licenseNumber paymentType validFrom licenseValidTill licenseAmount otherAmount flagAmountEnabled flagAmount totalAmount issuedAt";
const SELECT = {
  license: `mediaId mediaDetailId mediaCode mediaName city licenseStatus renewalCount ${LICENSE_VERSION} ${LICENSE_VERSION.split(" ").map((k) => `licenseHistory.${k}`).join(" ")}`,
  application: "mediaId mediaDetailId mediaCode mediaName city cityFlow applicationNumber applicationAmount applicationType status cmdApprovedAt receipt.uploadedAt createdAt updatedAt",
  request: "requestType licenseApplicationId licenseId mediaId mediaDetailId mediaCode mediaName city totalAmount status cmdApprovedAt requestedAt updatedAt",
  eb: "entryType mediaId mediaName city mediaDetailIds faces.mediaDetailId faces.mediaCode faces.mediaName faces.city lineStatus createdAt application.status application.applicationFee application.approvedAt application.createdAt application.updatedAt receipt.uploadedAt advanceRequest.status advanceRequest.amount advanceRequest.approvedAt advanceRequest.requestedAt advanceRequest.updatedAt balanceRequest.status balanceRequest.balanceAmount balanceRequest.totalAmount balanceRequest.approvedAt balanceRequest.requestedAt balanceRequest.updatedAt earlierBalances.status earlierBalances.balanceAmount connection.serviceConnectionNumber connection.activatedAt bills._id bills.billFromDate bills.billToDate bills.units bills.amount bills.status bills.approvalRole",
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
      .select(`${SELECT.application} licenseId approvalSteps rejectReason lastRejectReason applicationStatus applicationStatusAt applicationStatusHistory.status applicationStatusHistory.statusAt applicationStatusHistory.at createdBy createdByUserId hoardingBoundary.zone`)
      .maxTimeMS(25000)
      .lean(),
  allRequests: () =>
    LicenseAmountRequest.find({})
      .select(`${SELECT.request} approvalSteps rejectReason lastRejectReason createdAt licensedAt licenseAmount otherAmount flagAmountEnabled flagAmount requestedBy requestedByUserId`)
      .maxTimeMS(25000)
      .lean(),
  dashboardLicenses: () => LicenseMaster.find({}).select(`${SELECT.license} licenseApplicationId applicationNumber licenseHistory.licenseApplicationId`).maxTimeMS(25000).lean(),
  otherAmounts: () =>
    LicenseOtherAmountRequest.find({ status: { $nin: ["Rejected", "Withdrawn"] } })
      .select("licenseApplicationId licenseId mediaId mediaDetailId mediaCode mediaName city parentRequestId sequence persons totalAmount status workStatus requestedAt requestedBy cmdApprovedAt")
      .maxTimeMS(25000)
      .lean(),
  // ✅ NEW — EB Dashboard (no reject flow: rejected bills / lines are left out in utils/ebDashboard)
  dashboardEbLines: () =>
    EbMaster.find({})
      .select(
        "entryType mediaId mediaName city mediaDetailIds lineStatus createdAt " +
          "application.status application.approvalSteps application.applicationFee application.supplyType application.categoryOfSupply application.phase application.applicationDate application.createdAt application.approvedAt " +
          "receipt.uploadedAt " +
          "advanceRequest.status advanceRequest.approvalSteps advanceRequest.payeeName advanceRequest.updatedAt advanceRequest.amount advanceRequest.approvedAt advanceRequest.requestedAt " +
          "balanceRequest.status balanceRequest.approvalSteps balanceRequest.items balanceRequest.payeeName balanceRequest.payeeAmount balanceRequest.meterAmount balanceRequest.updatedAt balanceRequest.balanceAmount balanceRequest.totalAmount balanceRequest.approvedAt balanceRequest.requestedAt " +
          "earlierBalances.status earlierBalances.items earlierBalances.payeeName earlierBalances.payeeAmount earlierBalances.meterAmount earlierBalances.updatedAt earlierBalances.balanceAmount earlierBalances.approvedAt earlierBalances.requestedAt " +
          "connection.serviceConnectionNumber connection.meterNumber connection.activatedAt " +
          "bills._id bills.billFromDate bills.billToDate bills.units bills.amount bills.status bills.approvalRole bills.createdAt",
      )
      .maxTimeMS(25000)
      .lean(),
};

/** city / mediaType of a dashboard body ("All …" = no filter) */
const pickFilter = (v) => (typeof v === "string" && v.trim() && !/^all\b/i.test(v.trim()) ? v.trim() : undefined);
/** echoed like every report-analytics answer: the app checks source / siteStatus before showing it */
const echoFilters = (body) => {
  const parsed = RA.parseFilters(body);
  const pf = parsed.error ? {} : parsed.filters;
  return {
    source: pf.source || body.source || "rentalMaster",
    siteStatus: pf.siteStatus || body.siteStatus || "all",
    city: pickFilter(body.city) || null,
    mediaType: pickFilter(body.mediaType) || null,
  };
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

// ✅ Users who may see every user's applications on the License Dashboard (Rental Manager, CMD, Admin);
// everyone else is always limited to the applications they created.
const DASHBOARD_ALL_USER_ROLES = [2, 3, 6];

// ✅ NEW — POST /admin/report-analytics/license-dashboard
// Body: { period, month, fy, fromDate, toDate, userId, applicationStatus, progressStatus, applicationType, zone, city, state, mediaType }
// (see parseDashboardFilters). Every card, chart and row of the answer uses the same filters.
const getLicenseDashboard = async (req, res) => {
  try {
    if (!allowed(req)) return errorResponse(res, "Forbidden", null, 403);
    const body = { ...(req.query || {}), ...(req.body || {}) };
    const pick = (v) => (typeof v === "string" && v.trim() && !/^all\b/i.test(v.trim()) ? v.trim() : undefined);
    const today = nowIST();
    const parsedDash = parseDashboardFilters(body, today);
    if (parsedDash.error) return errorResponse(res, parsedDash.error, null, 400);
    const allUsers = DASHBOARD_ALL_USER_ROLES.includes(Number(req.user?.userType));
    const ownId = String(req.user?.userId || req.user?._id || ""); // authMiddleware sets userId
    const ownName = String(req.user?.userName || "").trim();
    const dash = {
      ...parsedDash.filters,
      allUsers,
      userId: allUsers ? parsedDash.filters.userId : ownId || (ownName ? `name:${ownName}` : "__none__"),
      ownName: allUsers ? undefined : ownName || undefined, // name fallback for applications saved without a user id
    };
    const [media, licenses, applications, requests, otherAmounts] = await Promise.all([db.media(), db.dashboardLicenses(), db.allApplications(), db.allRequests(), db.otherAmounts()]);
    const data = computeLicenseDashboard({ media, licenses, applications, requests, otherAmounts }, dash, today);
    data.access = { allUsers, userId: allUsers ? dash.userId || null : ownId, userName: String(req.user?.userName || "") };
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

// ✅ NEW — POST /admin/report-analytics/eb-dashboard
// Body: { fy? | startDate? + endDate?, city?, mediaType? } — ✅ CHANGED: + period (same rules as the other report-analytics
// endpoints). No fy / startDate sent → no period (every line / bill). Sites are always as on today (all sites, no Sites filter).
const getEbDashboard = async (req, res) => {
  try {
    if (!allowed(req)) return errorResponse(res, "Forbidden", null, 403);
    const body = { ...(req.query || {}), ...(req.body || {}) };
    const sent = (v) => v !== undefined && v !== null && v !== "";
    let period = {};
    if (sent(body.fy) || sent(body.startDate) || sent(body.endDate)) {
      const parsed = RA.parseFilters(body);
      if (parsed.error) return errorResponse(res, parsed.error, null, 400);
      period = { start: parsed.filters.start, end: parsed.filters.end };
    }
    const [media, lines] = await Promise.all([db.media(), db.dashboardEbLines()]);
    const data = computeEbDashboard({ media, lines }, { city: pickFilter(body.city), mediaType: pickFilter(body.mediaType), ...period }, nowIST());
    data.filters = echoFilters(body);
    return successResponse(res, "EB dashboard fetched", data);
  } catch (error) {
    return errorResponse(res, "Failed to build EB dashboard", error.message, 500);
  }
};

module.exports = { getLicenseReport, getEbReport, getLicenseDashboard, getEbDashboard, db, REPORT_ROLES };
