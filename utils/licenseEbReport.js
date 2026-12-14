// ─────────────────────────────────────────────────────────────
// ✅ NEW — Report Analytics: License report and EB report (read-only, pure).
// Inputs are lean documents; nothing here writes to the DB.
// Faces come from MediaOnboarding.mediaDetails (sites active / inactive / all, city and media type filters are per face).
// Rejected records are left out everywhere (no reject flow in these reports).
// ─────────────────────────────────────────────────────────────
const { licenseStatusOf, LICENSE_STATUS_NAMES } = require("./licenseStatusSync");

const MS_DAY = 86400000;
const pad = (n) => String(n).padStart(2, "0");
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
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
const inRange = (d, f) => !!d && d >= f.start && d <= f.end;

/** zero-filled month buckets of the period */
const monthBuckets = (f, make) => {
  const out = new Map();
  let y = f.start.getUTCFullYear();
  let m = f.start.getUTCMonth();
  const ey = f.end.getUTCFullYear();
  const em = f.end.getUTCMonth();
  while (y < ey || (y === ey && m <= em)) {
    out.set(`${y}-${pad(m + 1)}`, make());
    m += 1;
    if (m > 11) { m = 0; y += 1; }
  }
  return out;
};

const reportFilters = (f) => ({
  source: f.source || "rentalMaster", // echoed: the app checks it like every report-analytics section
  siteStatus: f.siteStatus || "all",
  fy: f.fy ?? null,
  startDate: dayKey(f.start),
  endDate: dayKey(f.end),
  mediaType: f.mediaType || null,
  city: f.city || null,
});

/**
 * Faces of the media documents: mediaDetailId → { mediaId, mediaCode, mediaName, mediaType, city, active }.
 * `selected` = the faces passing the city / media type filter.
 */
const faceIndex = (mediaDocs, f) => {
  const all = new Map();
  for (const doc of mediaDocs || []) {
    for (const fc of Array.isArray(doc.mediaDetails) ? doc.mediaDetails : []) {
      if (!fc || !fc._id) continue;
      all.set(idOf(fc._id), {
        mediaDetailId: idOf(fc._id),
        mediaId: idOf(doc._id),
        mediaCode: text(fc.mediaCode),
        mediaName: text(fc.mediaName),
        mediaType: text(fc.mediaType).replace(/\s+/g, " "),
        city: text(fc.city),
        active: num(fc.status) === 1,
        // ✅ NEW — only the Combined Sites popup reads these (faceRow leaves them out)
        location: text(fc.location),
        state: text(fc.state),
        width: num(fc.width),
        height: num(fc.height),
        totalSqFt: num(fc.totalSqFt) || num(fc.width) * num(fc.height),
        frontView: text(fc.frontView?.filePath),
      });
    }
  }
  const status = f.siteStatus || "all";
  const matches = (face) =>
    (status === "all" || face.active === (status === "active")) && (!f.city || face.city === f.city) && (!f.mediaType || face.mediaType === f.mediaType);
  const selected = new Map([...all].filter(([, face]) => matches(face)));
  return { all, selected };
};

const faceRow = (face, fallback = {}) => ({
  mediaId: face?.mediaId || idOf(fallback.mediaId),
  mediaDetailId: face?.mediaDetailId || idOf(fallback.mediaDetailId),
  mediaType: face?.mediaType || "",
  mediaCode: face?.mediaCode || text(fallback.mediaCode),
  mediaName: face?.mediaName || text(fallback.mediaName),
  city: face?.city || text(fallback.city),
});

const sortByAmount = (a, b) => b.amount - a.amount || String(a.city || a.mediaName).localeCompare(String(b.city || b.mediaName));

// ═════════════════════════════════════════════════════════════
// LICENSE REPORT
// ═════════════════════════════════════════════════════════════
const EXPIRY_WINDOWS = [30, 60, 90];
const LICENSE_STAGES = [
  { key: "applicationCmd", label: "Application - Waiting for CMD Approval" },
  { key: "receiptPending", label: "Application Approved - Receipt Pending" },
  { key: "amountRequestPending", label: "Receipt Uploaded - Amount Request Pending" },
  { key: "renewalAmountPending", label: "Renewal Application - Amount Request Pending" },
  { key: "amountCmd", label: "Amount - Waiting for CMD Approval" },
  { key: "toIssue", label: "Amount Approved - License to Issue" },
];

