/**
 * Report Analytics — READ-ONLY endpoints.
 * Every handler only runs find().lean() with a field projection and feeds the
 * result to the pure aggregations in utils/reportAnalytics.js. Nothing here
 * calls a function that creates or updates bills, ledgers or any other record.
 */
const MediaOnboarding = require("../../../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema");
const RentRevision = require("../../../models/Admin/MediaOnboardingSchema/RentRevisionSchema");
const { successResponse, errorResponse } = require("../../../utils/response");
const RA = require("../../../utils/reportAnalytics");
const Ledger = require("../MediaOnboardingController/LedgerNew2Controller");
const { mediaAsOfDate, landOwnersAsOfDate, getRentForDueDate } = require("../../../utils/appraisalRent");
const { pendingRoleOf } = require("../DashboardController/DashboardExtras");

// The ledger's own (pure, read-only) helpers — the Rental Master cycle calculation.
const LEDGER_LIB = {
  getAllDueCycles: Ledger.getAllDueCycles,
  getOverallSummaryForCycle: Ledger.getOverallSummaryForCycle,
  resolveExpectedGstForCycle: Ledger.resolveExpectedGstForCycle,
  mediaAsOfDate,
  getRentForDueDate,
  pendingRoleOf, // the dashboard's approval-stage helper (which role a pending bill waits on)
};

// Roles 1-4 (Rental Executive, Rental Manager, CMD, Other/view-only).
// Deliberately stricter than the dashboard's helper, which also admits role 5.
const ALLOWED_ROLES = [1, 2, 3, 4, 5, 6, 7]; // ✅ CHANGED — + 5 Accounts, 6 Admin; ✅ + 7 License & EB Executive (every user type)
const allowedRole = (req) => ALLOWED_ROLES.includes(Number(req.user?.userType));
// ✅ NEW — /report-analytics/overview only: every role (1-5)
const OVERVIEW_ROLES = [1, 2, 3, 4, 5, 6, 7]; // ✅ CHANGED — + 6 Admin, + 7
// ✅ NEW — License & EB Executive (7): only /report-analytics/overview and /report-analytics/rent
const LICENSE_EB_ROLE = 7;
const overviewAllowedRole = (req) => OVERVIEW_ROLES.includes(Number(req.user?.userType)) || Number(req.user?.userType) === LICENSE_EB_ROLE; // ✅ CHANGED — + 7
const allowedRoleOr = (extraRoles) => (req) => allowedRole(req) || extraRoles.includes(Number(req.user?.userType));

// face fields every chart reads: names / type / city for filters and labels, status for the site-status filter
const FACE = "siteCode mediaDetails.mediaName mediaDetails.mediaCode mediaDetails.mediaType mediaDetails.city mediaDetails.status";

// stored New Bill / Advance Bill fields the analytics read beyond the amounts: GST mode (direct vs hold), the parent bill,
// the creation date ("created Nov 2026 for Dec 2026") and the bill status
const ARREARS_EXTRA = "arrearsDue.withGst arrearsDue.parentRentalDueId arrearsDue.createdAt arrearsDue.ownerApprovalDate arrearsDue.status";

// Payments under Rental Master = the Rental Master cycle calculation: ledger rules need owner amounts,
// paid-state rows, bill labels, billing anchors and appraisal history (no bank, PAN or contact fields).
const RM_PAYMENTS = `${FACE} mediaDetails._id mediaDetails.status ledgerHistory ledger gstApplicableFlag appraisal.history rentalPayment.billingStartDate rentalPayment.lastBillPaidDate rentalPayment.paymentFrequency rentalPayment.customPaymentFrequency rentalPayment.totalRentalAmount rentalPayment.gstAmount rentalPayment.gstApplicable rentalPayment.rentalOutstandingHistory rentalPayment.gstOutstandingHistory gstBalanceHistory.dueMonth gstBalanceHistory.gstAmount gstBalanceHistory.isPaid gstBalanceHistory.utrNumber gstBalanceHistory.ownerId gstBalanceHistory.landOwnerId rentalDue.dueDate rentalDue.dueMonth rentalDue.withGst rentalDue.approvalStatus rentalDue.updatedAt arrearsDue._id arrearsDue.type arrearsDue.label arrearsDue.dueMonth arrearsDue.dueDate arrearsDue.baseAmount arrearsDue.gstAmount arrearsDue.netPayable arrearsDue.approvalStatus arrearsDue.approvalSteps.role arrearsDue.approvalSteps.status arrearsDue.approvalSteps.userName arrearsDue.approvalSteps.approvedAt arrearsDue.adjustInMonth arrearsDue.mediaDetailId arrearsDue.rentPaid arrearsDue.gstPaid arrearsDue.payments ${ARREARS_EXTRA} landOwners._id landOwners.landOwnerMasterId landOwners.paymentCategory landOwners.cashAmount landOwners.onlineAmount landOwners.shareAmount landOwners.gstApplicable landOwners.gstAmount landOwners.tdsAmount`;

