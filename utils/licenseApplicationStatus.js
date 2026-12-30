// ✅ NEW — Application Status of a license application (pure helpers, no DB).
// Replaces the old per-request "Other Amount status" (person the file is with).
//  * set to "Not Uploaded" automatically when the payment receipt is saved (type 1 / 4) or a
//    type 2 Renewal application is saved — independent of Other Amounts;
//  * changed by the Rental Executive (Other Amounts step / detail screen) with a mandatory
//    status date & time; every change is kept in applicationStatusHistory (activity);
//  * ✅ CHANGED — Chennai: Zone → Police → Committee, each stage must be Approved (or Cancelled)
//    before the next one can be picked; the License Amount Request is allowed only at an
//    Approved "Committee". There is no separate "Cancelled" stage: cancelling is a decision
//    (remark or cancel letter) and stores applicationStatus "Cancelled".
//  * ✅ NEW — other cities: only Approved / Cancelled; Approved → License Amount Request.
//  * "Cancelled" ends the application: no next step, the site can get a new application.
const H = require("./licenseFlowHelpers");

const { badRequest } = H;

/** stored values */
// ✅ CHANGED — + "Licensed": set by the system only; + "Approved" (other cities)
const APPLICATION_STATUSES = ["Not Uploaded", "Zone", "Police", "Committee", "Cancelled", "Licensed", "Approved"];
const DEFAULT_APPLICATION_STATUS = "Not Uploaded";
const COMMITTEE_STATUS = "Committee";
const CANCELLED_STATUS = "Cancelled";
const LICENSED_STATUS = "Licensed";
const APPROVED_STATUS = "Approved"; // ✅ NEW — other cities
const APPROVED_DECISION = "Approved";
/** ✅ CHANGED — Chennai stages the user can pick, in order (Cancelled is a decision now) */
const CHENNAI_STAGES = ["Zone", "Police", "Committee"];
const USER_APPLICATION_STATUSES = CHENNAI_STAGES;
const DECISIONS = [APPROVED_DECISION, CANCELLED_STATUS];

const isCancelledApplication = (app) => String(app?.applicationStatus || "") === CANCELLED_STATUS;
const isOtherCity = (app) => String(app?.cityFlow || "") === "Other";

/** the application has reached the Application Status stage (receipt saved / renewal saved) */
const tracksApplicationStatus = (app) => {
  if (!app) return false;
  if (app.applicationStatus) return true;
  const type = Number(app.applicationType) || 1;
  if (isOtherCity(app)) return ["Saved", "Approved"].includes(app.status); // other cities: no receipt step
  if ([1, 4].includes(type)) return app.status === "Receipt Uploaded";
  if (type === 2) return app.status === "Saved";
  return false; // type 3 Existing: the license is saved at once
};

/**
 * stored status, or "Not Uploaded" for an application saved before this feature.
 * "Licensed": type 3 Existing (license saved at once) or opts.licensed. Cancelled stays Cancelled.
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
const matchDecision = (value) => {
  const k = String(value ?? "").trim().toLowerCase();
  if (k === "canceled") return CANCELLED_STATUS;
  return DECISIONS.find((s) => s.toLowerCase() === k) || null;
};

/** ✅ NEW — the current stage was approved (Chennai) / the application was approved (other cities) */
const isStageApproved = (app) => {
  const status = String(app?.applicationStatus || "");
  if (isOtherCity(app)) return status === APPROVED_STATUS;
  return CHENNAI_STAGES.includes(status) && String(app?.applicationStatusDecision || "") === APPROVED_DECISION;
};

/** ✅ NEW — Chennai stage the user may pick next (null when none: waiting for a decision / done) */
const nextChennaiStage = (app) => {
  const status = String(app?.applicationStatus || "") || DEFAULT_APPLICATION_STATUS;
  if (status === DEFAULT_APPLICATION_STATUS) return CHENNAI_STAGES[0];
  const i = CHENNAI_STAGES.indexOf(status);
  if (i < 0 || !isStageApproved(app)) return null;
  return CHENNAI_STAGES[i + 1] || null;
};

