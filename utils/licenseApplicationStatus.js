// ✅ NEW — Application Status of a license application (pure helpers, no DB).
// Replaces the old per-request "Other Amount status" (person the file is with).
//  * set to "Not Uploaded" automatically when the payment receipt is saved (type 1 / 4) or a
//    type 2 Renewal application is saved — independent of Other Amounts;
//  * changed by the Rental Executive (Other Amounts step / detail screen) with a mandatory
//    status date & time; every change is kept in applicationStatusHistory (activity);
//  * the License Amount Request (next step) is allowed only when the status is "Committee";
//  * "Cancelled" ends the application: no next step, the site can get a new application.
const H = require("./licenseFlowHelpers");

const { badRequest } = H;

/** dropdown values (in this order) — the frontend fetches them from the API */
// ✅ CHANGED — + "Licensed": set by the system only (final license saved / existing license created)
const APPLICATION_STATUSES = ["Not Uploaded", "Zone", "Police", "Committee", "Cancelled", "Licensed"];
const DEFAULT_APPLICATION_STATUS = "Not Uploaded";
const COMMITTEE_STATUS = "Committee";
const CANCELLED_STATUS = "Cancelled";
const LICENSED_STATUS = "Licensed";
/** statuses the user can pick (Licensed is automatic) */
const USER_APPLICATION_STATUSES = APPLICATION_STATUSES.filter((s) => s !== LICENSED_STATUS);

const isCancelledApplication = (app) => String(app?.applicationStatus || "") === CANCELLED_STATUS;

/** the application has reached the Application Status stage (receipt saved / renewal saved) */
const tracksApplicationStatus = (app) => {
  if (!app) return false;
  if (app.applicationStatus) return true;
  const type = Number(app.applicationType) || 1;
  if ([1, 4].includes(type)) return app.status === "Receipt Uploaded";
  if (type === 2) return app.status === "Saved";
  return false; // type 3 Existing: the license is saved at once
};

/**
 * stored status, or "Not Uploaded" for an application saved before this feature.
 * ✅ CHANGED — "Licensed": type 3 Existing (license saved at once) or opts.licensed (its amount request
 * is Licensed — covers applications licensed before the status was stored). Cancelled stays Cancelled.
 */
const applicationStatusOf = (app, opts = {}) => {
  if (!app) return "";
  const stored = String(app.applicationStatus || "");
  if (stored === CANCELLED_STATUS) return stored;
  if (stored === LICENSED_STATUS || opts.licensed || (Number(app.applicationType) || 1) === 3 || app.status === "Existing") {
    return LICENSED_STATUS;
  }
  return stored || (tracksApplicationStatus(app) ? DEFAULT_APPLICATION_STATUS : "");
};

/** "Committee" → "Committee" (case-insensitive match against the options); unknown → null */
const matchApplicationStatus = (value) => {
  const k = String(value ?? "").trim().toLowerCase();
  return APPLICATION_STATUSES.find((s) => s.toLowerCase() === k) || null;
};

/**
 * statusDateTime "YYYY-MM-DD HH:mm" (or "YYYY-MM-DDTHH:mm[:ss]") as IST wall time → Date stored
 * like nowIST() (IST wall time in the UTC fields). Required; cannot be in the future.
 */
const readStatusDateTime = (body) => {
  const v = String(body?.statusDateTime ?? body?.statusDate ?? "").trim();
  if (!v) throw badRequest("statusDateTime is required (YYYY-MM-DD HH:mm)");
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(v);
  if (!m) throw badRequest("statusDateTime must be YYYY-MM-DD HH:mm");
  const [y, mo, d, h, mi, s] = m.slice(1).map((x) => Number(x || 0));
  const date = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  if (Number.isNaN(date.getTime()) || date.getUTCDate() !== d || h > 23 || mi > 59) {
    throw badRequest("statusDateTime is not a valid date and time");
  }
  if (date.getTime() > H.nowIST().getTime() + 60 * 1000) throw badRequest("statusDateTime cannot be in the future");
  return date;
};

/** one activity entry of the status history */
const historyOut = (h) => ({
  status: h.status,
  previousStatus: h.previousStatus || "",
  statusAt: h.statusAt || h.at || null, // date & time entered by the user
  remark: h.remark || "",
  by: h.by || "",
  at: h.at || null, // when it was saved
});

/**
 * Application Status block of an application (detail / step screens).
 * amountRequestSent: the License Amount Request of this application is already sent → locked.
 */
const toApplicationStatusResponse = (app, { amountRequestSent = false, amountRequestLicensed = false } = {}) => {
  if (!app) return null;
  const status = applicationStatusOf(app, { licensed: amountRequestLicensed });
  const tracked = tracksApplicationStatus(app);
  const cancelled = status === CANCELLED_STATUS;
  const licensed = status === LICENSED_STATUS;
  const history = (app.applicationStatusHistory || []).map(historyOut)
    .sort((a, b) => new Date(a.statusAt || 0) - new Date(b.statusAt || 0) || new Date(a.at || 0) - new Date(b.at || 0));
  return {
    licenseApplicationId: app._id,
    applicationStatus: status,
    applicationStatusAt: app.applicationStatusAt || null,
    applicationStatusBy: app.applicationStatusBy || "",
    applicationStatusHistory: history,
    applicationStatusOptions: USER_APPLICATION_STATUSES,
    isCancelled: cancelled,
    isLicensed: licensed, // ✅ NEW
    cancelledAt: cancelled ? app.applicationStatusAt || null : null,
    cancelledBy: cancelled ? app.applicationStatusBy || "" : "",
    amountRequestSent: !!amountRequestSent,
    canChangeApplicationStatus: tracked && !cancelled && !licensed && !amountRequestSent,
    // ✅ next step (License Amount Request) only after "Committee"; never for a cancelled application
    nextStepAllowed: !cancelled && (!tracked || amountRequestSent || status === COMMITTEE_STATUS),
  };
};

/** a status-history entry for the activity (stored) */
const statusHistoryEntry = ({ status, previousStatus, statusAt, remark, user, at }) => ({
  status,
  previousStatus: previousStatus || "",
  statusAt,
  remark: remark || "",
  by: user?.userName || "",
  byUserId: H.userIdOf(user),
  at,
});

/** throws when the License Amount Request cannot be sent for this application yet */
const assertApplicationStatusReady = (app) => {
  if (!tracksApplicationStatus(app)) return;
  const status = applicationStatusOf(app);
  if (status === LICENSED_STATUS) return;
  if (status === CANCELLED_STATUS) throw badRequest("This application is cancelled — create a new application for the site");
  if (status !== COMMITTEE_STATUS) {
    throw badRequest(`Application Status is ${status} — change it to Committee before the license amount request`);
  }
};

/** throws for any action on a cancelled application */
const assertNotCancelled = (app) => {
  if (isCancelledApplication(app)) throw badRequest("This application is cancelled — create a new application for the site");
};

module.exports = {
  APPLICATION_STATUSES,
  DEFAULT_APPLICATION_STATUS,
  COMMITTEE_STATUS,
  CANCELLED_STATUS,
  LICENSED_STATUS,
  USER_APPLICATION_STATUSES,
  isCancelledApplication,
  tracksApplicationStatus,
  applicationStatusOf,
  matchApplicationStatus,
  readStatusDateTime,
  toApplicationStatusResponse,
  statusHistoryEntry,
  assertApplicationStatusReady,
  assertNotCancelled,
};