// the site's stored payment cycle (rentalPayment.paymentFrequency, + months when custom): the "Payment Cycle" column of the detail popups
const CYCLE = "rentalPayment.paymentFrequency rentalPayment.customPaymentFrequency";

// the landlords' names (no bank, PAN or contact fields); the media codes come from mediaDetails, already read. Listed by the
// payments / outstanding detail dialogs
const DETAIL_IDS = "landOwners.name";

/**
 * Field projection per chart and data source ("rentalMaster" | "ledger").
 * `both` = the chart is the same for either source (not a ledger/Rental Master record).
 * A missing source means the combination is NOT SUPPORTED: no query is run and the
 * response says so (with the reason) instead of returning misleading zeros.
 */
const SELECT = {
  filters: `${FACE} createdAt`,
  payments: {
    ledger: `${FACE} mediaDetails._id ledgerHistory ${CYCLE} ${ARREARS_EXTRA} arrearsDue._id arrearsDue.type arrearsDue.label arrearsDue.dueMonth arrearsDue.dueDate arrearsDue.baseAmount arrearsDue.gstAmount arrearsDue.netPayable arrearsDue.approvalStatus arrearsDue.approvalSteps.role arrearsDue.approvalSteps.status arrearsDue.approvalSteps.userName arrearsDue.approvalSteps.approvedAt arrearsDue.adjustInMonth arrearsDue.mediaDetailId arrearsDue.rentPaid arrearsDue.gstPaid arrearsDue.payments`,
    rentalMaster: `${RM_PAYMENTS} ${DETAIL_IDS}`,
  },
  media: { both: `${FACE} createdAt ${CYCLE}` },
  // Agreements: the current agreement and every filed version (dates, reminder days, document type) + the site's payment cycle / landlords for the popup rows
  agreements: { both: `${FACE} agreement.startDate agreement.endDate agreement.reminderBeforeExpiry agreement.agreementStatus agreement.status agreement.agreementPDF.filePath agreement.agreementPDF.originalName agreement.agreementPDF.fileName agreementHistory.startDate agreementHistory.endDate agreementHistory.reminderBeforeExpiry agreementHistory.agreementStatus agreementHistory.agreementPDF.filePath agreementHistory.agreementPDF.originalName agreementHistory.agreementPDF.fileName ${CYCLE} ${DETAIL_IDS}` },
  appraisal: { rentalMaster: "" }, // set below: the bills query + the appraisal subdocument
  // Outstanding payments = the Rental Master / Ledger cycle calculation (same fields as Payments) plus
  // the face ids on BOTH sides — a projection keeps a nested _id only when listed — so stale rows
  // (rentalDue.mediaDetailId not on a current face) can be left out before cycles are walked.
  // (bill amounts feed the optional export detail rows, `details: true`)
  bills: { rentalMaster: `${RM_PAYMENTS} ${DETAIL_IDS} mediaDetails._id mediaDetails.siteBillMode rentalPayment.status rentalDue._id rentalDue.mediaDetailId rentalDue.status rentalDue.baseAmount rentalDue.gstAmount rentalDue.netPayable rentalDue.currentPendingRole rentalDue.approvalSteps.role rentalDue.approvalSteps.status rentalDue.approvalSteps.userName rentalDue.approvalSteps.approvedAt arrearsDue._id arrearsDue.type arrearsDue.label arrearsDue.dueMonth arrearsDue.dueDate arrearsDue.baseAmount arrearsDue.gstAmount arrearsDue.netPayable arrearsDue.approvalStatus arrearsDue.approvalSteps.role arrearsDue.approvalSteps.status arrearsDue.approvalSteps.userName arrearsDue.approvalSteps.approvedAt arrearsDue.adjustInMonth arrearsDue.mediaDetailId arrearsDue.rentPaid arrearsDue.gstPaid arrearsDue.payments` },
  // GST under Ledger = the Ledger Entry GST calculation (expected GST per bill cycle, paid from
  // gstBalanceHistory / the ledger) + onboarding GST rows — the same fields as the cycle calculation.
  gst: {
    // (+ the bill's approval steps: the Pending Approval rows show who approved and who is pending)
    ledger: `${RM_PAYMENTS} ${DETAIL_IDS} rentalDue.approvalFlow rentalDue.approvalSteps.role rentalDue.approvalSteps.status rentalDue.approvalSteps.userName rentalDue.approvalSteps.approvedAt arrearsDue._id arrearsDue.type arrearsDue.label arrearsDue.dueMonth arrearsDue.dueDate arrearsDue.baseAmount arrearsDue.gstAmount arrearsDue.netPayable arrearsDue.approvalStatus arrearsDue.approvalSteps.role arrearsDue.approvalSteps.status arrearsDue.approvalSteps.userName arrearsDue.approvalSteps.approvedAt arrearsDue.adjustInMonth arrearsDue.mediaDetailId arrearsDue.rentPaid arrearsDue.gstPaid arrearsDue.payments`,
    // (the bill month and status label the optional per-bill detail rows)
    rentalMaster: `${FACE} rentalDue.dueDate rentalDue.dueMonth rentalDue.approvalStatus rentalDue.status rentalDue.gstAmount rentalDue.withGst rentalPayment.gstOutstandingHistory ${CYCLE} ${DETAIL_IDS} mediaDetails._id rentalDue._id arrearsDue.type arrearsDue.dueMonth arrearsDue.dueDate arrearsDue.gstAmount arrearsDue.netPayable arrearsDue.baseAmount arrearsDue.approvalStatus arrearsDue.adjustInMonth arrearsDue.mediaDetailId arrearsDue.rentPaid arrearsDue.gstPaid ${ARREARS_EXTRA}`,
  },
  // Rent = the Ledger Entry RENT calculation (rent per bill cycle, GST excluded) + onboarding rent outstanding rows, with the
  // CMD appraisal hold (bill hold / site hold) that moves a cycle's unpaid rent to Hold. Source-independent: rent is a Ledger figure.
  rent: {
    // (+ the face ids / bill mode: the bill index leaves stale rows out and follows a single-bill site's furthest-along row)
    both: `${RM_PAYMENTS} ${DETAIL_IDS} mediaDetails._id mediaDetails.siteBillMode rentalDue._id rentalDue.mediaDetailId rentalDue.approvalFlow rentalDue.status rentalDue.approvalSteps.role rentalDue.approvalSteps.status rentalDue.approvalSteps.userName rentalDue.approvalSteps.approvedAt rentalDue.appraisalHold.hold rentalDue.appraisalHold.heldAt rentalDue.appraisalHold.releasedAt appraisal.appraisalHold appraisal.appraisalHoldDate arrearsDue._id arrearsDue.type arrearsDue.label arrearsDue.dueMonth arrearsDue.dueDate arrearsDue.baseAmount arrearsDue.gstAmount arrearsDue.netPayable arrearsDue.approvalStatus arrearsDue.approvalSteps.role arrearsDue.approvalSteps.status arrearsDue.approvalSteps.userName arrearsDue.approvalSteps.approvedAt arrearsDue.adjustInMonth arrearsDue.mediaDetailId arrearsDue.rentPaid arrearsDue.gstPaid arrearsDue.payments`,
  },
  tds: {
    // + the rent ledger rows (the Ledger records the TDS deduction with the rent payment) and the owner TDS settings they are priced with
    ledger: `${FACE} tdsBalanceHistory ledger ledgerHistory landOwners._id landOwners.landOwnerMasterId landOwners.name landOwners.paymentCategory landOwners.tdsApplicable landOwners.tdsAmount landOwners.tdsHold rentalPayment.totalRentalAmount appraisal.history ${CYCLE}`,
    rentalMaster: `${FACE} rentalDue._id rentalDue.dueDate rentalDue.dueMonth rentalDue.approvalStatus rentalDue.status rentalDue.updatedAt landOwners._id landOwners.name landOwners.tdsApplicable landOwners.tdsAmount landOwners.tdsHold rentalPayment.totalRentalAmount ${CYCLE} appraisal.history`,
  },
};