/** ready for the License Amount Request */
const readyForAmountRequest = (app) => {
  const status = String(app?.applicationStatus || "");
  if (isOtherCity(app)) return status === APPROVED_STATUS;
  // Committee saved before the decision feature (no decision stored, no "Zone" decision either) still passes
  return status === COMMITTEE_STATUS && (isStageApproved(app) || !hasAnyDecision(app));
};
const hasAnyDecision = (app) => (app?.applicationStatusHistory || []).some((h) => h.decision);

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
  decision: h.decision || "", // ✅ NEW
  letter: H.plainFile(h.letter), // ✅ NEW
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
  const otherCity = isOtherCity(app);
  const history = (app.applicationStatusHistory || []).map(historyOut)
    .sort((a, b) => new Date(a.statusAt || 0) - new Date(b.statusAt || 0) || new Date(a.at || 0) - new Date(b.at || 0));
  const canChange = tracked && !cancelled && !licensed && !amountRequestSent;
  const nextStage = otherCity || !canChange ? null : nextChennaiStage(app);
  // decision pending: Chennai stage picked but not decided; other city not decided yet
  const awaitingDecision = canChange && (otherCity
    ? status !== APPROVED_STATUS
    : CHENNAI_STAGES.includes(status) && !isStageApproved(app));
  const lastCancel = cancelled ? [...history].reverse().find((h) => h.status === CANCELLED_STATUS) : null;
  return {
    licenseApplicationId: app._id,
    cityFlow: otherCity ? "Other" : "Chennai", // ✅ NEW
    applicationStatus: status,
    applicationStatusDecision: app.applicationStatusDecision || "", // ✅ NEW
    applicationStatusAt: app.applicationStatusAt || null,
    applicationStatusBy: app.applicationStatusBy || "",
    applicationStatusHistory: history,
    applicationStatusOptions: otherCity ? [] : USER_APPLICATION_STATUSES,
    // ✅ NEW — what the user can do now
    nextStage, // Chennai: the stage that can be picked now (null = none)
    awaitingDecision, // Approved / Cancelled can be chosen now
    decisionOptions: awaitingDecision ? DECISIONS : [],
    isCancelled: cancelled,
    isLicensed: licensed,
    cancelledAt: cancelled ? app.applicationStatusAt || null : null,
    cancelledBy: cancelled ? app.applicationStatusBy || "" : "",
    cancelRemark: lastCancel?.remark || "", // ✅ NEW
    cancelLetter: lastCancel?.letter || null, // ✅ NEW
    amountRequestSent: !!amountRequestSent,
    canChangeApplicationStatus: canChange,
    // next step (License Amount Request) only after an Approved Committee (other cities: Approved)
    nextStepAllowed: !cancelled && (!tracked || amountRequestSent || licensed || readyForAmountRequest(app)),
  };
};

/** a status-history entry for the activity (stored) */
const statusHistoryEntry = ({ status, previousStatus, statusAt, remark, user, at, decision = "", letter = null }) => ({
  status,
  previousStatus: previousStatus || "",
  statusAt,
  remark: remark || "",
  decision,
  letter,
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
  if (!readyForAmountRequest(app)) {
    throw badRequest(isOtherCity(app)
      ? "Approve the application before the license amount request"
      : `Application Status is ${status} — Committee must be approved before the license amount request`);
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
  APPROVED_STATUS,
  APPROVED_DECISION,
  CHENNAI_STAGES,
  DECISIONS,
  USER_APPLICATION_STATUSES,
  isCancelledApplication,
  isOtherCity,
  tracksApplicationStatus,
  applicationStatusOf,
  matchApplicationStatus,
  matchDecision,
  isStageApproved,
  nextChennaiStage,
  readyForAmountRequest,
  readStatusDateTime,
  toApplicationStatusResponse,
  statusHistoryEntry,
  assertApplicationStatusReady,
  assertNotCancelled,
};
