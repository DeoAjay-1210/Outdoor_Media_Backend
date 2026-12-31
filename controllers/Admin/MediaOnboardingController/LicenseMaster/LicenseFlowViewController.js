// ─────────────────────────────────────────────────────────────
// ✅ NEW — License flow views
//   Step 7  POST /admin/license-application-list    one row per face (application / license), stage + nextAction
//   Step 8  POST /admin/license-application-detail  application, amount requests, current license, history, timeline
// ─────────────────────────────────────────────────────────────
const mongoose = require("mongoose");
const LicenseApplication = require("../../../../models/Admin/MediaOnboardingSchema/LicenseApplicationSchema");
const LicenseAmountRequest = require("../../../../models/Admin/MediaOnboardingSchema/LicenseAmountRequestSchema");
const LicenseMaster = require("../../../../models/Admin/MediaOnboardingSchema/LicenseMasterSchema");
const MediaOnboarding = require("../../../../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema"); // ✅ NEW — face mediaType
const { successResponse, errorResponse } = require("../../../../utils/response");
const { LICENSE_STATUS_NAMES } = require("../../../../utils/licenseStatusSync");
const H = require("../../../../utils/licenseFlowHelpers");
const { toApplicationResponse, toAmountResponse, toLicenseResponse } = require("./LicenseFlowController");
const OAC = require("./LicenseOtherAmountController"); // ✅ NEW — Other Amounts step
const OA = require("../../../../utils/licenseOtherAmounts");
const AS = require("../../../../utils/licenseApplicationStatus"); // ✅ NEW — Application Status

/** ✅ NEW — list-row summary of the face's newest Other Amount request (null: none); all = every request of the face */
const otherAmountSummary = (r, all = []) => {
  if (!r) return null;
  const main = r.parentRequestId ? all.find((x) => String(x._id) === String(r.parentRequestId)) : r;
  const extras = all.filter((a) => String(a.parentRequestId || "") === String(main?._id || r._id));
  const mainTotal = Number(main?.totalAmount) || 0;
  const approvedExtras = H.round2(extras.filter((a) => a.status === "Approved").reduce((s, a) => s + (Number(a.totalAmount) || 0), 0));
  const pendingExtras = H.round2(extras.filter((a) => a.status === "Pending").reduce((s, a) => s + (Number(a.totalAmount) || 0), 0));
  const cumulativeTotal = mainTotal + approvedExtras + (r.parentRequestId ? Number(r.totalAmount) || 0 : pendingExtras);
  return {
    otherAmountRequestId: r._id,
    status: r.status,
    totalAmount: cumulativeTotal,
    approvedTotalAmount: H.round2(mainTotal + approvedExtras),
    pendingAdditionalCount: extras.filter((a) => a.status === "Pending").length,
    workStatus: main?.workStatus || r.workStatus || "",
    workStatusAt: main?.workStatusAt || r.workStatusAt || null,
    cmdApprovedAt: r.cmdApprovedAt || main?.cmdApprovedAt || null,
    locked: OA.isOtherAmountLocked(main || r),
    amountRequestId: main?.amountRequestId || r.amountRequestId || null,
  };
};

const { badRequest, notFound, isId, isSent, escapeRegex } = H;
const fail = (res, error) => errorResponse(res, error.message, null, error.statusCode || 500);

// ✅ NEW — mediaType of the faces (the license records do not store it): mediaDetailId → mediaType.
// One query for the given faces; a failed lookup → "" (the list / detail still answer). Tests replace lookups.mediaFaces.
const lookups = {
  mediaFaces: (faceIds) =>
    MediaOnboarding.find({ "mediaDetails._id": { $in: faceIds } })
      .select("mediaDetails._id mediaDetails.mediaType mediaDetails.state mediaDetails.location")
      .lean(),
};
// ✅ CHANGED — mediaDetailId → { mediaType, state, location } of the face (one query; failed lookup → empty map)
const faceInfoOf = async (faceIds) => {
  const ids = [...new Set(faceIds.map((id) => String(id || "")).filter((id) => isId(id)))];
  const out = new Map();
  if (!ids.length) return out;
  try {
    const want = new Set(ids);
    (await lookups.mediaFaces(ids.map((id) => new mongoose.Types.ObjectId(id)))).forEach((m) =>
      (m.mediaDetails || []).forEach((d) => {
        if (want.has(String(d._id))) {
          out.set(String(d._id), {
            mediaType: String(d.mediaType || "").trim(),
            state: String(d.state || "").trim(),
            location: String(d.location || "").trim(),
          });
        }
      }),
    );
  } catch (_) {
    /* mediaType / state / location stay "" */
  }
  return out;
};
const mediaTypesOf = async (faceIds) => {
  const info = await faceInfoOf(faceIds);
  return new Map([...info].map(([k, v]) => [k, v.mediaType]));
};

