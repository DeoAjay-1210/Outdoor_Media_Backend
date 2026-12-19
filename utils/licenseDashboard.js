// ─────────────────────────────────────────────────────────────
// ✅ NEW — License Dashboard (Dashboard → "License" tab). Read-only, pure.
// Inputs are lean documents; nothing here writes to the DB.
//
// Sites            = every face of MediaOnboarding.mediaDetails.
// Applications     = every LicenseApplication (rejected included, so CMD "not approved" can be shown).
// Amount requests  = every LicenseAmountRequest (rejected included).
// Expiring soon    = license valid till today … today + 60 days (same rule as licenseStatusSync).
// Yet to apply     = a site with no license application and no license.
// Renewal license  = a license renewed at least once (renewalCount > 0 or its current version is a Renewal).
// Renewal apps     = applications of type 2 (Renewal) or 4 (Renewal Application).
// ─────────────────────────────────────────────────────────────
const { licenseStatusOf, EXPIRING_SOON_DAYS } = require("./licenseStatusSync");
const { APPLICATION_STATUSES, applicationStatusOf } = require("./licenseApplicationStatus"); // ✅ NEW

// ✅ NEW — Application Status (Not Uploaded → Zone → Police → Committee / Cancelled)
const PROGRESS_LABELS = { "Not Uploaded": "Status Not Updated" };
// ✅ NEW — days from "Not Uploaded" (start) to the license date (end); ongoing = up to today
const DAY_WINDOWS = [
  { key: "d0_10", label: "0 - 10 days", max: 10 },
  { key: "d11_20", label: "11 - 20 days", max: 20 },
  { key: "d21_30", label: "21 - 30 days", max: 30 },
  { key: "d30plus", label: "Above 30 days", max: Infinity },
];
const dayWindowOf = (days) => DAY_WINDOWS.find((w) => days <= w.max).key;
// ✅ NEW — default Other Amount persons, in this order; persons added in the license step follow
const DEFAULT_PERSONS = ["AE", "AEE", "EE", "ZO", "RI", "AC", "DC", "ADDITIONAL"];
const personKey = (name) => text(name).toUpperCase();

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

const APP_TYPE_NAMES = { 1: "New", 2: "Renewal", 3: "Existing", 4: "Renewal Application" };
const APP_STATUSES = [
  { key: "Pending", label: "Waiting for CMD Approval" },
  { key: "Approved", label: "CMD Approved - Receipt Pending" },
  { key: "Receipt Uploaded", label: "Receipt Uploaded" },
  { key: "Saved", label: "Saved (Renewal)" },
  { key: "Existing", label: "Existing" },
  { key: "Rejected", label: "Rejected by CMD" },
];
const LICENSE_STATUS_KEYS = { 1: "active", 2: "expiringSoon", 3: "expired" };
const LICENSE_STATUS_LABELS = { active: "Active", expiringSoon: "Expiring Soon", expired: "Expired", noLicense: "No License" };
const EXPIRY_BUCKETS = [
  { key: "expired", label: "Expired" },
  { key: "within30", label: "0 - 30 days" },
  { key: "within60", label: "31 - 60 days" },
  { key: "within90", label: "61 - 90 days" },
  { key: "beyond90", label: "Above 90 days" },
];

