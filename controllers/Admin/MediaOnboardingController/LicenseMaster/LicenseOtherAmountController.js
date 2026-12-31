// ─────────────────────────────────────────────────────────────
// ✅ NEW — License "Other Amounts" step (after the Payment Receipt, before the License Amount Request)
//   POST /admin/license-other-amount-request    userType 1  create / edit (+ resubmit after reject)
//   POST /admin/license-other-amount-approval   CMD         action 1 approve / 2 reject
//   POST /admin/license-other-amount-status     userType 1  (legacy — replaced by the Application Status, not used by the app)
//   POST /admin/license-other-amount-withdraw   userType 1  Other Amounts switched off (Pending / Rejected only)
//   POST /admin/license-other-amount-list       list (CMD "Other amount approvals" tab, filters)
//   GET  /admin/license-other-amount-request/:id
// Persons AE, AEE, EE, ZO, RI, AC, DC, ADDITIONAL are shown by default (removable); more persons can be added.
// Added persons are saved to the common persons list (LicenseDistributionName) for every site.
// Once the License Amount Request of the cycle is sent, the request is linked (amountRequestId) and locked.
// Applies to New (1), Renewal (2), Existing (3) and Renewal Application (4) applications.
// ─────────────────────────────────────────────────────────────
const mongoose = require("mongoose");
const LicenseOtherAmountRequest = require("../../../../models/Admin/MediaOnboardingSchema/LicenseOtherAmountRequestSchema");
const LicenseApplication = require("../../../../models/Admin/MediaOnboardingSchema/LicenseApplicationSchema");
const LicenseAmountRequest = require("../../../../models/Admin/MediaOnboardingSchema/LicenseAmountRequestSchema");
const LicenseMaster = require("../../../../models/Admin/MediaOnboardingSchema/LicenseMasterSchema");
const { successResponse, errorResponse } = require("../../../../utils/response");
const { notifyLicenseChat } = require("./licenseChat");
const { sendLicenseCmdMail } = require("./licenseCmdMail"); // ✅ NEW — CMD approved mail (main + additional requests)
const { rememberOtherAmountPersons } = require("./LicenseDistributionNameController"); // ✅ NEW — common persons list
const H = require("../../../../utils/licenseFlowHelpers");
const OA = require("../../../../utils/licenseOtherAmounts");
const AS = require("../../../../utils/licenseApplicationStatus"); // ✅ NEW — cancelled application: no other amounts

const { nowIST, badRequest, forbidden, notFound, isId, isSent, userIdOf, escapeRegex, LICENSE_EB_ROLE, CMD_ROLE } = H;

const requireRole = (req, role, message) => {
  if (Number(req.user?.userType) !== role) throw forbidden(message);
};
const fail = (res, error) => errorResponse(res, error.message, null, error.statusCode || 500);
/** ✅ NEW — added persons are saved to the common persons list (picked on any site); best effort */
const rememberPersons = (persons, user) => {
  if (persons && dbReady()) rememberOtherAmountPersons(persons, user);
};
const OPEN_AMOUNT_STATUSES = ["Pending", "Approved", "Rejected"];

