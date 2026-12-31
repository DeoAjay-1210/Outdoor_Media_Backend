// ─────────────────────────────────────────────────────────────
// ✅ NEW — License Dashboard (Dashboard → "License" tab). Read-only, pure.
// Inputs are lean documents; nothing here writes to the DB.
//
// Sites            = every face of MediaOnboarding.mediaDetails.
// Applications     = every LicenseApplication except Rejected (✅ CHANGED — no reject on the dashboard).
// Amount requests  = every LicenseAmountRequest except Rejected (✅ CHANGED).
// Expiring soon    = license valid till today … today + 60 days (same rule as licenseStatusSync).
// Yet to apply     = a site with no license application and no license.
// Renewal license  = a license renewed at least once (renewalCount > 0 or its current version is a Renewal).
// Renewal apps     = applications of type 2 (Renewal) or 4 (Renewal Application).
//
// ✅ Filters (all combined with AND, computed here on the server — never from the rows shown in the app):
//   location   city / state / mediaType                → every section
//   application userId / applicationStatus / progressStatus / applicationType / zone
//               → applications, and the sites / licenses / requests / other amounts of those applications
//   period     start … end (month / financial year / date range)
//               → applications (created on), amount requests and other amounts (requested on).
//               Site / license status cards stay "as on today" for the filtered sites.
// ─────────────────────────────────────────────────────────────
const { licenseStatusOf, EXPIRING_SOON_DAYS } = require("./licenseStatusSync");
const { APPLICATION_STATUSES, applicationStatusOf } = require("./licenseApplicationStatus");
const { managerApprovalStatusOf } = require("./licenseFlowHelpers"); // ✅ NEW — Rental Manager step

const MS_DAY = 86400000;
const pad = (n) => String(n).padStart(2, "0");
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const pct = (part, total) => (total > 0 ? Math.round((part / total) * 10000) / 100 : 0);
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const text = (v) => (typeof v === "string" ? v.trim() : "");
const idOf = (v) => (v === null || v === undefined ? "" : String(v));
const toDate = (v) => {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};
const dayKey = (d) => (d ? `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}` : null);
const monthKey = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
const dayStart = (d) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
const daysBetween = (from, to) => Math.floor((dayStart(to) - dayStart(from)) / MS_DAY);
const iso = (d) => (d ? d.toISOString() : null);

const APP_TYPE_NAMES = { 1: "New", 2: "Renewal", 3: "Existing", 4: "Renewal Application" };
const APP_STATUSES = [
  { key: "Pending", label: "Waiting for CMD Approval" },
  { key: "Approved", label: "CMD Approved - Receipt Pending" },
  { key: "Receipt Uploaded", label: "Receipt Uploaded" },
  { key: "Saved", label: "Saved (Renewal)" },
  { key: "Existing", label: "Existing" },
  { key: "Rejected", label: "Rejected by CMD" },
];
/** ✅ NEW — statuses shown on the dashboard (Rejected left out: no reject on the License Dashboard) */
const DASH_APP_STATUSES = APP_STATUSES.filter((s) => s.key !== "Rejected");
const notRejected = (doc) => doc?.status !== "Rejected";
const LICENSE_STATUS_KEYS = { 1: "active", 2: "expiringSoon", 3: "expired" };
const LICENSE_STATUS_LABELS = { active: "Active", expiringSoon: "Expiring Soon", expired: "Expired", noLicense: "No License" };
const EXPIRY_BUCKETS = [
  { key: "expired", label: "Expired" },
  { key: "within30", label: "0 - 30 days" },
  { key: "within60", label: "31 - 60 days" },
  { key: "within90", label: "61 - 90 days" },
  { key: "beyond90", label: "Above 90 days" },
];
const PROGRESS_LABELS = { "Not Uploaded": "Status Not Updated" };
// days from "Not Uploaded" (start) to the license date (end); ongoing = up to today
const DAY_WINDOWS = [
  { key: "d0_10", label: "0 - 10 days", max: 10 },
  { key: "d11_20", label: "11 - 20 days", max: 20 },
  { key: "d21_30", label: "21 - 30 days", max: 30 },
  { key: "d30plus", label: "Above 30 days", max: Infinity },
];
const dayWindowOf = (days) => DAY_WINDOWS.find((w) => days <= w.max).key;
// default Other Amount persons, in this order; persons added in the license step follow
const DEFAULT_PERSONS = ["AE", "AEE", "EE", "ZO", "RI", "AC", "DC", "ADDITIONAL"];
const personKey = (name) => text(name).toUpperCase();
// ✅ application lifecycle (Application Overview cards)
const LIFECYCLE_LABELS = { inProgress: "In Progress", completed: "Completed (Licensed)", cancelled: "Cancelled", rejected: "Rejected" };