/** CMD view of an application: only New (1) and Renewal Application (4) go through CMD approval. */
const appCmdStatus = (a) => {
  const type = num(a.applicationType) || 1;
  if (type !== 1 && type !== 4) return "";
  if (a.status === "Rejected") return "rejected";
  if (a.status === "Pending") return "pending";
  if (a.status === "Approved" || a.status === "Receipt Uploaded" || a.cmdApprovedAt) return "approved";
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

/**
 * @param {{ media: object[], licenses: object[], applications: object[], requests: object[] }} input
 * @param {{ city?: string, mediaType?: string }} f
 */
const computeLicenseDashboard = ({ media, licenses, applications, requests, otherAmounts = [] }, f = {}, today = new Date()) => {
  // ── faces ──
  const faces = new Map();
  for (const doc of media || []) {
    for (const fc of Array.isArray(doc.mediaDetails) ? doc.mediaDetails : []) {
      if (!fc || !fc._id) continue;
      const face = faceInfo(doc, fc);
      if (f.city && face.city !== f.city) continue;
      if (f.mediaType && face.mediaType !== f.mediaType) continue;
      faces.set(face.mediaDetailId, face);
    }
  }
  const filtered = !!(f.city || f.mediaType);
  const keep = (doc) => !filtered || faces.has(idOf(doc.mediaDetailId));
  const faceOf = (doc) => faces.get(idOf(doc.mediaDetailId)) || fallbackFace(doc);

  const lic = (licenses || []).filter(keep);
  const apps = (applications || []).filter(keep).sort(byNewest);
  const reqs = (requests || []).filter(keep).sort(byNewest);

  const licenseByFace = new Map(lic.map((l) => [idOf(l.mediaDetailId), l]));
  const appsByFace = new Map();
  for (const a of apps) {
    const k = idOf(a.mediaDetailId);
    if (!appsByFace.has(k)) appsByFace.set(k, []);
    appsByFace.get(k).push(a); // newest first
  }
  const openRenewal = new Set([
    ...apps.filter((a) => [2, 4].includes(num(a.applicationType)) && ["Pending", "Approved", "Receipt Uploaded", "Saved"].includes(a.status)).map((a) => idOf(a.mediaDetailId)),
    ...reqs.filter((r) => r.requestType === "Renewal" && (r.status === "Pending" || r.status === "Approved")).map((r) => idOf(r.mediaDetailId)),
  ]);

  // ── sites (one row per face) ──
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

  // ── ✅ license date of every application (end of the pending-days window) ──
  const licensedOn = new Map();
  for (const r of reqs) {
    const at = toDate(r.licensedAt);
    const k = idOf(r.licenseApplicationId);
    if (r.status === "Licensed" && at && k && !licensedOn.has(k)) licensedOn.set(k, at);
  }
  for (const l of lic) {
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

  // ── applications (one row per application) ──
  const statusCounts = new Map(APP_STATUSES.map((s) => [s.key, 0]));
  const typeCounts = new Map(Object.keys(APP_TYPE_NAMES).map((k) => [Number(k), 0]));
  const appCmd = { approved: 0, pending: 0, rejected: 0 };
  let renewalApplications = 0;
  const applicationRows = apps.map((a) => {
    const type = num(a.applicationType) || 1;
    const cmdStatus = appCmdStatus(a);
    if (statusCounts.has(a.status)) statusCounts.set(a.status, statusCounts.get(a.status) + 1);
    typeCounts.set(type, (typeCounts.get(type) || 0) + 1);
    if (cmdStatus) appCmd[cmdStatus] += 1;
    if (type === 2 || type === 4) renewalApplications += 1;
    const created = toDate(a.createdAt);
    const l = licenseByFace.get(idOf(a.mediaDetailId));
    // ✅ NEW — Application Status + pending-days window
    const progress = applicationStatusOf(a);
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
      applicationAmount: r2(a.applicationAmount),
      appliedOn: dayKey(created),
      cmdApprovedAt: dayKey(toDate(a.cmdApprovedAt)),
      rejectReason: text(a.rejectReason) || text(a.lastRejectReason),
      daysSince: created ? Math.max(0, daysBetween(created, today)) : null,
      renewalApplication: type === 2 || type === 4,
      licenseNumber: text(l?.licenseNumber),
      validTill: dayKey(toDate(l?.licenseValidTill)),
      progressStatus: progress, // Not Uploaded | Zone | Police | Committee | Cancelled | '' (not reached)
      progressStatusLabel: PROGRESS_LABELS[progress] || progress,
      progressStatusAt: toDate(a.applicationStatusAt) ? toDate(a.applicationStatusAt).toISOString() : null,
      pendingStart: start ? start.toISOString() : null,
      licensedOn: end ? end.toISOString() : null,
      pendingDays,
      pendingState, // completed | ongoing | ''
      dayWindow,
    };
  });

  // ── ✅ Other Amounts: demanded amount per person (main + additional requests; rejected / withdrawn left out) ──
  const oas = (otherAmounts || []).filter(keep);
  const persons = new Map(DEFAULT_PERSONS.map((p) => [p, { name: p, isDefault: true, total: 0, entries: 0, sites: new Set() }]));
  const amountMonths = new Map();
  for (let i = 11; i >= 0; i -= 1) {
    const k = monthKey(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - i, 1)));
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
        requestedOn: dayKey(at),
      });
    }
  }
  personRows.sort((a, b) => String(b.requestedOn || "").localeCompare(String(a.requestedOn || "")));

  // ── amount requests (CMD amount approvals) ──
  const amountCmd = { approved: 0, pending: 0, rejected: 0 };
  const amountRows = reqs.map((r) => {
    const cmdStatus = requestCmdStatus(r);
    if (cmdStatus) amountCmd[cmdStatus] += 1;
    const at = toDate(r.requestedAt || r.createdAt);
    return {
      ...faceOf(r),
      licenseApplicationId: idOf(r.licenseApplicationId),
      licenseId: idOf(r.licenseId),
      requestType: text(r.requestType),
      status: text(r.status),
      cmdStatus,
      totalAmount: r2(r.totalAmount),
      requestedOn: dayKey(at),
      cmdApprovedAt: dayKey(toDate(r.cmdApprovedAt)),
      rejectReason: text(r.rejectReason) || text(r.lastRejectReason),
      daysSince: at ? Math.max(0, daysBetween(at, today)) : null,
    };
  });

  // ── last 12 months: applications created / licenses issued ──
  const months = new Map();
  for (let i = 11; i >= 0; i -= 1) {
    const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - i, 1));
    months.set(monthKey(d), { key: monthKey(d), applications: 0, licenses: 0, renewals: 0 });
  }
  for (const a of apps) {
    const d = toDate(a.createdAt);
    const m = d && months.get(monthKey(d));
    if (m) m.applications += 1;
  }
  for (const l of lic) {
    for (const v of [l, ...(Array.isArray(l.licenseHistory) ? l.licenseHistory : [])]) {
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
    },
    cmd: { application: appCmd, amount: amountCmd },
    applicationStatus: APP_STATUSES.map((s) => ({ ...s, count: statusCounts.get(s.key), percent: pct(statusCounts.get(s.key), totalApplications) })),
    applicationTypes: [...typeCounts].map(([key, count]) => ({ key, label: APP_TYPE_NAMES[key], count, percent: pct(count, totalApplications) })),
    licenseStatus: Object.entries(licenseStatusCounts).map(([key, count]) => ({ key, label: LICENSE_STATUS_LABELS[key], count, percent: pct(count, totalSites) })),
    expiryBuckets: [...expiry.values()],
    monthly: [...months.values()],
    byCity: [...byCity.values()].sort((a, b) => b.sites - a.sites || a.city.localeCompare(b.city)),
    // ✅ NEW — Application Status (Status Not Updated / Zone / Police / Committee / Cancelled)
    progressStatus: (() => {
      const tracked = [...progressCounts.values()].reduce((a, b) => a + b, 0);
      return APPLICATION_STATUSES.map((s) => ({ key: s, label: PROGRESS_LABELS[s] || s, count: progressCounts.get(s), percent: pct(progressCounts.get(s), tracked) }));
    })(),
    // ✅ NEW — days from "Not Uploaded" to the license date (ongoing: up to today)
    dayWindows: {
      buckets: [...windows.values()],
      totals: {
        total: [...windows.values()].reduce((a, w) => a + w.total, 0),
        completed: [...windows.values()].reduce((a, w) => a + w.completed, 0),
        ongoing: [...windows.values()].reduce((a, w) => a + w.ongoing, 0),
      },
      avgCompletedDays: completedDays.length ? r2(completedDays.reduce((a, b) => a + b, 0) / completedDays.length) : 0,
    },
    // ✅ NEW — Other Amounts demanded per person (total + last 12 months)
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

module.exports = { computeLicenseDashboard, APP_STATUSES, APP_TYPE_NAMES };