/**
 * @param {{ media: object[], licenses: object[], applications: object[], requests: object[] }} input
 * @param {{ start: Date, end: Date, fy?: number, city?: string, mediaType?: string }} f
 */
const computeLicenseReport = ({ media, licenses, applications, requests }, f, today = new Date()) => {
  const { selected } = faceIndex(media, f);
  const pick = (doc) => selected.get(idOf(doc.mediaDetailId));
  const lic = (licenses || []).filter(pick);
  const apps = (applications || []).filter(pick);
  const reqs = (requests || []).filter(pick);

  // ── coverage (selected faces) ──
  const licenseByFace = new Map(lic.map((l) => [idOf(l.mediaDetailId), l]));
  const openReq = (r) => r.status === "Pending" || r.status === "Approved";
  const inProgressFaces = new Set([
    ...apps.filter((a) => ["Pending", "Approved", "Receipt Uploaded", "Saved"].includes(a.status)).map((a) => idOf(a.mediaDetailId)),
    ...reqs.filter(openReq).map((r) => idOf(r.mediaDetailId)),
  ]);
  const coverage = { totalFaces: 0, active: 0, expiringSoon: 0, expired: 0, inProgress: 0, noLicense: 0, rows: [] };
  for (const face of selected.values()) {
    coverage.totalFaces += 1;
    const l = licenseByFace.get(face.mediaDetailId);
    const s = l ? licenseStatusOf(l.licenseValidTill, today) : null;
    const category = s === 1 ? "active" : s === 2 ? "expiringSoon" : s === 3 ? "expired" : inProgressFaces.has(face.mediaDetailId) ? "inProgress" : "noLicense";
    coverage[category] += 1;
    const till = toDate(l?.licenseValidTill);
    coverage.rows.push({ ...faceRow(face), category, licenseNumber: text(l?.licenseNumber), validTill: dayKey(till), daysLeft: till ? daysBetween(today, till) : null });
  }
  coverage.rows.sort((a, b) => a.mediaName.localeCompare(b.mediaName));

  // ── expiry tracker (expired + next 90 days) ──
  const renewalOpen = new Set(reqs.filter((r) => openReq(r) && r.requestType === "Renewal").map((r) => idOf(r.licenseId || r.mediaDetailId)));
  const renewalFace = new Set(reqs.filter((r) => openReq(r) && r.requestType === "Renewal").map((r) => idOf(r.mediaDetailId)));
  const expiry = { expired: 0, within30: 0, within60: 0, within90: 0, rows: [] };
  for (const l of lic) {
    const face = pick(l);
    const till = toDate(l.licenseValidTill);
    if (!till) continue;
    const daysLeft = daysBetween(today, till);
    if (daysLeft > EXPIRY_WINDOWS[2]) continue;
    const bucket = daysLeft < 0 ? "expired" : daysLeft <= 30 ? "within30" : daysLeft <= 60 ? "within60" : "within90";
    expiry[bucket] += 1;
    expiry.rows.push({
      bucket,
      ...faceRow(face, l),
      licenseNumber: text(l.licenseNumber),
      validTill: dayKey(till),
      daysLeft,
      status: LICENSE_STATUS_NAMES[licenseStatusOf(till, today)] || "",
      renewalInProgress: renewalOpen.has(idOf(l._id)) || renewalFace.has(idOf(l.mediaDetailId)),
      totalAmount: r2(l.totalAmount),
    });
  }
  expiry.rows.sort((a, b) => a.daysLeft - b.daysLeft || a.mediaName.localeCompare(b.mediaName));

  // ── pipeline (current, no rejected) ──
  const stages = new Map(LICENSE_STAGES.map((s) => [s.key, { ...s, count: 0, amount: 0 }]));
  const pipelineRows = [];
  const add = (key, doc, amount, since, extra = {}) => {
    const st = stages.get(key);
    st.count += 1;
    st.amount = r2(st.amount + num(amount));
    const at = toDate(since);
    pipelineRows.push({ stage: key, stageLabel: st.label, ...faceRow(pick(doc), doc), amount: r2(amount), since: dayKey(at), daysWaiting: at ? Math.max(0, daysBetween(at, today)) : null, ...extra });
  };
  const hasRequest = new Set(reqs.filter((r) => r.status !== "Rejected").map((r) => idOf(r.licenseApplicationId)));
  for (const a of apps) {
    const ref = { applicationNumber: text(a.applicationNumber) };
    if (a.status === "Pending") add("applicationCmd", a, a.applicationAmount, a.updatedAt || a.createdAt, ref);
    else if (a.status === "Approved") add("receiptPending", a, a.applicationAmount, a.cmdApprovedAt || a.updatedAt, ref);
    else if (a.status === "Receipt Uploaded" && !hasRequest.has(idOf(a._id))) add("amountRequestPending", a, a.applicationAmount, a.receipt?.uploadedAt || a.updatedAt, ref);
    else if (a.status === "Saved" && !hasRequest.has(idOf(a._id))) add("renewalAmountPending", a, a.applicationAmount, a.createdAt, ref);
  }
  for (const r of reqs) {
    const extra = { requestType: r.requestType };
    if (r.status === "Pending") add("amountCmd", r, r.totalAmount, r.updatedAt || r.requestedAt, extra);
    else if (r.status === "Approved") add("toIssue", r, r.totalAmount, r.cmdApprovedAt || r.updatedAt, extra);
  }
  pipelineRows.sort((a, b) => (b.daysWaiting ?? -1) - (a.daysWaiting ?? -1));

  // ── license cost: licenses (current + history) whose validity starts in the period ──
  const buckets = monthBuckets(f, () => ({ licenses: 0, amount: 0, licenseAmount: 0, otherAmount: 0, flagAmount: 0 }));
  const byCity = new Map();
  const cost = { licenses: 0, first: 0, renewal: 0, existing: 0, licenseAmount: 0, otherAmount: 0, flagAmount: 0, totalAmount: 0 };
  const costRows = [];
  for (const l of lic) {
    const face = pick(l);
    for (const v of [l, ...(Array.isArray(l.licenseHistory) ? l.licenseHistory : [])]) {
      const from = toDate(v.validFrom) || toDate(v.issuedAt);
      if (!inRange(from, f)) continue;
      const amount = num(v.totalAmount);
      cost.licenses += 1;
      if (v.requestType === "Renewal") cost.renewal += 1;
      else if (v.requestType === "Existing") cost.existing += 1;
      else cost.first += 1;
      cost.licenseAmount += num(v.licenseAmount);
      cost.otherAmount += num(v.otherAmount);
      cost.flagAmount += Number(v.flagAmountEnabled) === 1 ? num(v.flagAmount) : 0;
      cost.totalAmount += amount;
      const b = buckets.get(monthKey(from));
      if (b) {
        b.licenses += 1;
        b.amount += amount;
        // ✅ NEW — split of the month (stacked bar)
        b.licenseAmount += num(v.licenseAmount);
        b.otherAmount += num(v.otherAmount);
        b.flagAmount += Number(v.flagAmountEnabled) === 1 ? num(v.flagAmount) : 0;
      }
      const city = face.city || text(l.city) || "Unspecified";
      const c = byCity.get(city) || { city, licenses: 0, amount: 0 };
      c.licenses += 1;
      c.amount += amount;
      byCity.set(city, c);
      costRows.push({
        ...faceRow(face, l),
        licenseNumber: text(v.licenseNumber),
        requestType: text(v.requestType) || "First",
        paymentType: text(v.paymentType),
        validFrom: dayKey(toDate(v.validFrom)),
        validTill: dayKey(toDate(v.licenseValidTill)),
        licenseAmount: r2(v.licenseAmount),
        otherAmount: r2(v.otherAmount),
        flagAmount: Number(v.flagAmountEnabled) === 1 ? r2(v.flagAmount) : 0,
        totalAmount: r2(amount),
      });
    }
  }
  for (const k of ["licenseAmount", "otherAmount", "flagAmount", "totalAmount"]) cost[k] = r2(cost[k]);
  costRows.sort((a, b) => String(a.validFrom).localeCompare(String(b.validFrom)) || a.mediaName.localeCompare(b.mediaName));

  return {
    filters: reportFilters(f),
    today: dayKey(today),
    coverage,
    expiry,
    pipeline: { stages: [...stages.values()], rows: pipelineRows },
    cost: {
      summary: cost,
      buckets: [...buckets].map(([key, v]) => ({ key, licenses: v.licenses, amount: r2(v.amount), licenseAmount: r2(v.licenseAmount), otherAmount: r2(v.otherAmount), flagAmount: r2(v.flagAmount) })),
      byCity: [...byCity.values()].map((c) => ({ ...c, amount: r2(c.amount) })).sort(sortByAmount),
      rows: costRows,
    },
  };
};