/** CMD view of an application: only New (1) and Renewal Application (4) go through CMD approval. */
const appCmdStatus = (a) => {
  const type = num(a.applicationType) || 1;
  if (type !== 1 && type !== 4) return "";
  if (a.status === "Rejected") return "rejected";
  if (a.status === "Pending") return "pending";
  if (a.status === "Approved" || a.status === "Receipt Uploaded" || a.cmdApprovedAt) return "approved";
  return "";
};

/**
 * ✅ NEW — Rental Manager view of an application / amount request: approved | pending | rejected | ""
 * ("" = no Manager step: type 2 / 3, Existing request, or Skipped because the CMD decided first).
 */
const managerOf = (doc) => {
  const s = managerApprovalStatusOf(doc);
  if (s === "Approved") return "approved";
  if (s === "Rejected") return "rejected";
  if (s === "Pending" && doc.status === "Pending") return "pending";
  return "";
};

/** CMD view of an amount request. */
const requestCmdStatus = (r) => {
  if (r.status === "Rejected") return "rejected";
  if (r.status === "Pending") return "pending";
  if (r.status === "Approved" || r.status === "Licensed") return "approved";
  return "";
};

const faceInfo = (doc, fc) => ({
  mediaId: idOf(doc._id),
  mediaDetailId: idOf(fc._id),
  mediaCode: text(fc.mediaCode),
  mediaName: text(fc.mediaName),
  mediaType: text(fc.mediaType).replace(/\s+/g, " "),
  city: text(fc.city),
  state: text(fc.state),
  location: text(fc.location),
  width: num(fc.width),
  height: num(fc.height),
  totalSqFt: r2(num(fc.totalSqFt) || num(fc.width) * num(fc.height)),
  frontView: text(fc.frontView?.filePath),
  siteActive: num(fc.status) === 1,
});

/** Face fields for a record whose face is missing from the media list (deleted face). */
const fallbackFace = (doc) => ({
  mediaId: idOf(doc.mediaId),
  mediaDetailId: idOf(doc.mediaDetailId),
  mediaCode: text(doc.mediaCode),
  mediaName: text(doc.mediaName),
  mediaType: "",
  city: text(doc.city),
  state: "",
  location: "",
  width: 0,
  height: 0,
  totalSqFt: 0,
  frontView: "",
  siteActive: false,
});

const byNewest = (a, b) => (toDate(b.createdAt || b.requestedAt)?.getTime() || 0) - (toDate(a.createdAt || a.requestedAt)?.getTime() || 0);
const sortedUnique = (values) => [...new Set(values.map(text).filter(Boolean))].sort((a, b) => a.localeCompare(b));
/** Indian financial year (April - March) start year of a date */
const fyOf = (d) => (d.getUTCMonth() >= 3 ? d.getUTCFullYear() : d.getUTCFullYear() - 1);

/**
 * @param {{ media: object[], licenses: object[], applications: object[], requests: object[], otherAmounts?: object[] }} input
 * @param {{ start?: Date, end?: Date, city?: string, state?: string, mediaType?: string, zone?: string, userId?: string,
 *           applicationStatus?: string, progressStatus?: string, applicationType?: number, allUsers?: boolean }} f
 */
