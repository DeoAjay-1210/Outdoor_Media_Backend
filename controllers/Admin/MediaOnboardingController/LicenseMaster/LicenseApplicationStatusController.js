// ─────────────────────────────────────────────────────────────
// ✅ NEW — Application Status of a license application (replaces the Other Amount status)
//   GET  /admin/license-application-status-options      dropdown values (Not Uploaded, Zone, Police, Committee, Cancelled)
//   GET  /admin/license-application-status/:id           status + activity of one application
//   POST /admin/license-application-status               userType 1 { licenseApplicationId, status, statusDateTime, remark }
// "Not Uploaded" is set automatically when the payment receipt (type 1 / 4) or the renewal (type 2) is saved.
// The License Amount Request is allowed only at "Committee". "Cancelled" ends the application:
// its open Other Amount requests are withdrawn and the site can get a new application.
// Locked once the License Amount Request of the application is sent.
// ─────────────────────────────────────────────────────────────
const LicenseApplication = require("../../../../models/Admin/MediaOnboardingSchema/LicenseApplicationSchema");
const LicenseAmountRequest = require("../../../../models/Admin/MediaOnboardingSchema/LicenseAmountRequestSchema");
const LicenseOtherAmountRequest = require("../../../../models/Admin/MediaOnboardingSchema/LicenseOtherAmountRequestSchema");
const { successResponse, errorResponse } = require("../../../../utils/response");
const H = require("../../../../utils/licenseFlowHelpers");
const AS = require("../../../../utils/licenseApplicationStatus");

const { nowIST, badRequest, forbidden, notFound, isId, isSent, LICENSE_EB_ROLE } = H;

const fail = (res, error) => errorResponse(res, error.message, null, error.statusCode || 500);

/** the License Amount Request of this application is sent (status locked) */
const amountRequestSentFor = async (app) => !!(await LicenseAmountRequest.exists({ licenseApplicationId: app._id }));

const findApplication = async (id) => {
  if (!isSent(id)) throw badRequest("licenseApplicationId is required");
  if (!isId(id)) throw badRequest("licenseApplicationId is not valid");
  const app = await LicenseApplication.findById(id);
  if (!app) throw notFound("License application not found");
  return app;
};

// GET /admin/license-application-status-options
const getApplicationStatusOptions = async (req, res) =>
  successResponse(res, "Application status options fetched successfully", {
    options: AS.USER_APPLICATION_STATUSES, // ✅ CHANGED — Licensed is set by the system only
    licensedStatus: AS.LICENSED_STATUS,
    defaultStatus: AS.DEFAULT_APPLICATION_STATUS,
    nextStepStatus: AS.COMMITTEE_STATUS,
    cancelledStatus: AS.CANCELLED_STATUS,
  }, 200);

// GET /admin/license-application-status/:id
const getApplicationStatus = async (req, res) => {
  try {
    const app = await findApplication(String(req.params?.id ?? "").trim());
    const sent = await amountRequestSentFor(app);
    // ✅ NEW — licensed before "Licensed" was stored: the license is issued, so save "Licensed"
    // once (with an activity entry) and the status card shows the Licensed step done
    const licensedReq = app.applicationStatus !== AS.LICENSED_STATUS && !AS.isCancelledApplication(app)
      ? await LicenseAmountRequest.findOne({ licenseApplicationId: app._id, status: "Licensed" }).sort({ licensedAt: -1 }).lean()
      : null;
    if (licensedReq) {
      const at = licensedReq.licensedAt || nowIST();
      const previous = AS.applicationStatusOf(app);
      const number = licensedReq.issuedLicenseNumber || "";
      app.applicationStatus = AS.LICENSED_STATUS;
      app.applicationStatusAt = at;
      app.applicationStatusBy = licensedReq.issuedBy || "";
      app.applicationStatusHistory = [
        ...(app.applicationStatusHistory || []),
        AS.statusHistoryEntry({
          status: AS.LICENSED_STATUS,
          previousStatus: previous === AS.LICENSED_STATUS ? "" : previous,
          statusAt: at,
          remark: number ? `License ${number} issued` : "License issued",
          user: { userName: licensedReq.issuedBy || "System" },
          at,
        }),
      ];
      app.markModified("applicationStatusHistory");
      await app.save();
    }
    return successResponse(res, "Application status fetched successfully", AS.toApplicationStatusResponse(app, { amountRequestSent: sent }), 200);
  } catch (error) {
    return fail(res, error);
  }
};

// POST /admin/license-application-status
const updateApplicationStatus = async (req, res) => {
  try {
    if (Number(req.user?.userType) !== LICENSE_EB_ROLE) throw forbidden("Only Rental Executive can change the application status");
    const body = req.body || {};
    const app = await findApplication(body.licenseApplicationId);
    if (!AS.tracksApplicationStatus(app)) throw badRequest("Save the payment receipt first — the application status starts after it");
    AS.assertNotCancelled(app);
    if (await amountRequestSentFor(app)) throw badRequest("License amount request is already sent — the application status cannot be changed");

    const status = AS.matchApplicationStatus(body.status);
    if (!status || status === AS.LICENSED_STATUS) throw badRequest(`status must be one of: ${AS.USER_APPLICATION_STATUSES.join(", ")}`);
    const previous = AS.applicationStatusOf(app);
    if (previous === AS.LICENSED_STATUS) throw badRequest("The application is already Licensed — the status cannot be changed");
    if (status === previous) throw badRequest(`Application status is already ${status}`);
    const statusAt = AS.readStatusDateTime(body);
    const remark = H.readText(body, "remark") || "";
    if (status === AS.CANCELLED_STATUS && !remark) throw badRequest("Enter the reason for cancelling the application");

    const now = nowIST();
    const user = req.user;
    app.applicationStatus = status;
    app.applicationStatusAt = statusAt;
    app.applicationStatusBy = user?.userName || "";
    app.applicationStatusHistory = [
      ...(app.applicationStatusHistory || []),
      AS.statusHistoryEntry({ status, previousStatus: previous, statusAt, remark, user, at: now }),
    ];
    app.updatedBy = user?.userName || "";
    app.updatedAt = now;
    if (typeof app.markModified === "function") app.markModified("applicationStatusHistory");
    await app.save();

    // ✅ Cancelled: the open Other Amount requests of this application are withdrawn (a new
    // application of the site starts with a fresh Other Amounts step)
    let withdrawnOtherAmounts = 0;
    if (status === AS.CANCELLED_STATUS) {
      const r = await LicenseOtherAmountRequest.updateMany(
        { licenseApplicationId: app._id, amountRequestId: null, status: { $in: ["Pending", "Approved", "Rejected"] } },
        { $set: { status: "Withdrawn", withdrawnAt: now, remark: `Application cancelled: ${remark}`, updatedBy: user?.userName || "", updatedAt: now } },
      );
      withdrawnOtherAmounts = r?.modifiedCount || 0;
    }

    const message = status === AS.CANCELLED_STATUS
      ? "Application cancelled — a new application can be created for this site"
      : status === AS.COMMITTEE_STATUS
        ? "Application status updated to Committee — the license amount request can be sent"
        : `Application status updated to ${status}`;
    return successResponse(res, message, {
      ...AS.toApplicationStatusResponse(app, { amountRequestSent: false }),
      withdrawnOtherAmounts,
    }, 200);
  } catch (error) {
    return fail(res, error);
  }
};

module.exports = { getApplicationStatusOptions, getApplicationStatus, updateApplicationStatus };