// Appraisals: each appraisal's status comes from the stored bill of its month (approval status / steps, CMD appraisal hold — the fields
// /admin/appraisal-hold-remarks reads) and from the Ledger's payment calculation (the same cycle projection as Payment analytics / Outstanding).
// = the bills projection, with the whole `appraisal` subdocument (history + revisions) instead of its `appraisal.history` part, plus the hold fields.
SELECT.appraisal.rentalMaster = [
  ...new Set([
    ...SELECT.bills.rentalMaster.split(/\s+/).filter((t) => t && !t.startsWith("appraisal.")),
    "appraisal",
    "rentalDue.dueDate", "rentalDue.approvalStatus", "rentalDue.status", "rentalDue.approvalFlow", "rentalDue.currentPendingRole",
    "rentalDue.appraisalHold.hold", "rentalDue.appraisalHold.heldAt", "rentalDue.appraisalHold.releasedAt",
  ]),
].join(" ");

// TDS Total / Paid / Upcoming: Rental Master's configured TDS of the generated bills + the Ledger's recorded deductions (source-independent)
SELECT.tdsStatus = { both: `${FACE} rentalDue._id rentalDue.dueDate rentalDue.dueMonth rentalDue.approvalStatus rentalDue.status rentalDue.updatedAt landOwners._id landOwners.landOwnerMasterId landOwners.name landOwners.tdsApplicable landOwners.tdsAmount landOwners.tdsHold landOwners.paymentCategory rentalPayment.totalRentalAmount appraisal.history tdsBalanceHistory ledger ledgerHistory ${CYCLE}` };