const computeLicenseDashboard = ({ media, licenses, applications, requests, otherAmounts = [] }, f = {}, today = new Date()) => {
  const inPeriod = (d) => !f.start || (!!d && d >= f.start && d <= f.end);

  // ── filter options (from the unfiltered data, so a choice never hides the others) ──
  const allFaces = [];
  for (const doc of media || []) {
    for (const fc of Array.isArray(doc.mediaDetails) ? doc.mediaDetails : []) {
      if (fc && fc._id) allFaces.push(faceInfo(doc, fc));
    }
  }
  const userMap = new Map();
  let firstFy = fyOf(today);
  for (const a of applications || []) {
    const uid = idOf(a.createdByUserId);
    const name = text(a.createdBy);
    if (uid || name) {
      const k = uid || `name:${name}`;
      if (!userMap.has(k)) userMap.set(k, { id: k, name: name || "Unknown user" });
    }
    const c = toDate(a.createdAt);
    if (c) firstFy = Math.min(firstFy, fyOf(c));
  }
  const filterOptions = {
    cities: sortedUnique(allFaces.map((x) => x.city)),
    states: sortedUnique(allFaces.map((x) => x.state)),
    mediaTypes: sortedUnique(allFaces.map((x) => x.mediaType)),
    zones: sortedUnique((applications || []).map((a) => a.hoardingBoundary?.zone)),
    users: f.allUsers ? [...userMap.values()].sort((a, b) => a.name.localeCompare(b.name)) : [],
    financialYears: Array.from({ length: fyOf(today) - firstFy + 1 }, (_, i) => fyOf(today) - i),
    applicationStatuses: DASH_APP_STATUSES.map((s) => ({ key: s.key, label: s.label })),
    progressStatuses: APPLICATION_STATUSES.map((s) => ({ key: s, label: PROGRESS_LABELS[s] || s })),
    applicationTypes: Object.entries(APP_TYPE_NAMES).map(([key, label]) => ({ key: Number(key), label })),
  };

  // ── faces (location filters) ──
  const faces = new Map();
  for (const face of allFaces) {
    if (f.city && face.city !== f.city) continue;
    if (f.state && face.state !== f.state) continue;
    if (f.mediaType && face.mediaType !== f.mediaType) continue;
    faces.set(face.mediaDetailId, face);
  }
  const locationFiltered = !!(f.city || f.state || f.mediaType);
  const onFace = (doc) => !locationFiltered || faces.has(idOf(doc.mediaDetailId));

  // ── application filters (all time) ──
  // ✅ NEW — applications whose amount request is Licensed → Application Status "Licensed"
  const licensedAppIds = new Set((requests || []).filter((r) => r.status === "Licensed").map((r) => idOf(r.licenseApplicationId)));
  // ✅ NEW — other cities: Approved → (demand + amount request sent) counts as Committee completed → Licensed
  const requestedAppIds = new Set((requests || []).filter((r) => r.status !== "Rejected").map((r) => idOf(r.licenseApplicationId)));
  const progressOf = (a) => {
    const p = applicationStatusOf(a, { licensed: licensedAppIds.has(idOf(a._id)) });
    if (a.cityFlow === "Other" && p === "Approved" && requestedAppIds.has(idOf(a._id))) return "Committee";
    return p;
  };
  const userOf = (a) => idOf(a.createdByUserId) || (text(a.createdBy) ? `name:${text(a.createdBy)}` : "");
  const appFiltersOn = !!(f.userId || f.applicationStatus || f.progressStatus || f.applicationType || f.zone);
  const appMatches = (a) =>
    // own applications: by user id, or by the creator's name when no id was stored (license flow saves createdByUserId as null)
    (!f.userId || userOf(a) === f.userId || (!!f.ownName && !idOf(a.createdByUserId) && text(a.createdBy) === f.ownName)) &&
    (!f.applicationStatus || a.status === f.applicationStatus) &&
    (!f.progressStatus || progressOf(a) === f.progressStatus) &&
    (!f.applicationType || (num(a.applicationType) || 1) === f.applicationType) &&
    (!f.zone || text(a.hoardingBoundary?.zone) === f.zone);
  const appsAll = (applications || []).filter(notRejected).filter(onFace).filter(appMatches).sort(byNewest); // ✅ CHANGED — Rejected left out
  const appIds = new Set(appsAll.map((a) => idOf(a._id)));
  const scopeFaces = new Set(appsAll.map((a) => idOf(a.mediaDetailId)));
  if (appFiltersOn) for (const k of [...faces.keys()]) if (!scopeFaces.has(k)) faces.delete(k);
  const keep = (doc) => (appFiltersOn ? scopeFaces.has(idOf(doc.mediaDetailId)) : onFace(doc));
  const linked = (doc) => !appFiltersOn || appIds.has(idOf(doc.licenseApplicationId));
  const faceOf = (doc) => faces.get(idOf(doc.mediaDetailId)) || allFaces.find((x) => x.mediaDetailId === idOf(doc.mediaDetailId)) || fallbackFace(doc);

  const lic = (licenses || []).filter(keep);
  const reqsAll = (requests || []).filter(notRejected).filter(onFace).filter(linked).sort(byNewest); // ✅ CHANGED — Rejected left out
  // period
  const apps = appsAll.filter((a) => inPeriod(toDate(a.createdAt)));
  const reqs = reqsAll.filter((r) => inPeriod(toDate(r.requestedAt) || toDate(r.createdAt)));
  const oas = (otherAmounts || []).filter(onFace).filter(linked).filter((o) => inPeriod(toDate(o.requestedAt) || toDate(o.cmdApprovedAt)));

  const licenseByFace = new Map(lic.map((l) => [idOf(l.mediaDetailId), l]));
  const appsByFace = new Map();
  for (const a of appsAll) {
    const k = idOf(a.mediaDetailId);
    if (!appsByFace.has(k)) appsByFace.set(k, []);
    appsByFace.get(k).push(a); // newest first
  }
  const openRenewal = new Set([
    ...appsAll.filter((a) => [2, 4].includes(num(a.applicationType)) && ["Pending", "Approved", "Receipt Uploaded", "Saved"].includes(a.status)).map((a) => idOf(a.mediaDetailId)),
    ...reqsAll.filter((r) => r.requestType === "Renewal" && (r.status === "Pending" || r.status === "Approved")).map((r) => idOf(r.mediaDetailId)),
  ]);

  // ── sites (one row per face; as on today) ──
  const sites = [];
  const licenseStatusCounts = { active: 0, expiringSoon: 0, expired: 0, noLicense: 0 };
  const expiry = new Map(EXPIRY_BUCKETS.map((b) => [b.key, { ...b, count: 0 }]));
  const byCity = new Map();
  let yetToApply = 0;
  let renewalLicenses = 0;
  let licensed = 0;
  let sitesApplied = 0;

  const allFaceIds = new Set([...faces.keys(), ...licenseByFace.keys(), ...appsByFace.keys()]);
  for (const id of allFaceIds) {
    const l = licenseByFace.get(id);
    const faceApps = appsByFace.get(id) || [];
    const latest = faceApps[0];
    const face = faces.get(id) || fallbackFace(l || latest);
    const till = toDate(l?.licenseValidTill);
    const s = l ? licenseStatusOf(l.licenseValidTill, today) : null;
    const licenseStatus = LICENSE_STATUS_KEYS[s] || "";
    const daysLeft = till ? daysBetween(today, till) : null;
    const isRenewal = !!l && (num(l.renewalCount) > 0 || text(l.requestType) === "Renewal");
    const noApp = faceApps.length === 0 && !l;

    if (l) licensed += 1;
    if (faceApps.length || l) sitesApplied += 1;
    if (noApp) yetToApply += 1;
    if (isRenewal) renewalLicenses += 1;
    licenseStatusCounts[licenseStatus || "noLicense"] += 1;
    if (l && daysLeft !== null) {
      const bucket = daysLeft < 0 ? "expired" : daysLeft <= 30 ? "within30" : daysLeft <= 60 ? "within60" : daysLeft <= 90 ? "within90" : "beyond90";
      expiry.get(bucket).count += 1;
    }

    const cityKey = face.city || "Unspecified";
    const c = byCity.get(cityKey) || { city: cityKey, sites: 0, licensed: 0, inProgress: 0, yetToApply: 0, expiringSoon: 0, expired: 0 };
    c.sites += 1;
    if (l) c.licensed += 1;
    else if (faceApps.length) c.inProgress += 1;
    if (noApp) c.yetToApply += 1;
    if (licenseStatus === "expiringSoon") c.expiringSoon += 1;
    if (licenseStatus === "expired") c.expired += 1;
    byCity.set(cityKey, c);

    const currentStatus = l
      ? openRenewal.has(id)
        ? `${LICENSE_STATUS_LABELS[licenseStatus] || "Licensed"} - Renewal in progress`
        : LICENSE_STATUS_LABELS[licenseStatus] || "Licensed"
      : latest
        ? APP_STATUSES.find((x) => x.key === latest.status)?.label || text(latest.status)
        : "Yet to Apply";

    sites.push({
      ...face,
      licenseApplicationId: idOf(l?.licenseApplicationId) || idOf(latest?._id),
      licenseId: idOf(l?._id),
      applicationNumber: text(latest?.applicationNumber) || text(l?.applicationNumber),
      applicationStatus: text(latest?.status),
      applicationType: latest ? num(latest.applicationType) || 1 : null,
      applicationTypeName: latest ? APP_TYPE_NAMES[num(latest.applicationType) || 1] : "",
      applications: faceApps.length,
      createdBy: text(latest?.createdBy),
      zone: text(latest?.hoardingBoundary?.zone),
      licenseNumber: text(l?.licenseNumber),
      licenseType: text(l?.requestType),
      validFrom: dayKey(toDate(l?.validFrom)),
      validTill: dayKey(till),
      daysLeft,
      licenseStatus, // active | expiringSoon | expired | ''
      renewalCount: num(l?.renewalCount),
      renewalLicense: isRenewal,
      renewalInProgress: openRenewal.has(id),
      yetToApply: noApp,
      totalAmount: r2(l?.totalAmount),
      currentStatus,
    });
  }
  sites.sort((a, b) => a.mediaName.localeCompare(b.mediaName) || a.mediaCode.localeCompare(b.mediaCode));

  // ── license date of every application (end of the pending-days window) ──
  const licensedOn = new Map();
  for (const r of requests || []) {
    const at = toDate(r.licensedAt);
    const k = idOf(r.licenseApplicationId);
    if (r.status === "Licensed" && at && k && !licensedOn.has(k)) licensedOn.set(k, at);
  }
  for (const l of licenses || []) {
    for (const v of [l, ...(Array.isArray(l.licenseHistory) ? l.licenseHistory : [])]) {
      const k = idOf(v.licenseApplicationId);
      const at = toDate(v.issuedAt) || toDate(v.validFrom);
      if (k && at && !licensedOn.has(k)) licensedOn.set(k, at);
    }
  }
  /** "Not Uploaded" date & time of an application (start of the pending-days window), or null */
  const pendingStartOf = (a, progress) => {
    const hist = (Array.isArray(a.applicationStatusHistory) ? a.applicationStatusHistory : [])
      .map((h) => ({ status: h.status, at: toDate(h.statusAt) || toDate(h.at) }))
      .filter((h) => h.at)
      .sort((x, y) => x.at - y.at);
    const first = hist.find((h) => h.status === "Not Uploaded");
    if (first) return first.at;
    if (progress === "Not Uploaded" && toDate(a.applicationStatusAt)) return toDate(a.applicationStatusAt);
    if (!progress) return null;
    return toDate(a.receipt?.uploadedAt) || hist[0]?.at || toDate(a.createdAt);
  };
  const progressCounts = new Map(APPLICATION_STATUSES.map((s) => [s, 0]));
  const windows = new Map(DAY_WINDOWS.map((w) => [w.key, { key: w.key, label: w.label, total: 0, completed: 0, ongoing: 0 }]));
  const completedDays = [];

  // ── applications (one row per application, in the period) ──
  const statusCounts = new Map(APP_STATUSES.map((s) => [s.key, 0]));
  const typeCounts = new Map(Object.keys(APP_TYPE_NAMES).map((k) => [Number(k), 0]));
  const lifecycle = { inProgress: 0, completed: 0, cancelled: 0, rejected: 0 };
  const appCmd = { approved: 0, pending: 0, rejected: 0 };
  const appManager = { approved: 0, pending: 0, rejected: 0 }; // ✅ NEW
  const users = new Map();
  let renewalApplications = 0;
  let applicationFees = 0;
  // ✅ NEW — amounts of each application: its Licensed amount request (else the newest one that is
  // not rejected) + approved Other Amount requests when the amount request has no other amount
  const reqByApp = new Map();
  for (const r of requests || []) {
    const k = idOf(r.licenseApplicationId);
    if (!k || r.status === "Rejected") continue;
    const cur = reqByApp.get(k);
    const better = !cur
      || (r.status === "Licensed" && cur.status !== "Licensed")
      || (r.status === cur.status && (toDate(r.requestedAt || r.createdAt) || 0) > (toDate(cur.requestedAt || cur.createdAt) || 0));
    if (better) reqByApp.set(k, r);
  }
  const oaByApp = new Map();
  for (const o of otherAmounts || []) {
    const k = idOf(o.licenseApplicationId);
    if (!k || o.status !== "Approved") continue;
    oaByApp.set(k, (oaByApp.get(k) || 0) + num(o.totalAmount));
  }
  const amountsOf = (a) => {
    const k = idOf(a._id);
    const r = reqByApp.get(k);
    const licenseAmount = num(r?.licenseAmount);
    const otherAmount = num(r?.otherAmount) || oaByApp.get(k) || 0;
    const flagAmount = num(r?.flagAmountEnabled) === 1 ? num(r?.flagAmount) : 0;
    return {
      licenseAmount: r2(licenseAmount),
      otherAmount: r2(otherAmount),
      flagAmount: r2(flagAmount),
      licenseTotalAmount: r2(licenseAmount + otherAmount + flagAmount),
      amountRequestStatus: text(r?.status),
    };
  };
  const applicationRows = apps.map((a) => {
    const type = num(a.applicationType) || 1;
    const cmdStatus = appCmdStatus(a);
    if (statusCounts.has(a.status)) statusCounts.set(a.status, statusCounts.get(a.status) + 1);
    typeCounts.set(type, (typeCounts.get(type) || 0) + 1);
    if (cmdStatus) appCmd[cmdStatus] += 1;
    const managerStatus = managerOf(a); // ✅ NEW
    if (managerStatus) appManager[managerStatus] += 1;
    if (type === 2 || type === 4) renewalApplications += 1;
    const created = toDate(a.createdAt);
    const l = licenseByFace.get(idOf(a.mediaDetailId));
    const progress = progressOf(a);
    if (progressCounts.has(progress)) progressCounts.set(progress, progressCounts.get(progress) + 1);
    const start = progress === "Cancelled" ? null : pendingStartOf(a, progress);
    const end = licensedOn.get(idOf(a._id)) || null;
    let pendingDays = null;
    let pendingState = "";
    let dayWindow = "";
    if (start) {
      pendingState = end ? "completed" : "ongoing";
      pendingDays = Math.max(0, daysBetween(start, end || today));
      dayWindow = dayWindowOf(pendingDays);
      const w = windows.get(dayWindow);
      w.total += 1;
      w[pendingState] += 1;
      if (end) completedDays.push(pendingDays);
    }
    const life = a.status === "Rejected" ? "rejected" : progress === "Cancelled" ? "cancelled" : end ? "completed" : "inProgress";
    lifecycle[life] += 1;
    if (a.status !== "Rejected") applicationFees += num(a.applicationAmount);

    // user-wise
    const uk = userOf(a) || "unknown";
    const u = users.get(uk) || { id: uk, name: text(a.createdBy) || "Unknown user", created: 0, inProgress: 0, completed: 0, cancelled: 0, rejected: 0, pendingCmd: 0 };
    u.created += 1;
    u[life] += 1;
    if (cmdStatus === "pending") u.pendingCmd += 1;
    users.set(uk, u);

    return {
      ...faceOf(a),
      licenseApplicationId: idOf(a._id),
      licenseId: idOf(a.licenseId) || idOf(l?._id),
      applicationNumber: text(a.applicationNumber),
      applicationType: type,
      applicationTypeName: APP_TYPE_NAMES[type] || "",
      status: text(a.status),
      statusLabel: APP_STATUSES.find((x) => x.key === a.status)?.label || text(a.status),
      cmdStatus, // approved | pending | rejected | '' (no CMD step)
      managerStatus, // ✅ NEW — approved | pending | rejected | '' (no Rental Manager step)
      lifecycle: life, // inProgress | completed | cancelled | rejected
      lifecycleLabel: LIFECYCLE_LABELS[life],
      createdBy: text(a.createdBy),
      createdByKey: uk,
      zone: text(a.hoardingBoundary?.zone),
      applicationAmount: r2(a.applicationAmount),
      ...amountsOf(a), // ✅ NEW — license / other / flag / total amount of the application
      appliedOn: dayKey(created),
      cmdApprovedAt: dayKey(toDate(a.cmdApprovedAt)),
      rejectReason: text(a.rejectReason) || text(a.lastRejectReason),
      daysSince: created ? Math.max(0, daysBetween(created, today)) : null,
      renewalApplication: type === 2 || type === 4,
      licenseNumber: text(l?.licenseNumber),
      validTill: dayKey(toDate(l?.licenseValidTill)),
      progressStatus: progress, // Not Uploaded | Zone | Police | Committee | Cancelled | '' (not reached)
      progressStatusLabel: PROGRESS_LABELS[progress] || progress,
      progressStatusAt: iso(toDate(a.applicationStatusAt)),
      pendingStart: iso(start),
      licensedOn: iso(end),
      pendingDays,
      pendingState, // completed | ongoing | ''
      dayWindow,
    };
  });

  // ── Other Amounts: demanded amount per person (main + additional requests; rejected / withdrawn left out) ──
  const persons = new Map(DEFAULT_PERSONS.map((p) => [p, { name: p, isDefault: true, total: 0, entries: 0, sites: new Set() }]));
  const monthEnd = f.end && f.end < today ? f.end : today;
  const amountMonths = new Map();
  for (let i = 11; i >= 0; i -= 1) {
    const k = monthKey(new Date(Date.UTC(monthEnd.getUTCFullYear(), monthEnd.getUTCMonth() - i, 1)));
    amountMonths.set(k, { key: k, total: 0, persons: {} });
  }
  const personRows = [];
  let grandTotal = 0;
  for (const o of oas) {
    const at = toDate(o.requestedAt) || toDate(o.cmdApprovedAt);
    const mk = at ? monthKey(at) : null;
    for (const p of Array.isArray(o.persons) ? o.persons : []) {
      const amount = num(p.amount);
      if (amount <= 0) continue;
      const key = personKey(p.name);
      if (!key) continue;
      if (!persons.has(key)) persons.set(key, { name: text(p.name), isDefault: false, total: 0, entries: 0, sites: new Set() });
      const ps = persons.get(key);
      ps.total += amount;
      ps.entries += 1;
      ps.sites.add(idOf(o.mediaDetailId));
      grandTotal += amount;
      const m = mk && amountMonths.get(mk);
      if (m) {
        m.total += amount;
        m.persons[ps.name] = r2((m.persons[ps.name] || 0) + amount);
      }
      personRows.push({
        ...faceOf(o),
        licenseApplicationId: idOf(o.licenseApplicationId),
        licenseId: idOf(o.licenseId),
        person: ps.name,
        amount: r2(amount),
        requestStatus: text(o.status),
        additional: !!o.parentRequestId,
        sequence: num(o.sequence),
        workStatus: text(o.workStatus),
        requestedBy: text(o.requestedBy),
        requestedOn: dayKey(at),
      });
    }
  }
  personRows.sort((a, b) => String(b.requestedOn || "").localeCompare(String(a.requestedOn || "")));

  // ── amount requests (CMD amount approvals + financial overview, in the period) ──
  const amountCmd = { approved: 0, pending: 0, rejected: 0 };
  const amountManager = { approved: 0, pending: 0, rejected: 0 }; // ✅ NEW
  const money = { requested: 0, approved: 0, paid: 0, awaitingIssue: 0, pendingCmd: 0, rejected: 0 };
  const amountRows = reqs.map((r) => {
    const cmdStatus = requestCmdStatus(r);
    if (cmdStatus) amountCmd[cmdStatus] += 1;
    const managerStatus = text(r.requestType) === "Existing" ? "" : managerOf(r); // ✅ NEW
    if (managerStatus) amountManager[managerStatus] += 1;
    const total = num(r.totalAmount);
    if (r.status !== "Rejected") money.requested += total;
    if (r.status === "Approved" || r.status === "Licensed") money.approved += total;
    if (r.status === "Licensed") money.paid += total;
    if (r.status === "Approved") money.awaitingIssue += total;
    if (r.status === "Pending") money.pendingCmd += total;
    if (r.status === "Rejected") money.rejected += total;
    const at = toDate(r.requestedAt || r.createdAt);
    const payment = r.status === "Licensed" ? "paid" : r.status === "Approved" ? "awaitingIssue" : r.status === "Pending" ? "pendingCmd" : r.status === "Rejected" ? "rejected" : "";
    return {
      ...faceOf(r),
      licenseApplicationId: idOf(r.licenseApplicationId),
      licenseId: idOf(r.licenseId),
      requestType: text(r.requestType),
      status: text(r.status),
      cmdStatus,
      managerStatus, // ✅ NEW
      payment, // paid | awaitingIssue | pendingCmd | rejected
      licenseAmount: r2(r.licenseAmount),
      otherAmount: r2(r.otherAmount),
      flagAmount: Number(r.flagAmountEnabled) === 1 ? r2(r.flagAmount) : 0,
      totalAmount: r2(total),
      requestedBy: text(r.requestedBy),
      requestedOn: dayKey(at),
      cmdApprovedAt: dayKey(toDate(r.cmdApprovedAt)),
      licensedOn: dayKey(toDate(r.licensedAt)),
      rejectReason: text(r.rejectReason) || text(r.lastRejectReason),
      daysSince: at ? Math.max(0, daysBetween(at, today)) : null,
    };
  });

  // ── last 12 months (ending at the period end): applications created / licenses issued ──
  const months = new Map();
  for (let i = 11; i >= 0; i -= 1) {
    const d = new Date(Date.UTC(monthEnd.getUTCFullYear(), monthEnd.getUTCMonth() - i, 1));
    months.set(monthKey(d), { key: monthKey(d), applications: 0, licenses: 0, renewals: 0 });
  }
  for (const a of appsAll) {
    const d = toDate(a.createdAt);
    const m = d && months.get(monthKey(d));
    if (m) m.applications += 1;
  }
  for (const l of lic) {
    for (const v of [l, ...(Array.isArray(l.licenseHistory) ? l.licenseHistory : [])]) {
      if (appFiltersOn && !appIds.has(idOf(v.licenseApplicationId))) continue;
      const d = toDate(v.issuedAt) || toDate(v.validFrom);
      const m = d && months.get(monthKey(d));
      if (!m) continue;
      m.licenses += 1;
      if (text(v.requestType) === "Renewal") m.renewals += 1;
    }
  }

  const totalApplications = applicationRows.length;
  const totalSites = sites.length;
  return {
    today: dayKey(today),
    expiringSoonDays: EXPIRING_SOON_DAYS,
    period: f.start ? { start: dayKey(f.start), end: dayKey(f.end) } : null,
    filterOptions,
    summary: {
      totalSites,
      sitesApplied,
      totalApplications,
      yetToApply,
      licensed,
      activeLicenses: licenseStatusCounts.active,
      expiringSoon: licenseStatusCounts.expiringSoon,
      expired: licenseStatusCounts.expired,
      renewalLicenses,
      renewalApplications,
      newApplications: typeCounts.get(1) || 0,
      ...lifecycle,
    },
    // ✅ Financial Overview (period): application fees, license amount requests by payment state, other amounts
    financial: {
      applicationFees: r2(applicationFees),
      requested: r2(money.requested),
      approved: r2(money.approved),
      paid: r2(money.paid),
      awaitingIssue: r2(money.awaitingIssue),
      pendingCmd: r2(money.pendingCmd),
      pending: r2(money.awaitingIssue + money.pendingCmd),
      rejected: r2(money.rejected),
      otherAmountsDemanded: r2(grandTotal),
    },
    // ✅ User-wise Overview (period): applications created by each user
    users: [...users.values()].sort((a, b) => b.created - a.created || a.name.localeCompare(b.name)),
    cmd: { application: appCmd, amount: amountCmd },
    manager: { application: appManager, amount: amountManager }, // ✅ NEW — Rental Manager approvals
    applicationStatus: DASH_APP_STATUSES.map((s) => ({ ...s, count: statusCounts.get(s.key), percent: pct(statusCounts.get(s.key), totalApplications) })),
    applicationTypes: [...typeCounts].map(([key, count]) => ({ key, label: APP_TYPE_NAMES[key], count, percent: pct(count, totalApplications) })),
    licenseStatus: Object.entries(licenseStatusCounts).map(([key, count]) => ({ key, label: LICENSE_STATUS_LABELS[key], count, percent: pct(count, totalSites) })),
    expiryBuckets: [...expiry.values()],
    monthly: [...months.values()],
    byCity: [...byCity.values()].sort((a, b) => b.sites - a.sites || a.city.localeCompare(b.city)),
    progressStatus: (() => {
      const tracked = [...progressCounts.values()].reduce((a, b) => a + b, 0);
      return APPLICATION_STATUSES.map((s) => ({ key: s, label: PROGRESS_LABELS[s] || s, count: progressCounts.get(s), percent: pct(progressCounts.get(s), tracked) }));
    })(),
    dayWindows: {
      buckets: [...windows.values()],
      totals: {
        total: [...windows.values()].reduce((a, w) => a + w.total, 0),
        completed: [...windows.values()].reduce((a, w) => a + w.completed, 0),
        ongoing: [...windows.values()].reduce((a, w) => a + w.ongoing, 0),
      },
      avgCompletedDays: completedDays.length ? r2(completedDays.reduce((a, b) => a + b, 0) / completedDays.length) : 0,
    },
    personAmounts: {
      grandTotal: r2(grandTotal),
      persons: [...persons.values()].map((p) => ({ name: p.name, isDefault: p.isDefault, total: r2(p.total), entries: p.entries, sites: p.sites.size, percent: pct(p.total, grandTotal) })),
      months: [...amountMonths.values()].map((m) => ({ ...m, total: r2(m.total) })),
      rows: personRows,
    },
    sites,
    applications: applicationRows,
    amountRequests: amountRows,
  };
};