// ─────────────────────────────────────────────────────────────
// store — DB access shared with the license flow / list / detail / Excel.
// Without a DB connection (unit tests with stubbed models) it answers "nothing", so
// the existing flow behaves exactly as before. Tests can replace these functions.
// ─────────────────────────────────────────────────────────────
const dbReady = () => mongoose.connection?.readyState === 1;
const store = {
  /** live (not withdrawn) requests of a face, newest first */
  liveOfFace: async (mediaDetailId) =>
    dbReady()
      ? LicenseOtherAmountRequest.find({ mediaDetailId, status: { $in: OA.LIVE_OTHER_AMOUNT_STATUSES } }).sort({ requestedAt: -1, _id: -1 }).lean()
      : [],
  /** every live request (list / Excel), optional extra filter */
  allLive: async (filter = {}) =>
    dbReady() ? LicenseOtherAmountRequest.find({ ...filter, status: { $in: OA.LIVE_OTHER_AMOUNT_STATUSES } }).lean() : [],
  /** the face's main request of the current cycle (not linked to an amount request yet) */
  openOfFace: async (mediaDetailId) =>
    dbReady()
      ? LicenseOtherAmountRequest.findOne({ mediaDetailId, parentRequestId: null, amountRequestId: null, status: { $in: OA.LIVE_OTHER_AMOUNT_STATUSES } }).sort({ requestedAt: -1, _id: -1 })
      : null,
  /** ✅ NEW — every request (withdrawn too) of the given applications (cancelled-application view) */
  ofApplications: async (licenseApplicationIds) =>
    dbReady() && licenseApplicationIds?.length
      ? LicenseOtherAmountRequest.find({ licenseApplicationId: { $in: licenseApplicationIds } }).sort({ requestedAt: 1, _id: 1 }).lean()
      : [],
  /** ✅ live additional (extra) requests of a main request */
  additionalOf: async (parentRequestId) =>
    dbReady() && parentRequestId
      ? LicenseOtherAmountRequest.find({ parentRequestId, status: { $in: OA.LIVE_OTHER_AMOUNT_STATUSES } }).sort({ requestedAt: 1, _id: 1 })
      : [],
};

/** response of a request: a main request carries its additional requests; an additional one its main */
const respond = async (doc) => {
  if (OA.isAdditionalRequest(doc)) return OA.toOtherAmountResponse(doc);
  return OA.toOtherAmountResponse(doc, await store.additionalOf(doc._id));
};

/**
 * ✅ called by POST /admin/license-amount-request (create): an Other Amount request of the
 * current cycle must be CMD approved first (Pending / Rejected → error). Returns the request to link.
 */
const assertOtherAmountsReady = async (mediaDetailId) => {
  const open = await store.openOfFace(mediaDetailId);
  if (!open) return null;
  if (open.status === "Pending") throw badRequest("Other amount request is waiting for CMD approval — the amount request can be sent after approval");
  if (open.status === "Rejected") throw badRequest("Other amount request was rejected by CMD — edit & resubmit it, or switch Other Amounts off");
  // ✅ additional (extra) requests must be decided first too
  const extras = await store.additionalOf(open._id);
  if (extras.some((a) => a.status === "Pending")) throw badRequest("An additional other amount request is waiting for CMD approval — the amount request can be sent after approval");
  if (extras.some((a) => a.status === "Rejected")) throw badRequest("An additional other amount request was rejected by CMD — edit & resubmit it, or withdraw it");
  return open;
};
/** links the approved Other Amount request (+ its approved additional requests) to the amount request just sent → locked */
const linkOtherAmountToAmountRequest = async (open, amountRequest, user) => {
  if (!open || open.status !== "Approved") return;
  try {
    const now = nowIST();
    const extras = (await store.additionalOf(open._id)).filter((a) => a.status === "Approved");
    for (const d of [open, ...extras]) {
      d.amountRequestId = amountRequest._id;
      d.lockedAt = now;
      d.updatedBy = user?.userName || "";
      d.updatedAt = now;
      await d.save();
    }
  } catch (e) {
    console.error("❌ other amount link error:", e?.message || e); // never fails the amount request
  }
};

// ─────────────────────────────────────────────────────────────
// application readiness: the Other Amounts step comes after the receipt (type 1 / 4),
// after the save (type 2) or for an Existing license (type 3)
// ─────────────────────────────────────────────────────────────
const assertApplicationReady = (app) => {
  AS.assertNotCancelled(app); // ✅ NEW
  const type = Number(app.applicationType) || 1;
  // other cities have no receipt step
  if ([1, 4].includes(type) && app.cityFlow !== "Other" && app.status !== "Receipt Uploaded") throw badRequest("Upload the application payment receipt first");
  if (type === 2 && app.status !== "Saved") throw badRequest("Renewal application is not saved yet");
  if (type === 3 && app.status !== "Existing") throw badRequest("Existing license is not saved yet");
};