// Campaign Live Status: the stored bills (campaignStatus is per bill) + the site's face / landlord / city labels for the popup rows
// + the approval fields (only CMD-approved bills count) and the site's rent / GST / bill-mode fields (a single-bill site's real monthly amount is shared by its Live / Not Live faces)
SELECT.campaign = { both: `${FACE} siteBillMode mediaDetails._id mediaDetails.siteBillMode gstApplicableFlag appraisal.history rentalPayment.totalRentalAmount rentalPayment.gstAmount rentalPayment.gstApplicable landOwners.gstApplicable landOwners.gstAmount landOwners.paymentCategory landOwners.shareAmount landOwners.onlineAmount rentalDue._id rentalDue.mediaDetailId rentalDue.dueDate rentalDue.dueMonth rentalDue.baseAmount rentalDue.gstAmount rentalDue.withGst rentalDue.approvalStatus rentalDue.approvalFlow rentalDue.approvalSteps.role rentalDue.approvalSteps.status rentalDue.campaignStatus rentalDue.campaignName rentalDue.updatedAt ${CYCLE} ${DETAIL_IDS}` };

const UNSUPPORTED = {
  appraisal: { ledger: "Ledger records hold payments only; appraisals are Rental Master records (appraisal history)." },
  bills: { ledger: "Outstanding payments come from the Rental Master cycle calculation; the ledger alone has no bills to be paid." },
};

const COMPUTE = {
  payments: {
    ledger: (d, f, lib) => RA.computePayments(d, f),
    rentalMaster: (d, f, lib) => RA.computeRentalMasterPayments(d, f, lib || LEDGER_LIB),
  },
  media: { both: (d, f) => RA.computeMedia(d, f) },
  agreements: { both: (d, f) => RA.computeAgreements(d, f) },
  appraisal: { rentalMaster: (d, f, lib) => RA.computeAppraisal(d, f, undefined, { payments: RA.cyclePaymentIndex(d, f, lib || LEDGER_LIB), lib: lib || LEDGER_LIB }) },
  bills: { rentalMaster: (d, f, lib) => RA.computeOutstanding(d, f, lib || LEDGER_LIB) },
  gst: { ledger: (d, f, lib) => RA.computeLedgerGst(d, f, lib || LEDGER_LIB), rentalMaster: (d, f, lib) => RA.computeGst(d, f, lib) },
  campaign: { both: (d, f, lib) => RA.computeCampaign(d, f, lib || LEDGER_LIB) },
  rent: { both: (d, f, lib) => RA.computeLedgerRent(d, f, lib || LEDGER_LIB) },
  tdsStatus: { both: (d, f) => RA.computeTdsOverview(d, f, { landOwnersAsOfDate }) },
  tds: {
    ledger: (d, f) => RA.computeTds(d, f, { landOwnersAsOfDate }),
    rentalMaster: (d, f) => RA.computeTdsRentalMaster(d, f, { landOwnersAsOfDate }),
  },
};