// ═════════════════════════════════════════════════════════════
// EB REPORT
// ═════════════════════════════════════════════════════════════
const MISSING_BILL_DAYS = 35; // an active line without a bill for this many days
const TOP_SITES = 10;
const EB_STAGES = {
  1: "Application - Waiting for CMD Approval",
  2: "Application Approved - Receipt Pending",
  3: "Receipt Uploaded - Advance Request Pending",
  4: "Advance - Waiting for CMD Approval",
  5: "Advance Approved - Balance Request Pending",
  6: "Balance - Waiting for CMD Approval",
  7: "Balance Approved - Connection Details Pending",
};
const COUNTED_BILL = ["Pending", "Approved", "Existing"]; // rejected bills are left out
// ✅ NEW — Existing EB lines (entered directly, Active): grouped by what was recorded with them
const EB_EXISTING_GROUPS = {
  both: "Advance + Balance",
  advance: "Advance Only",
  balance: "Balance Only",
  none: "No Advance / Balance",
};

/** the line's current stage (1-8) and when it reached it; rejected blocks → null (left out) */
const ebStageOf = (d) => {
  if (d.lineStatus === "Active") return { type: 8, since: d.connection?.activatedAt };
  const b = d.balanceRequest;
  if (b?.status) return b.status === "Rejected" ? null : b.status === "Approved" ? { type: 7, since: b.approvedAt } : { type: 6, since: b.updatedAt || b.requestedAt };
  const a = d.advanceRequest;
  if (a?.status) return a.status === "Rejected" ? null : a.status === "Approved" ? { type: 5, since: a.approvedAt } : { type: 4, since: a.updatedAt || a.requestedAt };
  if (d.receipt?.uploadedAt) return { type: 3, since: d.receipt.uploadedAt };
  const app = d.application || {};
  if (app.status === "Rejected") return null;
  if (app.status === "Approved") return { type: 2, since: app.approvedAt };
  return { type: 1, since: app.updatedAt || app.createdAt || d.createdAt };
};

