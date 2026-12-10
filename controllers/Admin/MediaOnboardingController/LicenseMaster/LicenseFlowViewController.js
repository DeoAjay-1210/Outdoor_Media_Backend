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

const { badRequest, notFound, isId, isSent, escapeRegex } = H;
const fail = (res, error) => errorResponse(res, error.message, null, error.statusCode || 500);

// ✅ NEW — mediaType of the faces (the license records do not store it): mediaDetailId → mediaType.
// One query for the given faces; a failed lookup → "" (the list / detail still answer). Tests replace lookups.mediaFaces.
const lookups = {
  mediaFaces: (faceIds) =>
    MediaOnboarding.find({ "mediaDetails._id": { $in: faceIds } })
      .select("mediaDetails._id mediaDetails.mediaType")
      .lean(),
};
const mediaTypesOf = async (faceIds) => {
  const ids = [...new Set(faceIds.map((id) => String(id || "")).filter((id) => isId(id)))];
  const out = new Map();
  if (!ids.length) return out;
  try {
    const want = new Set(ids);
    (await lookups.mediaFaces(ids.map((id) => new mongoose.Types.ObjectId(id)))).forEach((m) =>
      (m.mediaDetails || []).forEach((d) => {
        if (want.has(String(d._id))) out.set(String(d._id), String(d.mediaType || "").trim());
      }),
    );
  } catch (_) {
    /* mediaType stays "" */
  }
  return out;
};
const STAGES = ["application", "receipt", "amount", "issue", "licensed"];
const STATUSES = ["Pending", "Approved", "Rejected", "Receipt Uploaded", "Saved", "Licensed"];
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
      nextAction: req.status === "Pending" ? "Waiting for CMD approval (amount)" : "Edit & resubmit",
    };
  }
  if (lic && !renewalOpen) {
    const renew = [2, 3].includes(Number(lic.licenseStatus));
    return { stage: "licensed", status: "Licensed", nextAction: renew ? "Renew" : "Active" };
  }
  if (!app) return { stage: "application", status: "", nextAction: "Create application" };
  if (app.status === "Pending") return { stage: "application", status: "Pending", nextAction: "Waiting for CMD approval (application)" };
  if (app.status === "Rejected") return { stage: "application", status: "Rejected", nextAction: "Edit & resubmit" };
  if (app.status === "Approved") return { stage: "receipt", status: "Approved", nextAction: "Upload receipt" };
  if (app.status === "Saved") return { stage: "amount", status: "Saved", nextAction: "Send amount request" }; // type 2 Renewal
  return { stage: "amount", status: "Receipt Uploaded", nextAction: "Send amount request" };
}

const latestDate = (...ds) => ds.filter(Boolean).map((d) => new Date(d)).sort((a, b) => b - a)[0] || null;