const load = (select) => MediaOnboarding.find({}).select(select).maxTimeMS(25000).lean();

/** Which projection/aggregation serves a chart for a source; null when unsupported. */
const resolve = (chart, source) => {
  const key = SELECT[chart].both ? "both" : source;
  return SELECT[chart][key] ? { select: SELECT[chart][key], compute: COMPUTE[chart][key], sourceIndependent: key === "both" } : null;
};

/**
 * One chart's payload for already-parsed filters (shared by the single-chart endpoints and /overview, so the
 * calculation exists once). `db.load` is the only DB access; tests may replace it.
 */
const db = { load };
const buildSection = async (chart, f) => {
  const route = resolve(chart, f.source);
  if (!route) {
    return {
      filters: { source: f.source, siteStatus: f.siteStatus },
      supported: false,
      reason: UNSUPPORTED[chart]?.[f.source] || "Not available for this data source.",
      buckets: [],
      summary: {},
      meta: {},
    };
  }
  // site-status filter (active / inactive / all) narrows the sites before any chart is computed;
  // the media chart counts faces like the dashboard, so it applies the status per face itself
  const loaded = await db.load(route.select);
  const pendingRevisions = await RentRevision.find({ status: "Pending" }).lean().catch(() => []);
  const allRevisions = await RentRevision.find({ status: { $in: ["Pending", "Approved"] }, billType: { $nin: ["NORMAL_BILL", "CANCEL"] } }).lean();
  const lib = { ...LEDGER_LIB, pendingRevisions, allRevisions, loaded };
  RA.noteFaceCounts(loaded); // ✅ NEW — every "sites" count is in faces (mediaDetails): each media's active face count
  const docs = chart === "media" ? loaded : RA.applySiteStatus(loaded, f);
  const data = route.compute(docs, f, lib);
  // ✅ NEW — rowsPaging: this server pages the Outstanding payments popup (upcoming-bills with body.rows)
  return { ...data, supported: true, sourceIndependent: route.sourceIndependent, // popups paged on the server: Outstanding payments, Payment analytics (Rental Master cycle rows), GST (Ledger GST rows)
...((chart === "bills" || (chart === "payments" && f.source === "rentalMaster") || (chart === "gst" && f.source === "ledger") || ["appraisal", "agreements", "tdsStatus", "campaign", "rent"].includes(chart)) ? { rowsPaging: true } : {}) };
};

const makeHandler = (chart, message, extraRoles = []) => async (req, res) => { // ✅ CHANGED — + extraRoles (default none)
  try {
    if (!allowedRoleOr(extraRoles)(req)) return errorResponse(res, "Forbidden", null, 403);
    const parsed = RA.parseFilters({ ...(req.query || {}), ...(req.body || {}) });
    if (parsed.error) return errorResponse(res, parsed.error, null, 400);
    return successResponse(res, message, await buildSection(chart, parsed.filters));
  } catch (error) {
    return errorResponse(res, "Failed to build analytics", error.message, 500);
  }
};