const lineCodes = (d) => [...new Set((d.faces || []).map((fc) => text(fc.mediaCode)).filter(Boolean))];
// ✅ NEW — one face of a combined site, for the Combined Sites popup (+ location / state / size / front view)
const siteInfo = (x) => ({ ...faceRow(x), location: x.location, state: x.state, width: x.width, height: x.height, totalSqFt: x.totalSqFt, frontView: x.frontView });

const lineRow = (d, faces) => {
  const first = faces[0] || {};
  const combined = faces.length > 1; // ✅ NEW — a line feeding two or more sites: "Combined Sites (N)" + its sites
  return {
    ebLineId: idOf(d._id),
    mediaId: idOf(d.mediaId),
    mediaName: combined ? `Combined Sites (${faces.length})` : text(d.mediaName) || first.mediaName || text(d.faces?.[0]?.mediaName),
    ...(combined ? { sites: faces.map(siteInfo) } : {}),
    mediaCodes: lineCodes(d).length ? lineCodes(d) : faces.map((x) => x.mediaCode).filter(Boolean),
    city: first.city || text(d.city),
    serviceConnectionNumber: text(d.connection?.serviceConnectionNumber),
  };
};

/**
 * @param {{ media: object[], lines: object[] }} input
 * @param {{ start: Date, end: Date, fy?: number, city?: string, mediaType?: string }} f
 */