// ✅ NEW — financial year ("2026-2027") of a date (April → March)
const fyOfDate = (d) => {
  const t = d ? new Date(d) : null;
  if (!t || Number.isNaN(t.getTime())) return "";
  const y = t.getMonth() >= 3 ? t.getFullYear() : t.getFullYear() - 1;
  return `${y}-${y + 1}`;
};
// ✅ NEW — every financial year a face touches: license / amount request FY amounts + application created year
const faceYears = ({ app, lic, reqs }) => {
  const ys = new Set();
  (lic?.financialYearAmounts || []).forEach((r) => r?.year && ys.add(String(r.year)));
  (reqs || []).forEach((q) => (q.financialYearAmounts || []).forEach((r) => r?.year && ys.add(String(r.year))));
  const created = fyOfDate(app?.createdAt);
  if (created) ys.add(created);
  return ys;
};
// ✅ NEW — CMD tab filter: application → application waiting for CMD; amount → amount request waiting for CMD
const PENDING_APPROVALS = ["application", "amount", "otheramount"]; // ✅ CHANGED — + otherAmount (CMD "Other amount approvals" tab)
const APPLICATION_TYPE_NAMES = { 1: "New", 2: "Renewal", 3: "Existing", 4: "Renewal Application" };
const lc = (v) => String(v ?? "").trim().toLowerCase();
const sortedUnique = (vals) => [...new Set(vals.map((v) => String(v || "").trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
const STAGES = ["application", "receipt", "amount", "issue", "licensed", "cancelled"]; // ✅ + cancelled
const STATUSES = ["Pending", "Approved", "Rejected", "Receipt Uploaded", "Saved", "Licensed", "Cancelled"];
// ✅ NEW — licenseStatusType (one number per step) for the list filter / tabs
const LICENSE_STATUS_TYPES = {
  1: "Application waiting for CMD approval", // application Pending (+ Rejected → edit & resubmit)
  2: "Application approved by CMD", // receipt to upload
  3: "Receipt uploaded", // amount request to send (+ type 2 Renewal Saved)
  4: "License amount waiting for CMD approval", // amount Pending (+ Rejected → edit & resubmit)
  5: "License amount approved by CMD", // license document to update
  6: "License document updated", // Licensed (type 1 / 2 / 3, renewals)
};
/** stage + status → licenseStatusType 1–6 (null: nothing started) */
function licenseStatusTypeOf({ stage, status }) {
  if (stage === "application") return status ? 1 : null;
  if (stage === "receipt") return 2;
  if (stage === "amount") return ["Receipt Uploaded", "Saved"].includes(status) ? 3 : 4;
  if (stage === "issue") return 5;
  if (stage === "licensed") return 6;
  return null;
}
const rupee = (n) => `₹${(Number(n) || 0).toLocaleString("en-IN")}`;

/**
 * stage / status / nextAction of a face.
 * app: application (or null), req: latest amount request (or null), lic: license (or null)
 * ✅ NEW — renewalOpen: app is a type 4 Renewal Application not licensed yet → its own stage, not "licensed"
 */
function faceStage(app, req, lic, renewalOpen = false) {
  if (req && req.status !== "Licensed") {
    if (req.status === "Approved") return { stage: "issue", status: "Approved", nextAction: "Issue license" };
    return {
      stage: "amount",
      status: req.status,
      // ✅ CHANGED — names the Rental Manager while their step is open
      nextAction: req.status === "Pending"
        ? (H.managerApprovalStatusOf(req) === "Pending" ? "Waiting for Rental Manager / CMD approval (amount)" : "Waiting for CMD approval (amount)")
        : "Edit & resubmit",
    };
  }
  if (lic && !renewalOpen) {
    const renew = [2, 3].includes(Number(lic.licenseStatus));
    return { stage: "licensed", status: "Licensed", nextAction: renew ? "Renew" : "Active" };
  }
  if (!app) return { stage: "application", status: "", nextAction: "Create application" };
  // ✅ NEW — newest application cancelled (no license): the site needs a new application
  if (AS.isCancelledApplication(app)) return { stage: "cancelled", status: "Cancelled", nextAction: "Create new application" };
  if (app.status === "Pending") {
    // ✅ CHANGED — Rental Manager step still open → says so (the CMD can still approve first)
    const mgrPending = H.managerApprovalStatusOf(app) === "Pending";
    return { stage: "application", status: "Pending", nextAction: mgrPending ? "Waiting for Rental Manager / CMD approval (application)" : "Waiting for CMD approval (application)" };
  }
  if (app.status === "Rejected") return { stage: "application", status: "Rejected", nextAction: "Edit & resubmit" };
  // ✅ NEW — other cities: no approval / receipt — a saved application goes to Other Amounts / amount request
  if (app.cityFlow === "Other" && ["Approved", "Saved"].includes(app.status)) {
    return { stage: "amount", status: "Saved", nextAction: "Send amount request" };
  }
  if (app.status === "Approved") return { stage: "receipt", status: "Approved", nextAction: "Upload receipt" };
  if (app.status === "Saved") return { stage: "amount", status: "Saved", nextAction: "Send amount request" }; // type 2 Renewal
  return { stage: "amount", status: "Receipt Uploaded", nextAction: "Send amount request" };
}

const latestDate = (...ds) => ds.filter(Boolean).map((d) => new Date(d)).sort((a, b) => b - a)[0] || null;

// ✅ NEW — a face can have several applications (type 4 renewals): the newest one is the face's application
const appTime = (a) => new Date(a.createdAt || 0).getTime();
const newerApp = (a, b) => (!a ? b : appTime(b) > appTime(a) || (appTime(b) === appTime(a) && String(b._id) > String(a._id)) ? b : a);
/**
 * ✅ NEW — "Pending With" flags of a face, over the application, the amount requests and the
 * Other Amount requests waiting for approval:
 *   pendingManager*  → the Rental Manager step is still Pending (Manager or CMD may act)
 *   pendingCmd*      → the Manager already approved (or no Manager step) — only the CMD left
 */
function pendingWithFlags(app, reqs, faceOas) {
  const mgrPending = (d) => d?.status === "Pending" && H.managerApprovalStatusOf(d) === "Pending";
  const cmdOnly = (d) => d?.status === "Pending" && H.managerApprovalStatusOf(d) !== "Pending";
  const amounts = (reqs || []).filter((r) => r.requestType !== "Existing");
  const oas = (faceOas || []).filter((o) => !o.amountRequestId);
  const managerApplication = mgrPending(app);
  const managerAmount = amounts.some(mgrPending);
  const managerOtherAmount = oas.some(mgrPending);
  return {
    pendingManagerApproval: managerApplication || managerAmount || managerOtherAmount,
    pendingManagerApplicationApproval: managerApplication,
    pendingManagerAmountApproval: managerAmount,
    pendingManagerOtherAmountApproval: managerOtherAmount,
    pendingCmdApplicationApproval: cmdOnly(app) || amounts.some(cmdOnly) || oas.some(cmdOnly),
  };
}

/** type 4 application with no Licensed amount request of its own */
const isRenewalOpen = (app, reqs) =>
  !!app && Number(app.applicationType) === 4 && !AS.isCancelledApplication(app) && // ✅ cancelled → closed
  !(reqs || []).some((r) => String(r.licenseApplicationId) === String(app._id) && r.status === "Licensed");

// ─────────────────────────────────────────────────────────────
// Step 7 — list
// body: pageNumber, count, search (mediaCode / mediaName / applicationNumber / licenseNumber),
//       stage (application / receipt / amount / issue / licensed), status
// ─────────────────────────────────────────────────────────────
const listLicenseApplications = async (req, res) => {
  try {
    const body = { ...(req.query || {}), ...(req.body || {}) };
    const pageIn = parseInt(body.pageNumber, 10);
    const countIn = parseInt(body.count, 10);
    const pageNumber = pageIn > 0 ? pageIn : 1;
    const count = countIn > 0 ? Math.min(countIn, 500) : 10;
    const stage = String(body.stage ?? "").trim().toLowerCase();
    if (stage && !STAGES.includes(stage)) throw badRequest(`stage must be one of ${STAGES.join(", ")}`);
    const status = String(body.status ?? "").trim();
    let statusType = null;
    if (isSent(body.licenseStatusType)) {
      statusType = Number(body.licenseStatusType);
      if (!LICENSE_STATUS_TYPES[statusType]) throw badRequest("licenseStatusType must be 1, 2, 3, 4, 5 or 6");
    }
    // ✅ NEW — licenseStatus: 1 Active / 2 Expiring Soon / 3 Expired (current license; faces without a license drop out)
    let licenseStatus = null;
    if (isSent(body.licenseStatus)) {
      licenseStatus = Number(body.licenseStatus);
      if (![1, 2, 3].includes(licenseStatus)) throw badRequest("licenseStatus must be 1 (Active), 2 (Expiring Soon) or 3 (Expired)");
    }
    if (status && !STATUSES.includes(status)) throw badRequest(`status must be one of ${STATUSES.join(", ")}`);
    const search = String(body.search ?? "").trim();
    // ✅ NEW — CMD tabs + attribute filters (all optional, AND-ed)
    const pendingApproval = lc(body.pendingApproval);
    // ✅ NEW — approvalLogin: whose approval the pending application waits for
    //   "" / all → every pending application; manager → Rental Manager step Pending;
    //   cmd → Rental Manager done (Approved / no Manager step) and waiting for the CMD
    const approvalLoginIn = lc(body.approvalLogin);
    const approvalLogin = approvalLoginIn === "all" ? "" : approvalLoginIn;
    if (approvalLogin && !["manager", "cmd"].includes(approvalLogin)) throw badRequest("approvalLogin must be all, manager or cmd");
    if (pendingApproval && !PENDING_APPROVALS.includes(pendingApproval)) throw badRequest("pendingApproval must be application, amount or otherAmount");
    // ✅ NEW — Other Amount status (person the file is with, e.g. AE) of the current cycle
    const otherAmountPersonIn = OA.keyOf(body.otherAmountPerson ?? body.otherAmountStatus);
    // ✅ NEW — Application Status filter (Not Uploaded / Zone / Police / Committee / Cancelled)
    const applicationStatusIn = isSent(body.applicationStatusName) ? AS.matchApplicationStatus(body.applicationStatusName) : null;
    if (isSent(body.applicationStatusName) && !applicationStatusIn) throw badRequest(`applicationStatusName must be one of: ${AS.APPLICATION_STATUSES.join(", ")}`);
    const cityIn = lc(body.city);
    const stateIn = lc(body.state);
    const mediaTypeIn = lc(body.mediaType ?? body.type);
    const fyIn = String(body.financialYear ?? "").trim();
    let applicationTypeIn = null;
    if (isSent(body.applicationType)) {
      applicationTypeIn = Number(body.applicationType);
      if (!APPLICATION_TYPE_NAMES[applicationTypeIn]) throw badRequest("applicationType must be 1, 2, 3 or 4");
    }
    // ✅ CHANGED — basic rows only (withDetails removed); full data → GET /admin/license-application-detail/:id
    const rx = search ? new RegExp(escapeRegex(search), "i") : null;
    // ✅ NEW — mediaDetailId → only that face (with the other filters: AND)
    const faceFilter = {};
    if (isSent(body.mediaDetailId)) {
      if (!isId(body.mediaDetailId)) throw badRequest("mediaDetailId is not valid");
      faceFilter.mediaDetailId = new mongoose.Types.ObjectId(String(body.mediaDetailId));
    }

    const [apps, licenses, requests, otherAmounts] = await Promise.all([
      LicenseApplication.find(faceFilter).lean(),
      LicenseMaster.find(faceFilter).lean(),
      LicenseAmountRequest.find(faceFilter).sort({ requestedAt: -1, _id: -1 }).lean(),
      OAC.store.allLive(faceFilter), // ✅ NEW
    ]);
    const otherAmountsByFace = new Map(); // ✅ NEW — mediaDetailId → [Other Amount requests]
    (otherAmounts || []).forEach((o) => {
      const k = String(o.mediaDetailId);
      if (!otherAmountsByFace.has(k)) otherAmountsByFace.set(k, []);
      otherAmountsByFace.get(k).push(o);
    });
    const faces = new Map(); // mediaDetailId → { app, lic, req }
    const at = (id) => {
      const k = String(id);
      if (!faces.has(k)) faces.set(k, { app: null, lic: null, req: null, reqs: [] });
      return faces.get(k);
    };
    apps.forEach((a) => {
      const f = at(a.mediaDetailId);
      f.app = newerApp(f.app, a); // ✅ CHANGED — newest application of the face
      if (AS.isCancelledApplication(a)) f.cancelledCount = (f.cancelledCount || 0) + 1; // ✅ NEW — every cancelled application
    });
    licenses.forEach((l) => (at(l.mediaDetailId).lic = l));
    // ✅ NEW — licensed face whose newest application was cancelled: the newest live application is current
    apps.forEach((a) => {
      const f = at(a.mediaDetailId);
      if (f.lic && f.app && AS.isCancelledApplication(f.app) && !AS.isCancelledApplication(a)) {
        f.live = newerApp(f.live || null, a);
      }
    });
    faces.forEach((f) => {
      if (f.lic && f.app && AS.isCancelledApplication(f.app) && f.live) f.app = f.live;
      delete f.live;
    });
    requests.forEach((r) => {
      const f = at(r.mediaDetailId);
      if (!f.req) f.req = r; // newest first
      f.reqs.push(r);
    });

    let rows = [...faces.values()].map(({ app, lic, req: latest, reqs, cancelledCount }) => {
      const src = app || lic || latest;
      const renewalOpen = isRenewalOpen(app, reqs); // ✅ NEW
      const st = faceStage(app, latest, lic, renewalOpen);
      const faceOas = otherAmountsByFace.get(String(src.mediaDetailId)) || []; // ✅ NEW
      const oa = OA.latestLiveOf(faceOas);
      return {
        licenseApplicationId: app?._id || lic?.licenseApplicationId || null,
        licenseId: lic?._id || null,
        applicationType: app ? Number(app.applicationType) || 1 : null, // ✅ NEW
        applicationTypeName: app ? APPLICATION_TYPE_NAMES[Number(app.applicationType) || 1] : lic ? "Existing" : "", // ✅ NEW
        applicationAmount: Number(app?.applicationAmount ?? lic?.applicationAmount ?? 0) || 0, // ✅ NEW
        pendingApplicationApproval: app?.status === "Pending", // ✅ NEW — CMD tab 1
        // ✅ NEW — Rental Manager step of the pending application
        managerApprovalStatus: H.managerApprovalStatusOf(app),
        ...pendingWithFlags(app, reqs, faceOas), // ✅ CHANGED — application + amount + other amount
        pendingAmountApproval: (reqs || []).some((x) => x.status === "Pending"), // ✅ NEW — CMD tab 2
        // ✅ NEW — CMD tab "Other amount approvals": the main request or an additional one waits for the CMD
        pendingOtherAmountApproval: faceOas.some((o) => o.status === "Pending" && !o.amountRequestId),
        otherAmountRequest: otherAmountSummary(oa, faceOas), // ✅ NEW
        otherAmountStatus: oa?.workStatus || "", // ✅ NEW — person the file is with (AE, AEE, …)
        renewalApplicationOpen: renewalOpen, // ✅ NEW
        mediaId: src.mediaId,
        mediaDetailId: src.mediaDetailId,
        mediaCode: src.mediaCode || "",
        mediaName: src.mediaName || "",
        mediaType: "", // ✅ NEW — filled from the face below
        state: "", // ✅ NEW — filled from the face below
        siteBasedState: "",
        location: "",
        city: src.city || "",
        applicationNumber: app?.applicationNumber || lic?.applicationNumber || "",
        applicationStatus: app?.status || "",
        // ✅ NEW — Application Status of the newest application ("" = not reached yet)
        // ✅ CHANGED — "Licensed" once its amount request is Licensed (also older licensed applications)
        applicationStatusName: AS.applicationStatusOf(app, {
          licensed: !!app && (reqs || []).some((x) => String(x.licenseApplicationId) === String(app._id) && x.status === "Licensed"),
        }),
        applicationStatusAt: app?.applicationStatusAt || null,
        applicationCancelled: AS.isCancelledApplication(app),
        cancelledApplicationCount: cancelledCount || 0, // ✅ NEW — cancelled applications of the face (incl. older ones)
        stage: st.stage,
        status: st.status,
        latestAmountRequest: latest
          ? {
              amountRequestId: latest._id,
              requestType: latest.requestType,
              licenseAmount: latest.licenseAmount ?? 0, // ✅ NEW
              otherAmount: latest.otherAmount ?? 0, // ✅ NEW
              flagAmount: Number(latest.flagAmountEnabled) === 1 ? latest.flagAmount ?? 0 : 0, // ✅ NEW
              totalAmount: latest.totalAmount,
              flagAmountEnabled: latest.flagAmountEnabled,
              status: latest.status,
              requestedAt: latest.requestedAt || null, // ✅ NEW
            }
          : null,
        currentLicense: lic
          ? {
              licenseId: lic._id,
              licenseNumber: lic.licenseNumber || "",
              validTill: lic.licenseValidTill || null,
              licenseStatus: lic.licenseStatus ?? null,
              licenseStatusName: lic.licenseStatus ? LICENSE_STATUS_NAMES[lic.licenseStatus] || "" : "",
              totalAmount: H.round2((Number(lic.licenseAmount) || 0) + (Number(lic.otherAmount) || 0) + (Number(lic.flagAmountEnabled) === 1 ? Number(lic.flagAmount) || 0 : 0)), // ✅ NEW
              licensePDF: H.plainFile(lic.licensePDF),
              renewalCount: lic.renewalCount || 0,
            }
          : null,
        nextAction: st.nextAction,
        licenseStatusType: licenseStatusTypeOf(st),
        licenseStatusTypeName: LICENSE_STATUS_TYPES[licenseStatusTypeOf(st)] || "",
        updatedAt: latestDate(app?.updatedAt, lic?.updatedAt, latest?.updatedAt),
        _src: { app, lic, reqs }, // internal — removed before the response
      };
    });
    // ✅ NEW — mediaType / state of every face (one query) → filters + dynamic filter options
    const info = await faceInfoOf(rows.map((r) => r.mediaDetailId));
    rows.forEach((r) => {
      const fi = info.get(String(r.mediaDetailId));
      r.mediaType = fi?.mediaType || "";
      r.state = fi?.state || "";
      r.siteBasedState = fi?.state || "";
      r.location = fi?.location || "";
      r._years = faceYears(r._src);
    });
    // options from every row (before any filter) so the dropdowns never lose the selected value
    const filterOptions = {
      cities: sortedUnique(rows.map((r) => r.city)),
      states: sortedUnique(rows.map((r) => r.state)),
      mediaTypes: sortedUnique(rows.map((r) => r.mediaType)),
      financialYears: sortedUnique(rows.flatMap((r) => [...r._years])),
      applicationTypes: Object.entries(APPLICATION_TYPE_NAMES).map(([value, label]) => ({ value: Number(value), label })),
      pendingApprovals: PENDING_APPROVALS,
      // ✅ NEW — Other Amount status filter: default persons + every person used as a status
      otherAmountPersons: [...new Set([...OA.DEFAULT_OTHER_AMOUNT_PERSONS, ...sortedUnique(rows.map((r) => r.otherAmountStatus))])],
      applicationStatuses: AS.APPLICATION_STATUSES, // ✅ NEW
    };
    if (rx) {
      rows = rows.filter((r) => [r.mediaCode, r.mediaName, r.applicationNumber, r.currentLicense?.licenseNumber, r.city].some((v) => v && rx.test(v)));
    }
    if (cityIn) rows = rows.filter((r) => lc(r.city) === cityIn);
    if (stateIn) rows = rows.filter((r) => lc(r.state) === stateIn);
    if (mediaTypeIn) rows = rows.filter((r) => lc(r.mediaType) === mediaTypeIn);
    if (fyIn) rows = rows.filter((r) => r._years.has(fyIn));
    if (applicationTypeIn) rows = rows.filter((r) => r.applicationType === applicationTypeIn);
    if (otherAmountPersonIn) rows = rows.filter((r) => OA.keyOf(r.otherAmountStatus) === otherAmountPersonIn); // ✅ NEW
    // ✅ CHANGED — "Cancelled" = every face with a cancelled application, also when a newer
    // application replaced it on the same site (same rule as the Cancelled Applications card)
    const hasCancelledApplication = (r) => (r.cancelledApplicationCount || 0) > 0 || r.applicationCancelled || r.stage === "cancelled" || r.applicationStatusName === "Cancelled";
    if (applicationStatusIn === "Cancelled") rows = rows.filter(hasCancelledApplication);
    else if (applicationStatusIn) rows = rows.filter((r) => r.applicationStatusName === applicationStatusIn);

    // ✅ NEW — count per licenseStatusType (after search / mediaDetailId, before the stage / status / type filters)
    const licenseStatusTypeCounts = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 };
    rows.forEach((r) => {
      if (r.licenseStatusType) licenseStatusTypeCounts[r.licenseStatusType] += 1;
    });
    // ✅ NEW — dashboard cards (same scope as licenseStatusTypeCounts: after search / mediaDetailId,
    // not narrowed by licenseStatusType / stage / status / paging). Amounts: current licenses only.
    const dashboard = {
      totalLicenses: 0,
      activeLicenses: 0,
      expiringSoon: 0,
      expiredLicenses: 0,
      pendingAppApprovals: 0,
      pendingLicenseApprovals: 0,
      totalLicenseAmount: 0,
      totalLicenseAmountSplit: { applicationAmount: 0, licenseAmount: 0, otherAmount: 0, flagAmount: 0 },
      // ✅ NEW — CMD console cards
      totalRecords: rows.length,
      approvedApplications: 0, // faces whose application was approved by CMD
      rejectedApplications: 0, // application rejected (waiting for edit & resubmit)
      approvedLicenseRequests: 0, // faces with an amount request approved by CMD (Approved / Licensed, not Existing)
      rejectedLicenseRequests: 0, // latest amount request rejected
      readyToIssue: 0, // amount approved, license not issued yet
      pendingLicenseAmount: 0, // total of the amount requests waiting for CMD
      pendingApplicationAmount: 0, // application amount of the applications waiting for CMD
      pendingOtherAmountApprovals: rows.filter((r) => r.pendingOtherAmountApproval).length, // ✅ NEW
      // ✅ CHANGED — every cancelled application, also when a newer application replaced it on the face
      cancelledApplications: rows.reduce((n, r) => n + Math.max(r.cancelledApplicationCount || 0, r.applicationCancelled || r.stage === 'cancelled' || r.applicationStatusName === 'Cancelled' ? 1 : 0), 0),
    };
    rows.forEach(({ stage, _src: { app, lic, reqs } }) => {
      if (app?.status === "Pending") {
        dashboard.pendingAppApprovals += 1;
        dashboard.pendingApplicationAmount += Number(app.applicationAmount) || 0;
      }
      if (app?.status === "Rejected") dashboard.rejectedApplications += 1;
      if (app && ((app.approvalHistory || []).some((h) => Number(h.action) === 1) || ["Approved", "Receipt Uploaded"].includes(app.status))) {
        dashboard.approvedApplications += 1;
      }
      const pendingReqs = (reqs || []).filter((x) => x.status === "Pending");
      if (pendingReqs.length) dashboard.pendingLicenseApprovals += 1;
      pendingReqs.forEach((x) => (dashboard.pendingLicenseAmount += Number(x.totalAmount) || 0));
      if ((reqs || []).some((x) => x.requestType !== "Existing" && ["Approved", "Licensed"].includes(x.status))) dashboard.approvedLicenseRequests += 1;
      if (reqs?.[0]?.status === "Rejected") dashboard.rejectedLicenseRequests += 1;
      if (stage === "issue") dashboard.readyToIssue += 1;
      if (!lic) return;
      dashboard.totalLicenses += 1;
      const ls = Number(lic.licenseStatus);
      if (ls === 1) dashboard.activeLicenses += 1;
      if (ls === 2) dashboard.expiringSoon += 1;
      if (ls === 3) dashboard.expiredLicenses += 1;
      const split = dashboard.totalLicenseAmountSplit;
      split.applicationAmount += Number(app?.applicationAmount ?? lic.applicationAmount ?? 0) || 0;
      split.licenseAmount += Number(lic.licenseAmount) || 0;
      split.otherAmount += Number(lic.otherAmount) || 0;
      split.flagAmount += Number(lic.flagAmountEnabled) === 1 ? Number(lic.flagAmount) || 0 : 0;
    });
    Object.keys(dashboard.totalLicenseAmountSplit).forEach((k) => (dashboard.totalLicenseAmountSplit[k] = H.round2(dashboard.totalLicenseAmountSplit[k])));
    dashboard.totalLicenseAmount = H.round2(Object.values(dashboard.totalLicenseAmountSplit).reduce((a, b) => a + b, 0));
    dashboard.pendingLicenseAmount = H.round2(dashboard.pendingLicenseAmount);
    dashboard.pendingApplicationAmount = H.round2(dashboard.pendingApplicationAmount);
    // ✅ NEW — CMD tab badges (same scope as the cards)
    const tabCounts = {
      all: rows.length,
      pendingApplication: rows.filter((r) => r.pendingApplicationApproval).length,
      pendingApplicationManager: rows.filter((r) => r.pendingManagerApproval).length, // ✅ NEW — waiting for the Rental Manager
      pendingApplicationCmd: rows.filter((r) => r.pendingCmdApplicationApproval).length, // ✅ NEW — Manager done, waiting for the CMD
      pendingAmount: rows.filter((r) => r.pendingAmountApproval).length,
      pendingOtherAmount: rows.filter((r) => r.pendingOtherAmountApproval).length, // ✅ NEW
    };

    const summary = {
      applicationPending: 0,
      applicationRejected: 0,
      receiptPending: 0,
      amountToRequest: 0,
      amountPending: 0,
      amountRejected: 0,
      readyToIssue: 0,
      licensed: 0,
      expiringSoon: 0,
      expired: 0,
    };
    rows.forEach((r) => {
      if (r.stage === "application" && r.status === "Pending") summary.applicationPending += 1;
      if (r.stage === "application" && r.status === "Rejected") summary.applicationRejected += 1;
      if (r.stage === "receipt") summary.receiptPending += 1;
      if (r.stage === "amount" && ["Receipt Uploaded", "Saved"].includes(r.status)) summary.amountToRequest += 1;
      if (r.stage === "amount" && r.status === "Pending") summary.amountPending += 1;
      if (r.stage === "amount" && r.status === "Rejected") summary.amountRejected += 1;
      if (r.stage === "issue") summary.readyToIssue += 1;
      if (r.currentLicense) summary.licensed += 1;
      if (r.currentLicense?.licenseStatus === 2) summary.expiringSoon += 1;
      if (r.currentLicense?.licenseStatus === 3) summary.expired += 1;
    });

    if (pendingApproval === "application") rows = rows.filter((r) => r.pendingApplicationApproval);
    if (approvalLogin === "manager") rows = rows.filter((r) => r.pendingManagerApproval); // ✅ NEW
    if (approvalLogin === "cmd") rows = rows.filter((r) => r.pendingCmdApplicationApproval); // ✅ NEW
    if (pendingApproval === "amount") rows = rows.filter((r) => r.pendingAmountApproval);
    if (pendingApproval === "otheramount") rows = rows.filter((r) => r.pendingOtherAmountApproval); // ✅ NEW
    if (statusType) rows = rows.filter((r) => r.licenseStatusType === statusType);
    if (licenseStatus) rows = rows.filter((r) => Number(r.currentLicense?.licenseStatus) === licenseStatus);
    if (stage) rows = rows.filter((r) => r.stage === stage);
    if (status) rows = rows.filter((r) => r.status === status);
    rows.sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
    const totalCount = rows.length;
    const pageRows = rows.slice((pageNumber - 1) * count, pageNumber * count);
    return successResponse(res, "License applications fetched successfully", {
      pagination: { pageNumber, count, totalCount, totalPages: Math.ceil(totalCount / count) },
      dashboard,
      summary,
      licenseStatusTypeCounts,
      tabCounts, // ✅ NEW
      filterOptions, // ✅ NEW
      otherAmountMode: H.otherAmountMode(), // ✅ NEW — env LICENSE_OTHER_AMOUNT_MODE (1 / 2 / 3): Other Amount fields
      list: pageRows.map(({ _src, _years, ...row }) => row), // ✅ CHANGED — basic row only (+ mediaType / state)
    }, 200);
  } catch (error) {
    return fail(res, error);
  }
};

// ─────────────────────────────────────────────────────────────
// Step 8 — detail   body: licenseApplicationId | mediaDetailId | licenseId
// ─────────────────────────────────────────────────────────────
const APP_HISTORY_TEXT = { 1: "Application approved by CMD", 2: "Application rejected by CMD", 3: "Application resubmitted", 4: "Application edited" };
const REQ_HISTORY_TEXT = { 1: "Amount approved by CMD", 2: "Amount rejected by CMD", 3: "Amount request resubmitted", 4: "Amount request edited" };

function buildTimeline(appOrApps, requests) {
  const t = [];
  // ✅ CHANGED — one application or every application of the face (type 4 renewals)
  const apps = (Array.isArray(appOrApps) ? appOrApps : [appOrApps]).filter(Boolean);
  for (const app of apps) {
    const renewal = Number(app.applicationType) === 4;
    t.push({ action: renewal ? "Renewal application created" : "Application created", by: app.createdBy || "", at: app.createdAt || null, remark: "" });
    // ✅ CHANGED — decisions by the Rental Manager read "… by Rental Manager"
    (app.approvalHistory || []).forEach((h) => {
      const byManager = Number(h.role) === H.RENTAL_MANAGER_ROLE && [1, 2].includes(Number(h.action));
      const text = byManager ? `Application ${Number(h.action) === 1 ? "approved" : "rejected"} by Rental Manager` : APP_HISTORY_TEXT[h.action] || h.actionLabel;
      t.push({ action: text, by: h.by || "", at: h.at || null, remark: h.remark || "" });
    });
    // ✅ NEW — Rental Manager step skipped because the CMD decided first
    const skipped = (app.approvalSteps || []).find((s) => Number(s.role) === H.RENTAL_MANAGER_ROLE && s.status === "Skipped");
    if (skipped) t.push({ action: "Rental Manager approval skipped (CMD decided first)", by: "", at: skipped.at || null, remark: "" });
    if (app.receipt?.uploadedAt) t.push({ action: "Receipt uploaded", by: app.receipt.uploadedBy || "", at: app.receipt.uploadedAt, remark: app.receipt.remark || "" });
    // ✅ NEW — Application Status changes (date & time entered by the user)
    (app.applicationStatusHistory || []).forEach((h) =>
      t.push({
        action: h.status === AS.CANCELLED_STATUS ? "Application cancelled" : `Application status: ${h.status}`,
        by: h.by || "",
        at: h.statusAt || h.at || null,
        remark: h.remark || "",
      }),
    );
  }
  (requests || []).forEach((r) => {
    if (r.requestType === "Existing") {
      // ✅ NEW — applicationType 3: entered as an existing license (no request / approval)
      t.push({ action: `Existing license entered (${r.issuedLicenseNumber || "-"}, ${rupee(r.totalAmount)})`, by: r.requestedBy || "", at: r.requestedAt || null, remark: "" });
      return;
    }
    const kind = r.requestType === "Renewal" ? "Renewal amount request" : "Amount request";
    t.push({ action: `${kind} sent (${rupee(r.totalAmount)})`, by: r.requestedBy || "", at: r.requestedAt || null, remark: "" });
    // ✅ FIX — decisions by the Rental Manager read "… by Rental Manager" (not "by CMD")
    (r.approvalHistory || []).forEach((h) => {
      const byManager = Number(h.role) === H.RENTAL_MANAGER_ROLE && [1, 2].includes(Number(h.action));
      const text = byManager ? `Amount ${Number(h.action) === 1 ? "approved" : "rejected"} by Rental Manager` : REQ_HISTORY_TEXT[h.action] || h.actionLabel;
      t.push({ action: text, by: h.by || "", at: h.at || null, remark: h.remark || "" });
    });
    if (r.licensedAt) t.push({ action: `License issued (${r.issuedLicenseNumber || "-"})`, by: r.issuedBy || "", at: r.licensedAt, remark: "" });
  });
  return t.sort((a, b) => new Date(a.at || 0) - new Date(b.at || 0));
}

const getLicenseApplicationDetail = async (req, res) => {
  try {
    const body = { ...(req.query || {}), ...(req.body || {}) };
    let mediaDetailId = null;
    let app = null;
    if (isSent(body.licenseApplicationId)) {
      if (!isId(body.licenseApplicationId)) throw badRequest("licenseApplicationId is not valid");
      app = await LicenseApplication.findById(body.licenseApplicationId).lean();
      if (!app) throw notFound("License application not found");
      mediaDetailId = app.mediaDetailId;
    } else if (isSent(body.licenseId)) {
      if (!isId(body.licenseId)) throw badRequest("licenseId is not valid");
      const lic = await LicenseMaster.findById(body.licenseId, "mediaDetailId").lean();
      if (!lic) throw notFound("License not found");
      mediaDetailId = lic.mediaDetailId;
    } else if (isSent(body.mediaDetailId)) {
      if (!isId(body.mediaDetailId)) throw badRequest("mediaDetailId is not valid");
      mediaDetailId = body.mediaDetailId;
    } else {
      throw badRequest("licenseApplicationId, licenseId or mediaDetailId is required");
    }
    const data = await buildFaceDetail(mediaDetailId, app, "No license application found for this face");
    return successResponse(res, "License application detail fetched successfully", { ...data, otherAmountMode: H.otherAmountMode() }, 200);
  } catch (error) {
    return fail(res, error);
  }
};

/**
 * ✅ CHANGED — full data of one face (shared by POST detail and GET detail/:id).
 * Every application of the face (oldest first); the newest one unless one was asked for.
 */
async function buildFaceDetail(mediaDetailId, app, notFoundMessage) {
  const [apps, license, requests, otherAmounts, info] = await Promise.all([
    LicenseApplication.find({ mediaDetailId }).sort({ createdAt: 1, _id: 1 }).lean(),
    LicenseMaster.findOne({ mediaDetailId }).lean(),
    LicenseAmountRequest.find({ mediaDetailId }).sort({ requestedAt: -1, _id: -1 }).lean(),
    OAC.store.liveOfFace(mediaDetailId), // ✅ NEW — Other Amount requests (newest first)
    faceInfoOf([mediaDetailId]),
  ]);
  // ✅ NEW — main requests (newest first) with their additional (extra) requests; the open one = current cycle
  const mains = (otherAmounts || []).filter((o) => !o.parentRequestId);
  const extrasOf = (m) => (otherAmounts || []).filter((o) => String(o.parentRequestId || "") === String(m._id));
  // ✅ CHANGED — a request linked to an amount request that is already Licensed belongs to a finished
  // cycle: it is not the current one any more, so a renewal starts with a fresh Other Amounts form
  // (the old request stays in otherAmountRequests for the previous-cycle view).
  const amountStatus = new Map(requests.map((r) => [String(r._id), r.status]));
  const inCurrentCycle = (o) => !o.amountRequestId || amountStatus.get(String(o.amountRequestId)) !== "Licensed";
  const openOtherAmount = mains.find((o) =>
    o.status === "Pending" ||
    o.status === "Rejected" ||
    extrasOf(o).some((a) => a.status === "Pending" || a.status === "Rejected")
  ) || mains.find((o) => !o.amountRequestId) || mains.find(inCurrentCycle) || null;
  let appDoc = app || apps[apps.length - 1] || null;
  // ✅ NEW — a cancelled application of a licensed face is not the current one (the license's
  // application stays current; the cancelled one is listed in cancelledApplications)
  if (appDoc && license && AS.isCancelledApplication(appDoc)) {
    appDoc = [...apps].reverse().find((a) => !AS.isCancelledApplication(a)) || appDoc;
  }
  if (!appDoc && !license && !requests.length) throw notFound(notFoundMessage);
  // ✅ NEW — Application Status is locked once the application's amount request is sent
  const sentFor = (a) => requests.some((r) => String(r.licenseApplicationId || "") === String(a?._id || "-") && r.requestType !== "Existing");
  // ✅ NEW — its amount request is Licensed → Application Status "Licensed" (older applications too)
  const licensedFor = (a) => requests.some((r) => String(r.licenseApplicationId || "") === String(a?._id || "-") && r.status === "Licensed");
  const appResponse = (a) => toApplicationResponse(a, { amountRequestSent: sentFor(a), amountRequestLicensed: licensedFor(a) });
  // ✅ NEW — cancelled applications (details + PDFs + their withdrawn other amounts), newest first;
  // they are not part of the license cycles / past values
  const cancelled = apps.filter(AS.isCancelledApplication);
  const cancelledOas = cancelled.length ? await OAC.store.ofApplications(cancelled.map((a) => a._id)) : [];
  const cancelledApplications = [...cancelled].reverse().map((a) => {
    const oas = cancelledOas.filter((o) => String(o.licenseApplicationId) === String(a._id));
    const mainsOf = oas.filter((o) => !o.parentRequestId);
    return {
      ...appResponse(a),
      otherAmountRequests: mainsOf.map((m) => OA.toOtherAmountResponse(m, oas.filter((o) => String(o.parentRequestId || "") === String(m._id)))),
    };
  });
  const lic = toLicenseResponse(license);
  const renewalOpen = isRenewalOpen(appDoc, requests);
  const st = faceStage(appDoc, requests[0] || null, license, renewalOpen);
  const src = appDoc || license || requests[0];
  const fi = info.get(String(src.mediaDetailId)) || {};
  return {
    // ✅ NEW — face header (same keys as the list row)
    licenseApplicationId: appDoc?._id || license?.licenseApplicationId || null,
    licenseId: license?._id || null,
    applicationType: appDoc ? Number(appDoc.applicationType) || 1 : null,
    renewalApplicationOpen: renewalOpen,
    mediaId: src.mediaId,
    mediaDetailId: src.mediaDetailId,
    mediaCode: src.mediaCode || "",
    mediaName: src.mediaName || "",
    mediaType: fi.mediaType || "",
    state: fi.state || "",
    siteBasedState: fi.state || "",
    location: fi.location || "",
    city: src.city || "",
    stage: st.stage,
    status: st.status,
    nextAction: st.nextAction,
    licenseStatusType: licenseStatusTypeOf(st),
    licenseStatusTypeName: LICENSE_STATUS_TYPES[licenseStatusTypeOf(st)] || "",
    application: appResponse(appDoc),
    // ✅ CHANGED — cancelled applications are left out (past values / cycles); see cancelledApplications
    applications: apps.filter((a) => !AS.isCancelledApplication(a)).map(appResponse), // every application of the face (first + renewals)
    cancelledApplications, // ✅ NEW
    applicationStatusInfo: appDoc ? AS.toApplicationStatusResponse(appDoc, { amountRequestSent: sentFor(appDoc), amountRequestLicensed: licensedFor(appDoc) }) : null, // ✅ NEW
    applicationStatusOptions: AS.APPLICATION_STATUSES, // ✅ NEW
    amountRequests: requests.map(toAmountResponse),
    currentLicense: lic ? { ...lic, licenseHistory: undefined } : null,
    licenseHistory: lic ? lic.licenseHistory : [],
    // ✅ NEW — Other Amounts: every request (each linked to its amount request once that is sent) + the open one
    otherAmountRequests: mains.map((m) => OA.toOtherAmountResponse(m, extrasOf(m))),
    currentOtherAmountRequest: openOtherAmount ? OA.toOtherAmountResponse(openOtherAmount, extrasOf(openOtherAmount)) : null,
    defaultOtherAmountPersons: OA.DEFAULT_OTHER_AMOUNT_PERSONS,
    timeline: [...buildTimeline(apps.length ? apps : appDoc, requests), ...OA.otherAmountTimeline(otherAmounts)].sort(
      (a, b) => new Date(a.at || 0) - new Date(b.at || 0),
    ),
  };
}

// ─────────────────────────────────────────────────────────────
// ✅ NEW — GET /admin/license-application-detail/:id
// id = licenseApplicationId (list row) | licenseId | mediaDetailId — checked in that order
// ─────────────────────────────────────────────────────────────
const getLicenseApplicationDetailById = async (req, res) => {
  try {
    const id = String(req.params?.id ?? "").trim();
    if (!isId(id)) throw badRequest("id is not valid");
    const app = await LicenseApplication.findById(id).lean();
    let mediaDetailId = app?.mediaDetailId || null;
    if (!app) {
      const lic = await LicenseMaster.findById(id, "mediaDetailId").lean();
      mediaDetailId = lic ? lic.mediaDetailId : id;
    }
    const data = await buildFaceDetail(mediaDetailId, app, "No license application found for this id");
    return successResponse(res, "License application detail fetched successfully", { ...data, otherAmountMode: H.otherAmountMode() }, 200);
  } catch (error) {
    return fail(res, error);
  }
};

module.exports = {
  lookups,
  listLicenseApplications,
  getLicenseApplicationDetail,
  getLicenseApplicationDetailById,
  faceStage,
  buildTimeline,
  licenseStatusTypeOf,
  LICENSE_STATUS_TYPES,
  // ✅ NEW — shared with the License Excel (same face grouping as the list)
  faceInfoOf,
  newerApp,
  isRenewalOpen,
  APPLICATION_TYPE_NAMES,
};