// ✅ NEW — /report-analytics/upcoming-bills with body.rows: the Outstanding payments popup's page (one row per landlord,
// searched / sorted / paginated on the server) under data.billRows. Without body.rows the response is unchanged.
const { buildBillRowsPage, buildPaymentRowsPage, buildGstRowsPage, buildAppraisalRowsPage, buildAgreementRowsPage, buildCampaignRowsPage, buildTdsRowsPage, buildRentRowsPage } = require("../../../utils/reportRowsPage"); // ✅ one file for every popup page
const billsHandler = makeHandler("bills", "Upcoming bill analytics fetched");
const getBillAnalytics = async (req, res) => {
  const body = { ...(req.query || {}), ...(req.body || {}) };
  const rowsQuery = body.rows && typeof body.rows === "object" ? body.rows : null;
  if (!rowsQuery) return billsHandler(req, res);
  try {
    if (!allowedRole(req)) return errorResponse(res, "Forbidden", null, 403);
    const parsed = RA.parseFilters(body);
    if (parsed.error) return errorResponse(res, parsed.error, null, 400);
    const keepRecords = parsed.filters.details; // the caller asked for every record too
    const data = await buildSection("bills", { ...parsed.filters, details: true });
    const { billRecords, ...rest } = data;
    return successResponse(res, "Upcoming bill analytics fetched", {
      ...rest,
      ...(keepRecords && billRecords ? { billRecords } : {}),
      ...(billRecords ? { billRows: buildBillRowsPage(billRecords, rowsQuery) } : {}),
    });
  } catch (error) {
    return errorResponse(res, "Failed to build analytics", error.message, 500);
  }
};

// ✅ NEW — /report-analytics/payments and /gst with body.rows: the popup's page under data.detailRows (Payments = one row per
// site, GST = one per site bill cycle; grouped per landlord, searched / sorted / paged on the server). Without body.rows: unchanged.
const makeRowsHandler = (chart, message, buildPage, extraRoles = []) => { // ✅ CHANGED — + extraRoles (default none)
  const plain = makeHandler(chart, message, extraRoles);
  return async (req, res) => {
    const body = { ...(req.query || {}), ...(req.body || {}) };
    const rowsQuery = body.rows && typeof body.rows === "object" ? body.rows : null;
    if (!rowsQuery) return plain(req, res);
    try {
      if (!allowedRoleOr(extraRoles)(req)) return errorResponse(res, "Forbidden", null, 403);
      const parsed = RA.parseFilters(body);
      if (parsed.error) return errorResponse(res, parsed.error, null, 400);
      const keepRecords = parsed.filters.details;
      // the detail lists only feed the page (appraisal's revisions too); they ship only when `details` was asked for
      const data = await buildSection(chart, { ...parsed.filters, details: true });
      const { records, revisions, sourceDetails, ...rest } = data;
      return successResponse(res, message, {
        ...rest,
        ...(keepRecords && records ? { records } : {}),
        ...(keepRecords && revisions ? { revisions } : {}),
        ...(keepRecords && sourceDetails ? { sourceDetails } : {}),
        ...(Array.isArray(records) ? { detailRows: buildPage(records, rowsQuery, data) } : {}), // data: the whole section (TDS reads sourceDetails)
      });
    } catch (error) {
      return errorResponse(res, "Failed to build analytics", error.message, 500);
    }
  };
};
const getPaymentAnalytics = makeRowsHandler("payments", "Payment analytics fetched", buildPaymentRowsPage);
const getGstAnalytics = makeRowsHandler("gst", "GST analytics fetched", buildGstRowsPage);
const getAppraisalAnalytics = makeRowsHandler("appraisal", "Appraisal analytics fetched", buildAppraisalRowsPage); // ✅ NEW — + body.rows
const getAgreementAnalytics = makeRowsHandler("agreements", "Agreement analytics fetched", buildAgreementRowsPage); // ✅ NEW — + body.rows
const getTdsStatusAnalytics = makeRowsHandler("tdsStatus", "TDS status analytics fetched", buildTdsRowsPage); // ✅ NEW — + body.rows
const getCampaignAnalytics = makeRowsHandler("campaign", "Campaign live status analytics fetched", buildCampaignRowsPage); // ✅ NEW — + body.rows
const getRentAnalytics = makeRowsHandler("rent", "Rent analytics fetched", buildRentRowsPage, [LICENSE_EB_ROLE]); // ✅ NEW — Rent (Ledger rent per bill cycle); ✅ + 7

const getFilterOptions = async (req, res) => {
  try {
    if (!allowedRole(req)) return errorResponse(res, "Forbidden", null, 403);
    const docs = await db.load(SELECT.filters);
    return successResponse(res, "Analytics filters fetched", RA.computeFilterOptions(docs));
  } catch (error) {
    return errorResponse(res, "Failed to load filter options", error.message, 500);
  }
};