// ─────────────────────────────────────────────────────────────
// POST /admin/license-other-amount-request { licenseApplicationId | otherAmountRequestId, persons, remark }
// ─────────────────────────────────────────────────────────────
const saveLicenseOtherAmountRequest = async (req, res) => {
  try {
    requireRole(req, LICENSE_EB_ROLE, "Only Rental Executive can send an other amount request");
    const body = req.body || {};
    const user = req.user;
    const now = nowIST();
    const remark = H.readText(body, "remark");

    // ── edit / resubmit (editable until CMD approves) ──
    if (isSent(body.otherAmountRequestId)) {
      if (!isId(body.otherAmountRequestId)) throw badRequest("otherAmountRequestId is not valid");
      const doc = await LicenseOtherAmountRequest.findById(body.otherAmountRequestId);
      if (!doc) throw notFound("Other amount request not found");
      if (!["Pending", "Rejected"].includes(doc.status)) throw badRequest("Only Pending / Rejected other amount request can be edited");
      const persons = OA.readOtherAmountPersons(body, { requireDefaults: !OA.isAdditionalRequest(doc) });
      rememberPersons(persons, user);
      const changedFields = [];
      if (persons && OA.personsKey(persons) !== OA.personsKey(doc.persons)) {
        doc.persons = persons;
        doc.totalAmount = OA.otherAmountTotal(persons);
        changedFields.push("persons");
      }
      if (remark !== undefined && remark !== (doc.remark || "")) {
        doc.remark = remark;
        changedFields.push("remark");
      }
      if (!changedFields.length && doc.status === "Pending") {
        return successResponse(res, "No changes to update", { ...(await respond(doc)), changedFields: [] }, 200);
      }
      const resubmitted = H.applyResubmit(doc, user, now, remark ?? "", changedFields);
      if (typeof doc.markModified === "function") doc.markModified("persons");
      await doc.save();
      if (resubmitted) notifyLicenseChat("otherAmount", { request: doc, resubmitted: true });
      return successResponse(
        res,
        resubmitted ? "Other amount request resubmitted for CMD approval" : "Other amounts updated — still waiting for CMD approval",
        { ...(await respond(doc)), changedFields },
        200,
      );
    }

    // ── ✅ additional (extra) request on an approved main request ──
    if (isSent(body.parentRequestId)) {
      if (!isId(body.parentRequestId)) throw badRequest("parentRequestId is not valid");
      const parent = await LicenseOtherAmountRequest.findById(body.parentRequestId);
      if (!parent) throw notFound("Other amount request not found");
      if (OA.isAdditionalRequest(parent)) throw badRequest("Add the extra amounts to the main other amount request");
      if (parent.status !== "Approved") throw badRequest("Extra other amounts can be requested only after CMD approves the other amounts");
      if (OA.isOtherAmountLocked(parent)) throw badRequest("License amount request is already sent — extra other amounts cannot be added");
      const extras = await store.additionalOf(parent._id);
      const open = extras.find((a) => ["Pending", "Rejected"].includes(a.status));
      if (open) throw badRequest(`An additional request is already open (${open.status}) — edit it with otherAmountRequestId`);
      const persons = OA.readOtherAmountPersons(body, { requireDefaults: false });
      if (!persons) throw badRequest("persons is required");
      rememberPersons(persons, user);
      const doc = await LicenseOtherAmountRequest.create({
        parentRequestId: parent._id,
        sequence: extras.length + 1,
        licenseApplicationId: parent.licenseApplicationId,
        licenseId: parent.licenseId || null,
        applicationType: parent.applicationType,
        mediaId: parent.mediaId,
        mediaDetailId: parent.mediaDetailId,
        mediaCode: parent.mediaCode,
        mediaName: parent.mediaName,
        city: parent.city,
        persons,
        totalAmount: OA.otherAmountTotal(persons),
        status: "Pending",
        approvalSteps: H.submittedSteps(user, now),
        approvalHistory: [],
        workStatus: "",
        workStatusHistory: [],
        amountRequestId: null,
        remark: remark || "",
        requestedBy: user?.userName || "",
        requestedByUserId: userIdOf(user),
        requestedAt: now,
        updatedBy: user?.userName || "",
        updatedAt: now,
      });
      notifyLicenseChat("otherAmount", { request: doc });
      return successResponse(res, "Additional other amount request sent for CMD approval", OA.toOtherAmountResponse(doc), 200);
    }

    const persons = OA.readOtherAmountPersons(body);
    rememberPersons(persons, user);

    // ── create ──
    if (!isSent(body.licenseApplicationId)) throw badRequest("licenseApplicationId is required");
    if (!isId(body.licenseApplicationId)) throw badRequest("licenseApplicationId is not valid");
    if (!persons) throw badRequest("persons is required");
    const app = await LicenseApplication.findById(body.licenseApplicationId).lean();
    if (!app) throw notFound("License application not found");
    assertApplicationReady(app);

    const [open, openAmount, license] = await Promise.all([
      LicenseOtherAmountRequest.findOne({ mediaDetailId: app.mediaDetailId, parentRequestId: null, amountRequestId: null, status: { $in: OA.LIVE_OTHER_AMOUNT_STATUSES } }, "status").lean(),
      LicenseAmountRequest.findOne({ mediaDetailId: app.mediaDetailId, status: { $in: OPEN_AMOUNT_STATUSES } }, "status").lean(),
      LicenseMaster.findOne({ mediaDetailId: app.mediaDetailId }, "_id").lean(),
    ]);
    if (open) throw badRequest(`An other amount request is already open for this site (${open.status}) — edit it with otherAmountRequestId`);
    if (openAmount) throw badRequest(`The license amount request is already sent (${openAmount.status}) — other amounts must be sent before it`);

    const doc = await LicenseOtherAmountRequest.create({
      licenseApplicationId: app._id,
      licenseId: license?._id || app.licenseId || null,
      applicationType: Number(app.applicationType) || 1,
      mediaId: app.mediaId,
      mediaDetailId: app.mediaDetailId,
      mediaCode: app.mediaCode || "",
      mediaName: app.mediaName || "",
      city: app.city || "",
      persons,
      totalAmount: OA.otherAmountTotal(persons),
      status: "Pending",
      approvalSteps: H.submittedSteps(user, now),
      approvalHistory: [],
      workStatus: "",
      workStatusHistory: [],
      amountRequestId: null,
      remark: remark || "",
      requestedBy: user?.userName || "",
      requestedByUserId: userIdOf(user),
      requestedAt: now,
      updatedBy: user?.userName || "",
      updatedAt: now,
    });
    notifyLicenseChat("otherAmount", { request: doc });
    return successResponse(res, "Other amount request sent for CMD approval", OA.toOtherAmountResponse(doc), 200);
  } catch (error) {
    return fail(res, error);
  }
};