const computeEbReport = ({ media, lines }, f, today = new Date()) => {
  const { selected } = faceIndex(media, f);
  const lineFaces = (d) => (d.mediaDetailIds || []).map((id) => selected.get(idOf(id))).filter(Boolean);
  const picked = (lines || []).map((d) => ({ d, faces: lineFaces(d) })).filter((x) => x.faces.length);

  // ── coverage (selected faces) ──
  const activeFaces = new Map(); // face → its active lines' service connection numbers
  const progressFaces = new Set();
  // ✅ NEW — the line that decides a face's category (its first active line, else its first in-progress line)
  const activeLineOf = new Map();
  const progressLineOf = new Map();
  for (const { d, faces } of picked) {
    for (const face of faces) {
      if (d.lineStatus !== "Active") {
        progressFaces.add(face.mediaDetailId);
        if (!progressLineOf.has(face.mediaDetailId)) progressLineOf.set(face.mediaDetailId, idOf(d._id));
        continue;
      }
      const scs = activeFaces.get(face.mediaDetailId) || [];
      if (text(d.connection?.serviceConnectionNumber)) scs.push(text(d.connection.serviceConnectionNumber));
      activeFaces.set(face.mediaDetailId, scs);
      if (!activeLineOf.has(face.mediaDetailId)) activeLineOf.set(face.mediaDetailId, idOf(d._id));
    }
  }
  // ✅ CHANGED — the faces of ONE EB line are ONE site ("Combined Sites (N)"): one row, counted once.
  // Faces without a line stay one site each (as before).
  const groups = new Map(); // key → { category, faces }
  for (const face of selected.values()) {
    const id = face.mediaDetailId;
    const category = activeFaces.has(id) ? "withEb" : progressFaces.has(id) ? "inProgress" : "noEb";
    const key = category === "withEb" ? `line:${activeLineOf.get(id)}` : category === "inProgress" ? `line:${progressLineOf.get(id)}` : `face:${id}`;
    if (!groups.has(key)) groups.set(key, { category, faces: [] });
    groups.get(key).faces.push(face);
  }
  const uniq = (vals) => [...new Set(vals.filter(Boolean))];
  const coverage = { totalFaces: 0, withEb: 0, inProgress: 0, noEb: 0, rows: [] };
  for (const { category, faces } of groups.values()) {
    coverage.totalFaces += 1; // sites (a combined site counts once)
    coverage[category] += 1;
    const first = faces[0];
    const scs = uniq(faces.flatMap((x) => activeFaces.get(x.mediaDetailId) || []));
    if (faces.length === 1) {
      coverage.rows.push({ ...faceRow(first), category, serviceConnectionNumbers: scs });
      continue;
    }
    coverage.rows.push({
      ...faceRow(first),
      mediaCode: faces.map((x) => x.mediaCode).filter(Boolean).join(", "),
      mediaName: `Combined Sites (${faces.length})`,
      mediaType: uniq(faces.map((x) => x.mediaType)).join(", "),
      city: uniq(faces.map((x) => x.city)).join(", "),
      category,
      serviceConnectionNumbers: scs,
      // the faces of the combined site (+ location / state / size / front view for the popup)
      sites: faces.map(siteInfo),
    });
  }
  coverage.rows.sort((a, b) => a.mediaName.localeCompare(b.mediaName));
  const lineCounts = {
    total: picked.length,
    active: picked.filter((x) => x.d.lineStatus === "Active").length,
    inProgress: picked.filter((x) => x.d.lineStatus !== "Active").length,
    existing: picked.filter((x) => Number(x.d.entryType) === 2).length,
    rows: picked
      .map(({ d, faces }) => ({
        ...lineRow(d, faces),
        lineStatus: d.lineStatus || "In Progress",
        entryType: Number(d.entryType) === 2 ? "Existing" : "New",
        activatedAt: dayKey(toDate(d.connection?.activatedAt)),
        bills: (d.bills || []).filter((b) => COUNTED_BILL.includes(b.status)).length,
      }))
      .sort((a, b) => a.mediaName.localeCompare(b.mediaName)),
  };

  // ── bills in the period (by bill to-date), rejected left out ──
  const card = () => ({ bills: 0, amount: 0, units: 0 });
  const cards = { total: card(), approved: card(), pendingManager: card(), pendingCmd: card() };
  const addTo = (c, b) => { c.bills += 1; c.amount += num(b.amount); c.units += num(b.units); };
  const buckets = monthBuckets(f, () => ({ ...card(), approvedAmount: 0, pendingManagerAmount: 0, pendingCmdAmount: 0 }));
  const byCity = new Map();
  const bySite = new Map();
  const billRows = [];
  for (const { d, faces } of picked) {
    const row = lineRow(d, faces);
    for (const b of d.bills || []) {
      if (!COUNTED_BILL.includes(b.status)) continue;
      const to = toDate(b.billToDate);
      if (!inRange(to, f)) continue;
      addTo(cards.total, b);
      const category = b.status === "Pending" ? (Number(b.approvalRole) === 3 ? "pendingCmd" : "pendingManager") : "approved";
      addTo(cards[category], b);
      billRows.push({
        ...row,
        ebBillId: idOf(b._id),
        category,
        status: b.status,
        approver: Number(b.approvalRole) === 3 ? "CMD" : "Rental Manager",
        billFromDate: dayKey(toDate(b.billFromDate)),
        billToDate: dayKey(to),
        units: r2(b.units),
        amount: r2(b.amount),
      });
      const bk = buckets.get(monthKey(to));
      if (bk) {
        addTo(bk, b);
        bk[`${category}Amount`] += num(b.amount); // ✅ NEW — approved / pending split (stacked bar)
      }
      const city = row.city || "Unspecified";
      const c = byCity.get(city) || { city, lines: new Set(), ...card() };
      c.lines.add(row.ebLineId);
      addTo(c, b);
      byCity.set(city, c);
      const s = bySite.get(row.ebLineId) || { ...row, ...card() };
      addTo(s, b);
      bySite.set(row.ebLineId, s);
    }
  }
  const money = (c) => ({ ...c, amount: r2(c.amount), units: r2(c.units) });
  const perUnit = (c) => (c.units > 0 ? r2(c.amount / c.units) : 0);
  const sites = [...bySite.values()].map((s) => ({ ...money(s), perUnit: perUnit(s) })).sort(sortByAmount);

  // ── active lines without a recent bill ──
  const missing = [];
  for (const { d, faces } of picked) {
    if (d.lineStatus !== "Active") continue;
    const billed = (d.bills || []).filter((b) => COUNTED_BILL.includes(b.status)).map((b) => toDate(b.billToDate)).filter(Boolean);
    const lastBillTo = billed.length ? new Date(Math.max(...billed.map((x) => x.getTime()))) : null;
    const from = lastBillTo || toDate(d.connection?.activatedAt) || toDate(d.createdAt);
    if (!from) continue;
    const daysSince = daysBetween(from, today);
    if (daysSince < MISSING_BILL_DAYS) continue;
    missing.push({ ...lineRow(d, faces), lastBillTo: dayKey(lastBillTo), activatedAt: dayKey(toDate(d.connection?.activatedAt)), daysSince });
  }
  missing.sort((a, b) => b.daysSince - a.daysSince);

  // ── new connections: stages (in progress, no rejected) + cost of lines applied in the period ──
  const stages = new Map(Object.entries(EB_STAGES).map(([type, label]) => [Number(type), { type: Number(type), label, lines: 0, amount: 0 }]));
  const progressRows = [];
  const newCost = { lines: 0, applicationFee: 0, advanceAmount: 0, balanceAmount: 0, grandTotal: 0 };
  const costRows = [];
  const approvedAmt = (block, value) => (block && (block.status === "Approved" || block.status === "Existing") ? num(value) : 0);
  for (const { d, faces } of picked) {
    if (Number(d.entryType) !== 1) continue;
    const stage = ebStageOf(d);
    if (stage && stage.type < 8) {
      const st = stages.get(stage.type);
      const fee = num(d.application?.applicationFee);
      const adv = num(d.advanceRequest?.amount);
      const bal = num(d.balanceRequest?.balanceAmount);
      const amount = fee + adv + bal;
      st.lines += 1;
      st.amount = r2(st.amount + amount);
      const at = toDate(stage.since);
      progressRows.push({ ...lineRow(d, faces), stage: stage.type, stageLabel: st.label, since: dayKey(at), daysWaiting: at ? Math.max(0, daysBetween(at, today)) : null, amount: r2(amount) });
    }
    if (!inRange(toDate(d.application?.createdAt) || toDate(d.createdAt), f)) continue;
    if (d.application?.status === "Rejected") continue;
    const fee = approvedAmt(d.application, d.application?.applicationFee);
    const adv = approvedAmt(d.advanceRequest, d.advanceRequest?.amount);
    const bal = approvedAmt(d.balanceRequest, d.balanceRequest?.balanceAmount);
    newCost.lines += 1;
    newCost.applicationFee += fee;
    newCost.advanceAmount += adv;
    newCost.balanceAmount += bal;
    const stg = ebStageOf(d);
    costRows.push({
      ...lineRow(d, faces),
      appliedOn: dayKey(toDate(d.application?.createdAt) || toDate(d.createdAt)),
      stageLabel: stg?.type === 8 ? "Active" : stg ? EB_STAGES[stg.type] : "",
      applicationFee: r2(fee),
      advanceAmount: r2(adv),
      balanceAmount: r2(bal),
      grandTotal: r2(fee + adv + bal),
    });
  }
  newCost.grandTotal = newCost.applicationFee + newCost.advanceAmount + newCost.balanceAmount;
  for (const k of ["applicationFee", "advanceAmount", "balanceAmount", "grandTotal"]) newCost[k] = r2(newCost[k]);
  progressRows.sort((a, b) => (b.daysWaiting ?? -1) - (a.daysWaiting ?? -1));

  // ── ✅ NEW — existing connections: lines entered in the period (by entry date) — cost + advance / balance groups ──
  const exGroups = new Map(Object.entries(EB_EXISTING_GROUPS).map(([key, label]) => [key, { key, label, lines: 0, amount: 0 }]));
  const exCost = { lines: 0, applicationFee: 0, advanceAmount: 0, advanceTotal: 0, balanceAmount: 0, grandTotal: 0 };
  const exRows = [];
  for (const { d, faces } of picked) {
    if (Number(d.entryType) !== 2) continue;
    const entered = toDate(d.application?.createdAt) || toDate(d.createdAt);
    if (!inRange(entered, f)) continue;
    const fee = num(d.application?.applicationFee);
    const adv = approvedAmt(d.advanceRequest, d.advanceRequest?.amount);
    const advTotal = approvedAmt(d.advanceRequest, d.advanceRequest?.totalAmount);
    const bal = approvedAmt(d.balanceRequest, d.balanceRequest?.balanceAmount);
    const hasAdv = !!d.advanceRequest && d.advanceRequest.status !== "Rejected";
    const hasBal = !!d.balanceRequest && d.balanceRequest.status !== "Rejected";
    const key = hasAdv && hasBal ? "both" : hasAdv ? "advance" : hasBal ? "balance" : "none";
    const total = fee + adv + bal;
    const g = exGroups.get(key);
    g.lines += 1;
    g.amount = r2(g.amount + total);
    exCost.lines += 1;
    exCost.applicationFee += fee;
    exCost.advanceAmount += adv;
    exCost.advanceTotal += advTotal;
    exCost.balanceAmount += bal;
    exRows.push({
      ...lineRow(d, faces),
      enteredOn: dayKey(entered),
      group: key,
      groupLabel: EB_EXISTING_GROUPS[key],
      applicationFee: r2(fee),
      advanceAmount: r2(adv),
      advanceTotal: r2(advTotal),
      balanceAmount: r2(bal),
      grandTotal: r2(total),
    });
  }
  exCost.grandTotal = exCost.applicationFee + exCost.advanceAmount + exCost.balanceAmount;
  for (const k of ["applicationFee", "advanceAmount", "advanceTotal", "balanceAmount", "grandTotal"]) exCost[k] = r2(exCost[k]);
  exRows.sort((a, b) => String(b.enteredOn).localeCompare(String(a.enteredOn)) || a.mediaName.localeCompare(b.mediaName));

  return {
    filters: reportFilters(f),
    today: dayKey(today),
    coverage,
    lines: lineCounts,
    bills: {
      cards: Object.fromEntries(Object.entries(cards).map(([k, c]) => [k, money(c)])),
      perUnit: perUnit(cards.total),
      buckets: [...buckets].map(([key, c]) => ({ key, ...money(c), approvedAmount: r2(c.approvedAmount), pendingManagerAmount: r2(c.pendingManagerAmount), pendingCmdAmount: r2(c.pendingCmdAmount) })),
      byCity: [...byCity.values()].map((c) => ({ ...money({ ...c, lines: c.lines.size }), perUnit: perUnit(c) })).sort(sortByAmount),
      topSites: sites.slice(0, TOP_SITES),
      sites,
      rows: billRows.sort((a, b) => String(b.billToDate).localeCompare(String(a.billToDate)) || a.mediaName.localeCompare(b.mediaName)),
    },
    missingBills: { thresholdDays: MISSING_BILL_DAYS, rows: missing },
    newConnections: { stages: [...stages.values()], rows: progressRows, cost: newCost, costRows },
    existingConnections: { groups: [...exGroups.values()], cost: exCost, rows: exRows }, // ✅ NEW
  };
};

module.exports = { computeLicenseReport, computeEbReport, MISSING_BILL_DAYS, LICENSE_STAGES, EB_STAGES, EB_EXISTING_GROUPS };