// response key -> internal chart name
const OVERVIEW_SECTIONS = {
  filters: "filters",
  payments: "payments",
  media: "media",
  appraisal: "appraisal",
  upcomingBills: "bills",
  gst: "gst",
  tds: "tds",
  agreements: "agreements",
  tdsStatus: "tdsStatus",
  campaign: "campaign", // appended: the keys above keep their order
  rent: "rent", // ✅ NEW — appended
};
const OVERVIEW_CONCURRENCY = 3; // each section reads the collection once: bounded, not 9 at once

/**
 * POST /report-analytics/overview — every section above in one response, each exactly as its own endpoint
 * returns it. A section that fails is null with its message under data.errors (never zeros / empty data);
 * if every section fails the normal 500 is returned. Auth, role and filter validation are the same as the
 * single endpoints (403 / 400 for the whole request).
 */
const getOverview = async (req, res) => {
  try {
    if (!overviewAllowedRole(req)) return errorResponse(res, "Forbidden", null, 403); // ✅ CHANGED — roles 1-5
    const parsed = RA.parseFilters({ ...(req.query || {}), ...(req.body || {}) });
    if (parsed.error) return errorResponse(res, parsed.error, null, 400);
    const f = parsed.filters;
    const keys = Object.keys(OVERVIEW_SECTIONS);
    // optional per-section data source (body.sections = { gst: { source: "ledger" } }): some charts pin their own
    // source (e.g. GST = Ledger) while the rest follow the selected one. Same parse and validation as a single call.
    const base = { ...(req.query || {}), ...(req.body || {}) };
    const own = {};
    for (const [key, o] of Object.entries(base.sections && typeof base.sections === "object" ? base.sections : {})) {
      if (!OVERVIEW_SECTIONS[key] || !o || o.source === undefined) continue;
      const p = RA.parseFilters({ ...base, source: o.source });
      if (p.error) return errorResponse(res, p.error, null, 400);
      own[key] = p.filters;
    }
    const data = {};
    const errors = {};
    let next = 0;
    const worker = async () => {
      while (next < keys.length) {
        const key = keys[next++];
        try {
          const chart = OVERVIEW_SECTIONS[key];
          data[key] = chart === "filters" ? RA.computeFilterOptions(await db.load(SELECT.filters)) : await buildSection(chart, own[key] || f);
        } catch (error) {
          data[key] = null;
          errors[key] = error.message || "Failed to build analytics";
        }
      }
    };
    await Promise.all(Array.from({ length: OVERVIEW_CONCURRENCY }, worker));
    const failed = Object.keys(errors);
    if (failed.length === keys.length) return errorResponse(res, "Failed to build analytics", errors[failed[0]], 500);
    const ordered = Object.fromEntries(keys.map((k) => [k, data[k]]));
    return successResponse(res, "Report analytics overview fetched", failed.length ? { ...ordered, errors } : ordered);
  } catch (error) {
    return errorResponse(res, "Failed to build analytics", error.message, 500);
  }
};

module.exports = {
  ALLOWED_ROLES,
  SELECT, // field projection per chart and source — the data sources named on the charts
  allowedRole,
  getFilterOptions,
  getOverview,
  db, // DB access seam (tests only)
  resolve,
  getPaymentAnalytics, // ✅ CHANGED — + body.rows (popup page); without it the same as before
  getMediaAnalytics: makeHandler("media", "Media analytics fetched"),
  getAgreementAnalytics, // ✅ CHANGED — + body.rows (popup page); without it the same as before
  getAppraisalAnalytics, // ✅ CHANGED — + body.rows (popup page); without it the same as before
  getBillAnalytics, // ✅ CHANGED — + body.rows (popup page); without it the same as before
  getGstAnalytics, // ✅ CHANGED — + body.rows (popup page); without it the same as before
  getTdsAnalytics: makeHandler("tds", "TDS analytics fetched"),
  getTdsStatusAnalytics, // ✅ CHANGED — + body.rows (popup page); without it the same as before
  getCampaignAnalytics, // ✅ CHANGED — + body.rows (popup page); without it the same as before
  getRentAnalytics, // ✅ NEW — Rent analytics (+ body.rows popup page)
};