/**
 * ✅ Request body → filters. Period: { period: "all" | "currentMonth" | "previousMonth" | "month" | "currentFy" | "fy" | "range",
 * month: "YYYY-MM", fy: 2026 (April 2026 - March 2027), fromDate / toDate: "YYYY-MM-DD" }. Dates are IST wall time like nowIST().
 * Returns { filters } or { error }.
 */
const parseDashboardFilters = (body = {}, today = new Date()) => {
  const pick = (v) => (typeof v === "string" && v.trim() && !/^all\b/i.test(v.trim()) ? v.trim() : undefined);
  const dayOf = (s) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || "").trim());
    if (!m) return null;
    const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    return Number.isNaN(d.getTime()) ? null : d;
  };
  const endOfDay = (d) => new Date(d.getTime() + MS_DAY - 1);
  const monthRange = (y, m) => ({ start: new Date(Date.UTC(y, m, 1)), end: new Date(Date.UTC(y, m + 1, 1) - 1) });
  const fyRange = (y) => ({ start: new Date(Date.UTC(y, 3, 1)), end: new Date(Date.UTC(y + 1, 3, 1) - 1) });

  let range = null;
  const period = String(body.period || "all");
  if (period === "currentMonth") range = monthRange(today.getUTCFullYear(), today.getUTCMonth());
  else if (period === "previousMonth") range = monthRange(today.getUTCFullYear(), today.getUTCMonth() - 1);
  else if (period === "month") {
    const m = /^(\d{4})-(\d{2})$/.exec(String(body.month || ""));
    if (!m) return { error: "month must be YYYY-MM" };
    range = monthRange(Number(m[1]), Number(m[2]) - 1);
  } else if (period === "currentFy") range = fyRange(fyOf(today));
  else if (period === "fy") {
    const y = Number(body.fy);
    if (!Number.isInteger(y) || y < 2000 || y > 2100) return { error: "fy must be the start year, e.g. 2026" };
    range = fyRange(y);
  } else if (period === "range") {
    const from = dayOf(body.fromDate);
    const to = dayOf(body.toDate);
    if (!from || !to) return { error: "fromDate and toDate are required (YYYY-MM-DD)" };
    if (to < from) return { error: "toDate must be on or after fromDate" };
    range = { start: from, end: endOfDay(to) };
  } else if (period !== "all") return { error: "Unknown period" };

  const type = Number(body.applicationType);
  return {
    filters: {
      ...(range || {}),
      period,
      city: pick(body.city),
      state: pick(body.state),
      mediaType: pick(body.mediaType),
      zone: pick(body.zone),
      userId: pick(body.userId),
      applicationStatus: pick(body.applicationStatus),
      progressStatus: pick(body.progressStatus),
      applicationType: Number.isInteger(type) && APP_TYPE_NAMES[type] ? type : undefined,
    },
  };
};

module.exports = { computeLicenseDashboard, parseDashboardFilters, APP_STATUSES, APP_TYPE_NAMES };