const findRequest = async (body) => {
  if (!isSent(body.otherAmountRequestId)) throw badRequest("otherAmountRequestId is required");
  if (!isId(body.otherAmountRequestId)) throw badRequest("otherAmountRequestId is not valid");
  const doc = await LicenseOtherAmountRequest.findById(body.otherAmountRequestId);
  if (!doc) throw notFound("Other amount request not found");
  return doc;
};

// ─────────────────────────────────────────────────────────────
// POST /admin/license-other-amount-approval { otherAmountRequestId, action, remark }
// ─────────────────────────────────────────────────────────────
// ✅ CHANGED — Rental Manager (2) approves first (until the CMD decides); CMD (3) as before
const approveLicenseOtherAmountRequest = async (req, res) => {
  try {
    const role = Number(req.user?.userType);
    if (![CMD_ROLE, H.RENTAL_MANAGER_ROLE].includes(role)) throw forbidden("Only Rental Manager or CMD can approve");
    const body = req.body || {};
    const action = H.readAction(body);
    const remark = H.readText(body, "remark") || "";
    const doc = await findRequest(body);
    if (role === H.RENTAL_MANAGER_ROLE) {
      H.assertManagerPending(doc, "Other amount request");
      H.applyManagerDecision(doc, action, remark, req.user, nowIST());
      await doc.save();
      notifyLicenseChat("otherAmountManagerDecision", { request: doc, action }); // ✅ NEW — webhook only
      const extraDoc = OA.isAdditionalRequest(doc);
      return successResponse(
        res,
        `${extraDoc ? "Additional other amount" : "Other amount"} request ${action === 1 ? "approved by Rental Manager — sent to CMD" : "rejected by Rental Manager"}`,
        await respond(doc),
        200,
      );
    }
    if (doc.status !== "Pending") throw badRequest("Other amount request is not pending CMD approval");
    H.applyCmdDecision(doc, action, remark, req.user, nowIST());
    await doc.save();
    notifyLicenseChat("otherAmountDecision", { request: doc, action });
    const mail = action === 1 ? await sendLicenseCmdMail({ stage: "otherAmount", request: doc }) : null; // ✅ NEW — never throws
    const extra = OA.isAdditionalRequest(doc);
    return successResponse(
      res,
      `${extra ? "Additional other amount" : "Other amount"} request ${action === 1 ? "approved" : "rejected"}`,
      { ...(await respond(doc)), ...(mail ? { mail } : {}) },
      200,
    );
  } catch (error) {
    return fail(res, error);
  }
};