// ✅ NEW — a face can have several applications (type 4 renewals): the newest one is the face's application
const appTime = (a) => new Date(a.createdAt || 0).getTime();
const newerApp = (a, b) => (!a ? b : appTime(b) > appTime(a) || (appTime(b) === appTime(a) && String(b._id) > String(a._id)) ? b : a);
/** type 4 application with no Licensed amount request of its own */
const isRenewalOpen = (app, reqs) =>
  !!app && Number(app.applicationType) === 4 &&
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
    // ✅ CHANGED — basic rows only (withDetails removed); full data → GET /admin/license-application-detail/:id
    const rx = search ? new RegExp(escapeRegex(search), "i") : null;
    // ✅ NEW — mediaDetailId → only that face (with the other filters: AND)
    const faceFilter = {};
    if (isSent(body.mediaDetailId)) {
      if (!isId(body.mediaDetailId)) throw badRequest("mediaDetailId is not valid");
      faceFilter.mediaDetailId = new mongoose.Types.ObjectId(String(body.mediaDetailId));
    }

    const [apps, licenses, requests] = await Promise.all([
      LicenseApplication.find(faceFilter).lean(),
      LicenseMaster.find(faceFilter).lean(),
      LicenseAmountRequest.find(faceFilter).sort({ requestedAt: -1, _id: -1 }).lean(),
    ]);
    const faces = new Map(); // mediaDetailId → { app, lic, req }
    const at = (id) => {
      const k = String(id);
      if (!faces.has(k)) faces.set(k, { app: null, lic: null, req: null, reqs: [] });
      return faces.get(k);
    };
    apps.forEach((a) => {
      const f = at(a.mediaDetailId);
      f.app = newerApp(f.app, a); // ✅ CHANGED — newest application of the face
    });
    licenses.forEach((l) => (at(l.mediaDetailId).lic = l));
    requests.forEach((r) => {
      const f = at(r.mediaDetailId);
      if (!f.req) f.req = r; // newest first
      f.reqs.push(r);
    });

    let rows = [...faces.values()].map(({ app, lic, req: latest, reqs }) => {
      const src = app || lic || latest;
      const renewalOpen = isRenewalOpen(app, reqs); // ✅ NEW
      const st = faceStage(app, latest, lic, renewalOpen);
      return {
        licenseApplicationId: app?._id || lic?.licenseApplicationId || null,
        licenseId: lic?._id || null,
        applicationType: app ? Number(app.applicationType) || 1 : null, // ✅ NEW
        renewalApplicationOpen: renewalOpen, // ✅ NEW
        mediaId: src.mediaId,
        mediaDetailId: src.mediaDetailId,
        mediaCode: src.mediaCode || "",
        mediaName: src.mediaName || "",
        mediaType: "", // ✅ NEW — filled for the page rows below
        city: src.city || "",
        applicationNumber: app?.applicationNumber || lic?.applicationNumber || "",
        applicationStatus: app?.status || "",
        stage: st.stage,
        status: st.status,
        latestAmountRequest: latest
          ? { amountRequestId: latest._id, requestType: latest.requestType, totalAmount: latest.totalAmount, flagAmountEnabled: latest.flagAmountEnabled, status: latest.status }
          : null,
        currentLicense: lic
          ? {
              licenseId: lic._id,
              licenseNumber: lic.licenseNumber || "",
              validTill: lic.licenseValidTill || null,
              licenseStatus: lic.licenseStatus ?? null,
              licenseStatusName: lic.licenseStatus ? LICENSE_STATUS_NAMES[lic.licenseStatus] || "" : "",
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
    if (rx) {
      rows = rows.filter((r) => [r.mediaCode, r.mediaName, r.applicationNumber, r.currentLicense?.licenseNumber].some((v) => v && rx.test(v)));
    }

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
    };
    rows.forEach(({ _src: { app, lic, reqs } }) => {
      if (app?.status === "Pending") dashboard.pendingAppApprovals += 1;
      if ((reqs || []).some((x) => x.status === "Pending")) dashboard.pendingLicenseApprovals += 1;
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

    if (statusType) rows = rows.filter((r) => r.licenseStatusType === statusType);
    if (licenseStatus) rows = rows.filter((r) => Number(r.currentLicense?.licenseStatus) === licenseStatus);
    if (stage) rows = rows.filter((r) => r.stage === stage);
    if (status) rows = rows.filter((r) => r.status === status);
    rows.sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
    const totalCount = rows.length;
    const pageRows = rows.slice((pageNumber - 1) * count, pageNumber * count);
    const types = await mediaTypesOf(pageRows.map((r) => r.mediaDetailId)); // ✅ NEW
    pageRows.forEach((r) => (r.mediaType = types.get(String(r.mediaDetailId)) || ""));
    return successResponse(res, "License applications fetched successfully", {
      pagination: { pageNumber, count, totalCount, totalPages: Math.ceil(totalCount / count) },
      dashboard,
      summary,
      licenseStatusTypeCounts,
      list: pageRows.map(({ _src, ...row }) => row), // ✅ CHANGED — basic row only (+ mediaType)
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
    (app.approvalHistory || []).forEach((h) => t.push({ action: APP_HISTORY_TEXT[h.action] || h.actionLabel, by: h.by || "", at: h.at || null, remark: h.remark || "" }));
    if (app.receipt?.uploadedAt) t.push({ action: "Receipt uploaded", by: app.receipt.uploadedBy || "", at: app.receipt.uploadedAt, remark: app.receipt.remark || "" });
  }
  (requests || []).forEach((r) => {
    if (r.requestType === "Existing") {
      // ✅ NEW — applicationType 3: entered as an existing license (no request / approval)
      t.push({ action: `Existing license entered (${r.issuedLicenseNumber || "-"}, ${rupee(r.totalAmount)})`, by: r.requestedBy || "", at: r.requestedAt || null, remark: "" });
      return;
    }
    const kind = r.requestType === "Renewal" ? "Renewal amount request" : "Amount request";
    t.push({ action: `${kind} sent (${rupee(r.totalAmount)})`, by: r.requestedBy || "", at: r.requestedAt || null, remark: "" });
    (r.approvalHistory || []).forEach((h) => t.push({ action: REQ_HISTORY_TEXT[h.action] || h.actionLabel, by: h.by || "", at: h.at || null, remark: h.remark || "" }));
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
    return successResponse(res, "License application detail fetched successfully", data, 200);
  } catch (error) {
    return fail(res, error);
  }
};

/**
 * ✅ CHANGED — full data of one face (shared by POST detail and GET detail/:id).
 * Every application of the face (oldest first); the newest one unless one was asked for.
 */
async function buildFaceDetail(mediaDetailId, app, notFoundMessage) {
  const [apps, license, requests] = await Promise.all([
    LicenseApplication.find({ mediaDetailId }).sort({ createdAt: 1, _id: 1 }).lean(),
    LicenseMaster.findOne({ mediaDetailId }).lean(),
    LicenseAmountRequest.find({ mediaDetailId }).sort({ requestedAt: -1, _id: -1 }).lean(),
  ]);
  const appDoc = app || apps[apps.length - 1] || null;
  if (!appDoc && !license && !requests.length) throw notFound(notFoundMessage);
  const lic = toLicenseResponse(license);
  const renewalOpen = isRenewalOpen(appDoc, requests);
  const st = faceStage(appDoc, requests[0] || null, license, renewalOpen);
  const src = appDoc || license || requests[0];
  const types = await mediaTypesOf([src.mediaDetailId]); // ✅ NEW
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
    mediaType: types.get(String(src.mediaDetailId)) || "", // ✅ NEW
    city: src.city || "",
    stage: st.stage,
    status: st.status,
    nextAction: st.nextAction,
    licenseStatusType: licenseStatusTypeOf(st),
    licenseStatusTypeName: LICENSE_STATUS_TYPES[licenseStatusTypeOf(st)] || "",
    application: toApplicationResponse(appDoc),
    applications: apps.map(toApplicationResponse), // every application of the face (first + renewals)
    amountRequests: requests.map(toAmountResponse),
    currentLicense: lic ? { ...lic, licenseHistory: undefined } : null,
    licenseHistory: lic ? lic.licenseHistory : [],
    timeline: buildTimeline(apps.length ? apps : appDoc, requests),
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
    return successResponse(res, "License application detail fetched successfully", data, 200);
  } catch (error) {
    return fail(res, error);
  }
};

module.exports = { lookups, listLicenseApplications, getLicenseApplicationDetail, getLicenseApplicationDetailById, faceStage, buildTimeline, licenseStatusTypeOf, LICENSE_STATUS_TYPES };