// ─────────────────────────────────────────────────────────────
// POST /admin/license-other-amount-status { otherAmountRequestId, status, remark }
// ─────────────────────────────────────────────────────────────
const updateLicenseOtherAmountStatus = async (req, res) => {
  try {
    requireRole(req, LICENSE_EB_ROLE, "Only Rental Executive can change the other amount status");
    const body = req.body || {};
    const doc = await findRequest(body);
    if (OA.isAdditionalRequest(doc)) throw badRequest("Change the status on the main other amount request");
    if (doc.status !== "Approved") throw badRequest("Status can be changed only after CMD approval");
    if (OA.isOtherAmountLocked(doc)) throw badRequest("License amount request is already sent — the status cannot be changed");
    const extras = await store.additionalOf(doc._id);
    const options = OA.statusOptionsOf(doc, extras).map((name) => ({ name })); // ✅ + persons of approved extra requests
    const status = OA.matchPersonStatus(options, H.readText(body, "status"));
    if (!status) throw badRequest(`status must be one of: ${options.map((p) => p.name).join(", ")}`);
    if (OA.keyOf(status) === OA.keyOf(doc.workStatus)) throw badRequest(`Status is already ${status}`);
    const now = nowIST();
    const by = req.user?.userName || "";
    doc.workStatus = status;
    doc.workStatusAt = now;
    doc.workStatusBy = by;
    doc.workStatusHistory = [
      ...(doc.workStatusHistory || []),
      { status, remark: H.readText(body, "remark") || "", by, byUserId: userIdOf(req.user), at: now },
    ];
    doc.updatedBy = by;
    doc.updatedAt = now;
    if (typeof doc.markModified === "function") doc.markModified("workStatusHistory");
    await doc.save();
    return successResponse(res, `Other amount status updated to ${status}`, OA.toOtherAmountResponse(doc, extras), 200);
  } catch (error) {
    return fail(res, error);
  }
};

// ─────────────────────────────────────────────────────────────
// POST /admin/license-other-amount-withdraw { otherAmountRequestId, remark }
// ─────────────────────────────────────────────────────────────
const withdrawLicenseOtherAmountRequest = async (req, res) => {
  try {
    requireRole(req, LICENSE_EB_ROLE, "Only Rental Executive can switch other amounts off");
    const body = req.body || {};
    const doc = await findRequest(body);
    if (!["Pending", "Rejected"].includes(doc.status)) throw badRequest("Only Pending / Rejected other amount request can be switched off");
    const now = nowIST();
    doc.status = "Withdrawn";
    doc.withdrawnAt = now;
    doc.remark = H.readText(body, "remark") ?? doc.remark;
    doc.updatedBy = req.user?.userName || "";
    doc.updatedAt = now;
    await doc.save();
    return successResponse(
      res,
      OA.isAdditionalRequest(doc) ? "Additional other amount request withdrawn" : "Other amounts switched off",
      OA.toOtherAmountResponse(doc),
      200,
    );
  } catch (error) {
    return fail(res, error);
  }
};

// ─────────────────────────────────────────────────────────────
// POST /admin/license-other-amount-list
// body: pageNumber, count, status (Pending / Approved / Rejected), workStatus (person), search,
//       licenseApplicationId, mediaDetailId
// ─────────────────────────────────────────────────────────────
const listLicenseOtherAmountRequests = async (req, res) => {
  try {
    const body = { ...(req.query || {}), ...(req.body || {}) };
    const pageIn = parseInt(body.pageNumber, 10);
    const countIn = parseInt(body.count, 10);
    const pageNumber = pageIn > 0 ? pageIn : 1;
    const count = countIn > 0 ? Math.min(countIn, 500) : 10;
    const filter = { status: { $in: OA.LIVE_OTHER_AMOUNT_STATUSES } };
    const status = String(body.status ?? "").trim();
    if (status) {
      if (!OA.LIVE_OTHER_AMOUNT_STATUSES.includes(status)) throw badRequest("status must be Pending, Approved or Rejected");
      filter.status = status;
    }
    const workStatus = String(body.workStatus ?? "").trim();
    if (workStatus) filter.workStatus = new RegExp(`^${escapeRegex(workStatus)}$`, "i");
    ["licenseApplicationId", "mediaDetailId"].forEach((k) => {
      if (!isSent(body[k])) return;
      if (!isId(body[k])) throw badRequest(`${k} is not valid`);
      filter[k] = new mongoose.Types.ObjectId(String(body[k]));
    });
    const search = String(body.search ?? "").trim();
    if (search) {
      const rx = new RegExp(escapeRegex(search), "i");
      filter.$or = [{ mediaCode: rx }, { mediaName: rx }, { city: rx }];
    }
    const counts = { Pending: 0, Approved: 0, Rejected: 0 };
    const countFilter = { ...filter, status: { $in: OA.LIVE_OTHER_AMOUNT_STATUSES } };
    const [totalCount, docs, grouped] = await Promise.all([
      LicenseOtherAmountRequest.countDocuments(filter),
      LicenseOtherAmountRequest.find(filter).sort({ updatedAt: -1, _id: -1 }).skip((pageNumber - 1) * count).limit(count).lean(),
      LicenseOtherAmountRequest.aggregate([{ $match: countFilter }, { $group: { _id: "$status", n: { $sum: 1 } } }]),
    ]);
    grouped.forEach((g) => (counts[g._id] = g.n));
    // application number of every row (one query)
    const appIds = [...new Set(docs.map((d) => String(d.licenseApplicationId)).filter(isId))];
    const apps = appIds.length ? await LicenseApplication.find({ _id: { $in: appIds } }, "applicationNumber applicationAmount").lean() : [];
    const appNo = new Map(apps.map((a) => [String(a._id), a]));
    return successResponse(res, "Other amount requests fetched successfully", {
      pagination: { pageNumber, count, totalCount, totalPages: Math.ceil(totalCount / count) },
      counts,
      defaultPersons: OA.DEFAULT_OTHER_AMOUNT_PERSONS,
      list: docs.map((d) => ({
        ...OA.toOtherAmountResponse(d),
        applicationNumber: appNo.get(String(d.licenseApplicationId))?.applicationNumber || "",
        applicationAmount: Number(appNo.get(String(d.licenseApplicationId))?.applicationAmount) || 0,
      })),
    }, 200);
  } catch (error) {
    return fail(res, error);
  }
};

// ─────────────────────────────────────────────────────────────
// GET /admin/license-other-amount-request/:id
// ─────────────────────────────────────────────────────────────
const getLicenseOtherAmountRequest = async (req, res) => {
  try {
    const id = String(req.params?.id ?? "").trim();
    if (!isId(id)) throw badRequest("id is not valid");
    const doc = await LicenseOtherAmountRequest.findById(id).lean();
    if (!doc) throw notFound("Other amount request not found");
    return successResponse(res, "Other amount request fetched successfully", await respond(doc), 200);
  } catch (error) {
    return fail(res, error);
  }
};

module.exports = {
  store,
  assertOtherAmountsReady,
  linkOtherAmountToAmountRequest,
  saveLicenseOtherAmountRequest,
  approveLicenseOtherAmountRequest,
  updateLicenseOtherAmountStatus,
  withdrawLicenseOtherAmountRequest,
  listLicenseOtherAmountRequests,
  getLicenseOtherAmountRequest,
};
