// ─────────────────────────────────────────────────────────────
// ✅ NEW — EB Dashboard (Dashboard → "EB" tab). Read-only, pure.
// Inputs are lean documents; nothing here writes to the DB.
// ✅ NEW — Period (f.start / f.end, optional; same rule as the EB report):
//   sites (coverage, combined, bill not updated) = as on today — the period does not change them;
//   lines  (counts, stages, CMD, pending days, cost, supply types) = lines applied (New) / entered (Existing) in the period;
//   bills  (status, amounts, monthly) = bills whose bill to-date falls in the period; monthly = the period's months.
//   No period → every line / bill, monthly = the last 12 months.
// Same rules as the EB report (utils/licenseEbReport.computeEbReport):
//
// Sites        = faces of MediaOnboarding.mediaDetails; the faces of ONE EB line are ONE site
//                ("Combined Sites (N)": one row, counted once). Faces without a line stay one site each.
//   connected  = the face's first Active line decides its group
//   inProgress = else its first In Progress line
//   noEb       = no EB line at all
// Lines        = every EbMaster document.
// Rejected     = no reject flow on this dashboard: rejected bills are left out everywhere; a line whose
//                current block is rejected is left out of stage / CMD / pending days / cost.
// Stage        = ebStatusType 1-8 (same rule as EB Master, ebHelpers.ebStatusTypeOf).
// CMD          = application / advance / balance blocks of New lines: approved / pending only.
// Bill due     = Active line whose last bill ended more than BILL_DUE_DAYS ago,
//                or that has no bill and was activated more than BILL_DUE_DAYS ago.
// Pending days = New lines: application date → connection activated (ongoing: up to today).
// ─────────────────────────────────────────────────────────────
const { EB_STATUS_TYPES, ebStatusTypeOf, nextActionOf, managerStatusOf, balancesOf } = require("../controllers/Admin/EbMasterController/ebHelpers");

const BILL_DUE_DAYS = 60;
const COUNTED_BILL = ["Pending", "Approved", "Existing"]; // rejected bills are left out
const DAY_WINDOWS = [
  { key: "d0_10", label: "0 - 10 days", max: 10 },
  { key: "d11_20", label: "11 - 20 days", max: 20 },
  { key: "d21_30", label: "21 - 30 days", max: 30 },
  { key: "d30plus", label: "Above 30 days", max: Infinity },
];
const dayWindowOf = (days) => DAY_WINDOWS.find((w) => days <= w.max).key;
const SITE_CATEGORIES = { connected: "EB Connected", inProgress: "EB In Progress", noEb: "No EB" };
const BILL_CATEGORIES = [
  { key: "approved", label: "Approved" },
  { key: "pendingManager", label: "Pending - Rental Manager" },
  { key: "pendingCmd", label: "Pending - CMD" },
  { key: "existing", label: "Existing" },
];
const ENTRY_TYPE_NAMES = { 1: "New", 2: "Existing" };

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
const uniq = (vals) => [...new Set(vals.filter(Boolean))];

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

/** one face of a combined site (popup / details) */
const siteInfo = (x) => ({
  mediaDetailId: x.mediaDetailId, mediaCode: x.mediaCode, mediaName: x.mediaName, mediaType: x.mediaType,
  city: x.city, state: x.state, location: x.location, width: x.width, height: x.height, totalSqFt: x.totalSqFt, frontView: x.frontView,
});

/** CMD view of an approval block: approved | pending | '' (no block / Existing / rejected = not shown) */
const cmdOf = (block) => {
  const s = text(block?.status);
  if (s === "Approved") return "approved";
  if (s === "Pending") return "pending";
  return "";
};

/** ✅ NEW — Rental Manager view of an approval block: approved | pending | '' (none / skipped by the CMD / rejected) */
const managerOf = (block) => {
  const s = managerStatusOf(block);
  if (s === "Approved") return "approved";
  if (s === "Pending" && text(block?.status) === "Pending") return "pending";
  return "";
};

/** category of a counted bill */
const billCategoryOf = (b) => {
  if (b.status === "Existing") return "existing";
  if (b.status === "Pending") return Number(b.approvalRole) === 3 ? "pendingCmd" : "pendingManager";
  return "approved";
};

/** the line's current block is rejected (waits for edit & resubmit) — left out of the reject-free sections */
const isRejectedLine = (d) => {
  if (d.lineStatus === "Active") return false;
  if (d.balanceRequest?.status) return d.balanceRequest.status === "Rejected";
  if (d.advanceRequest?.status) return d.advanceRequest.status === "Rejected";
  if (d.receipt?.uploadedAt) return false;
  return d.application?.status === "Rejected";
};

/**
 * @param {{ media: object[], lines: object[] }} input
 * @param {{ city?: string, mediaType?: string, start?: Date, end?: Date }} f
 */
/** month keys of the monthly chart: the period's months (at most the last 24), else the last 12 months to today */
const monthKeysOf = (f, today) => {
  const s = toDate(f.start);
  const e = toDate(f.end);
  const keys = [];
  if (s && e) {
    for (let d = new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth(), 1)); d <= e; d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))) keys.push(monthKey(d));
    return keys.slice(-24);
  }
  for (let i = 11; i >= 0; i -= 1) keys.push(monthKey(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - i, 1))));
  return keys;
};

const computeEbDashboard = ({ media, lines }, f = {}, today = new Date()) => {
  // ── period (inclusive day keys); none → everything ──
  const fromKey = f.start ? dayKey(toDate(f.start)) : null;
  const toKey = f.end ? dayKey(toDate(f.end)) : null;
  const inPeriod = (d) => {
    if (!fromKey && !toKey) return true;
    const k = dayKey(d);
    return !!k && (!fromKey || k >= fromKey) && (!toKey || k <= toKey);
  };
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
  // faces of a line that are in the media list (same as the EB report: deleted faces are left out)
  const lineFaces = (d) => uniq((d.mediaDetailIds || []).map(idOf)).map((id) => faces.get(id)).filter(Boolean);
  const picked = (lines || []).map((d) => ({ d, faces: lineFaces(d) })).filter((x) => x.faces.length);

  // ── lines (one row per EB line) ──
  const stageCounts = new Map(Object.keys(EB_STATUS_TYPES).map((k) => [Number(k), 0]));
  const cmd = {
    application: { approved: 0, pending: 0 },
    advance: { approved: 0, pending: 0 },
    balance: { approved: 0, pending: 0 },
  };
  // ✅ NEW — same counts for the Rental Manager step
  const manager = {
    application: { approved: 0, pending: 0 },
    advance: { approved: 0, pending: 0 },
    balance: { approved: 0, pending: 0 },
  };
  const windows = new Map(DAY_WINDOWS.map((w) => [w.key, { key: w.key, label: w.label, total: 0, completed: 0, ongoing: 0 }]));
  const completedDays = [];
  const supply = new Map();
  const cost = {
    new: { lines: 0, applicationFee: 0, advanceAmount: 0, balanceAmount: 0, grandTotal: 0 },
    existing: { lines: 0, applicationFee: 0, advanceAmount: 0, balanceAmount: 0, grandTotal: 0 },
  };
  const billCats = new Map(BILL_CATEGORIES.map((c) => [c.key, { ...c, bills: 0, amount: 0, units: 0 }]));
  const months = new Map();
  for (const k of monthKeysOf(f, today)) {
    months.set(k, { key: k, bills: 0, amount: 0, units: 0, approvedAmount: 0, pendingAmount: 0, newLines: 0, activated: 0 });
  }
  const billRows = [];
  const lineRows = [];
  // ✅ NEW — person-wise payout: balance distribution (AE, WireMan, …) + the Payment Receiver's own share
  // + the Other Amount (advance, paid to its receiver), CMD-approved (or Existing) and paid in the period;
  // monthly = the last 12 months to the period end / today
  const RECEIVER = "Payment Receiver";
  const OTHER_AMOUNT = "Other Amount";
  const METER = "Meter";
  const LAST = [RECEIVER, METER, OTHER_AMOUNT]; // shown after the distribution persons
  const persons = new Map();
  const personRows = [];
  let payoutTotal = 0;
  const payoutEnd = f.end && toDate(f.end) < today ? toDate(f.end) : today;
  const payoutMonths = new Map();
  for (let i = 11; i >= 0; i -= 1) {
    const k = monthKey(new Date(Date.UTC(payoutEnd.getUTCFullYear(), payoutEnd.getUTCMonth() - i, 1)));
    payoutMonths.set(k, { key: k, total: 0, persons: {} });
  }
  const lineById = new Map();
  let billsDue = 0;

  for (const { d, faces: lf } of picked) {
    const id = idOf(d._id);
    const type = Number(d.entryType) === 2 ? 2 : 1;
    const active = d.lineStatus === "Active";
    const rejected = isRejectedLine(d);
    const stage = rejected ? null : ebStatusTypeOf(d) || 1;
    // ✅ NEW — the line's start: New = application date, Existing = entered on; in the period → counted in the line sections
    const applied = toDate(d.application?.applicationDate) || toDate(d.application?.createdAt) || toDate(d.createdAt);
    const started = type === 2 ? toDate(d.createdAt) || toDate(d.application?.createdAt) || applied : applied;
    const inScope = inPeriod(started);
    const count = inScope && !rejected; // stage / CMD / cost / pending days
    if (stage && inScope) stageCounts.set(stage, (stageCounts.get(stage) || 0) + 1);

    // CMD (New lines only — Existing blocks are entered without approval)
    const appCmd = type === 1 && !rejected ? cmdOf(d.application) : "";
    const advCmd = type === 1 && !rejected ? cmdOf(d.advanceRequest) : "";
    const balCmd = type === 1 && !rejected ? cmdOf(d.balanceRequest) : "";
    if (inScope && appCmd) cmd.application[appCmd] += 1;
    if (inScope && advCmd) cmd.advance[advCmd] += 1;
    if (inScope && balCmd) cmd.balance[balCmd] += 1;
    // ✅ NEW — Rental Manager step (New lines only)
    const appMgr = type === 1 && !rejected ? managerOf(d.application) : "";
    const advMgr = type === 1 && !rejected ? managerOf(d.advanceRequest) : "";
    const balMgr = type === 1 && !rejected ? managerOf(d.balanceRequest) : "";
    if (inScope && appMgr) manager.application[appMgr] += 1;
    if (inScope && advMgr) manager.advance[advMgr] += 1;
    if (inScope && balMgr) manager.balance[balMgr] += 1;

    // cost: application fee + approved / existing advance and balance (rejected lines left out)
    const paid = (block, v) => (block && (block.status === "Approved" || block.status === "Existing") ? num(v) : 0);
    const fee = rejected ? 0 : num(d.application?.applicationFee);
    const adv = rejected ? 0 : paid(d.advanceRequest, d.advanceRequest?.amount);
    const bal = rejected ? 0 : balancesOf(d).reduce((s, b) => s + paid(b, b.balanceAmount), 0);
    if (count) {
      const c = cost[type === 2 ? "existing" : "new"];
      c.lines += 1;
      c.applicationFee += fee;
      c.advanceAmount += adv;
      c.balanceAmount += bal;
      c.grandTotal += fee + adv + bal;
    }

    const supplyType = text(d.application?.supplyType) || text(d.application?.categoryOfSupply) || "Not Given";
    if (inScope) supply.set(supplyType, (supply.get(supplyType) || 0) + 1);

    // pending days: New lines (not rejected), application → activated
    const activatedAt = toDate(d.connection?.activatedAt);
    let pendingDays = null;
    let pendingState = "";
    let dayWindow = "";
    if (type === 1 && applied && count) {
      const end = active ? activatedAt : null;
      pendingState = end ? "completed" : "ongoing";
      pendingDays = Math.max(0, daysBetween(applied, end || today));
      dayWindow = dayWindowOf(pendingDays);
      const w = windows.get(dayWindow);
      w.total += 1;
      w[pendingState] += 1;
      if (end) completedDays.push(pendingDays);
    }
    const created = toDate(d.application?.createdAt) || toDate(d.createdAt);
    const cm = created && months.get(monthKey(created));
    if (cm) cm.newLines += 1;
    const am = activatedAt && months.get(monthKey(activatedAt));
    if (am) am.activated += 1;

    // bills (rejected left out)
    const combined = lf.length > 1;
    const first = lf[0] || {};
    const lineInfo = {
      ebLineId: id,
      mediaId: idOf(d.mediaId),
      mediaDetailId: first.mediaDetailId || "",
      mediaCode: uniq(lf.map((x) => x.mediaCode)).join(", "),
      mediaName: combined ? `Combined Sites (${lf.length})` : first.mediaName || text(d.mediaName),
      mediaType: uniq(lf.map((x) => x.mediaType)).join(", "),
      city: uniq(lf.map((x) => x.city)).join(", ") || text(d.city),
      cityKey: first.city || text(d.city) || "Unspecified",
      state: uniq(lf.map((x) => x.state)).join(", "),
      location: combined ? "" : first.location || "",
      width: combined ? 0 : first.width || 0,
      height: combined ? 0 : first.height || 0,
      totalSqFt: combined ? 0 : first.totalSqFt || 0,
      frontView: combined ? "" : first.frontView || "",
      serviceConnectionNumber: text(d.connection?.serviceConnectionNumber),
      ...(combined ? { sites: lf.map(siteInfo) } : {}),
    };
    let lastBillTo = null;
    let billCount = 0;
    let billAmount = 0;
    for (const b of Array.isArray(d.bills) ? d.bills : []) {
      if (!COUNTED_BILL.includes(b.status)) continue;
      const to = toDate(b.billToDate);
      if (to && (!lastBillTo || to > lastBillTo)) lastBillTo = to; // bill not updated: as on today (every bill)
      if (!inPeriod(to)) continue; // ✅ NEW — bills of the period only
      const cat = billCategoryOf(b);
      const bc = billCats.get(cat);
      bc.bills += 1;
      bc.amount += num(b.amount);
      bc.units += num(b.units);
      billCount += 1;
      billAmount += num(b.amount);
      const m = to && months.get(monthKey(to));
      if (m) {
        m.bills += 1;
        m.amount += num(b.amount);
        m.units += num(b.units);
        if (b.status === "Pending") m.pendingAmount += num(b.amount);
        else m.approvedAmount += num(b.amount);
      }
      const at = toDate(b.createdAt);
      billRows.push({
        ...lineInfo,
        ebBillId: idOf(b._id),
        category: cat,
        categoryLabel: bc.label,
        status: text(b.status),
        approver: Number(b.approvalRole) === 3 ? "CMD" : "Rental Manager",
        billFromDate: dayKey(toDate(b.billFromDate)),
        billToDate: dayKey(to),
        units: r2(b.units),
        amount: r2(b.amount),
        perUnit: num(b.units) > 0 ? r2(num(b.amount) / num(b.units)) : 0,
        createdOn: dayKey(at),
        daysSince: at ? Math.max(0, daysBetween(at, today)) : null,
      });
    }
    const dueFrom = lastBillTo || activatedAt;
    const daysSinceBill = active && dueFrom ? daysBetween(dueFrom, today) : null;
    const billDue = active && daysSinceBill !== null && daysSinceBill > BILL_DUE_DAYS;
    if (billDue) billsDue += 1;

    const row = {
      ...lineInfo,
      faceCount: lf.length,
      combined,
      entryType: type,
      entryTypeName: ENTRY_TYPE_NAMES[type],
      lineStatus: active ? "Active" : "In Progress",
      stage, // null for a line whose current block is rejected
      stageLabel: stage ? EB_STATUS_TYPES[stage] || "" : "",
      nextAction: stage ? nextActionOf(d) : "",
      applicationCmd: appCmd,
      advanceCmd: advCmd,
      balanceCmd: balCmd,
      applicationManager: appMgr, // ✅ NEW
      advanceManager: advMgr,
      balanceManager: balMgr,
      supplyType,
      phase: num(d.application?.phase) || null,
      meterNumber: text(d.connection?.meterNumber),
      appliedOn: dayKey(applied),
      activatedOn: dayKey(activatedAt),
      applicationFee: r2(fee),
      advanceAmount: r2(adv),
      balanceAmount: r2(bal),
      grandTotal: r2(fee + adv + bal),
      pendingDays,
      pendingState, // completed | ongoing | ''
      dayWindow,
      bills: billCount,
      billAmount: r2(billAmount),
      lastBillTo: dayKey(lastBillTo),
      daysSinceBill,
      billDue,
    };
    // ✅ NEW — person-wise payout of this line: Other Amount (advance) + balance (distribution + receiver share)
    const paidBlocks = [
      { block: d.advanceRequest, shares: (b) => [{ name: OTHER_AMOUNT, amount: num(b.amount) }] },
      ...balancesOf(d).map((block) => ({
        block,
        shares: (b) => [
          ...(Array.isArray(b.items) ? b.items : []).map((it) => ({ name: text(it.name), amount: num(it.amount) })),
          { name: RECEIVER, amount: num(b.payeeAmount) },
          { name: METER, amount: num(b.meterAmount) },
        ],
      })),
    ];
    for (const { block: br, shares: sharesOf } of paidBlocks) {
      if (!br || (br.status !== "Approved" && br.status !== "Existing")) continue;
      const paidAt = toDate(br.approvedAt) || toDate(br.requestedAt) || toDate(br.updatedAt);
      if (inPeriod(paidAt)) {
        const mk = paidAt ? monthKey(paidAt) : null;
        const shares = sharesOf(br);
        for (const sh of shares) {
          if (!sh.name || sh.amount <= 0) continue;
          const key = sh.name.toUpperCase();
          if (!persons.has(key)) persons.set(key, { name: sh.name, total: 0, entries: 0, lines: new Set() });
          const ps = persons.get(key);
          ps.total += sh.amount;
          ps.entries += 1;
          ps.lines.add(id);
          payoutTotal += sh.amount;
          const m = mk && payoutMonths.get(mk);
          if (m) {
            m.total += sh.amount;
            m.persons[ps.name] = r2((m.persons[ps.name] || 0) + sh.amount);
          }
          personRows.push({
            ...lineInfo,
            person: ps.name,
            amount: r2(sh.amount),
            payeeName: text(br.payeeName),
            balanceStatus: text(br.status),
            source: sharesOf === paidBlocks[0].shares ? "otherAmount" : "balance", // ✅ NEW
            paidOn: dayKey(paidAt),
          });
        }
      }
    }
    if (inScope) lineRows.push(row); // ✅ NEW — the period's lines; sites still see every line
    lineById.set(id, row);
  }
  lineRows.sort((a, b) => a.mediaName.localeCompare(b.mediaName) || a.mediaCode.localeCompare(b.mediaCode));
  billRows.sort((a, b) => String(b.billToDate || "").localeCompare(String(a.billToDate || "")) || a.mediaName.localeCompare(b.mediaName));

  // ── sites: the faces of ONE EB line are ONE site (same grouping as the EB report coverage) ──
  const activeLineOf = new Map();
  const progressLineOf = new Map();
  for (const { d, faces: lf } of picked) {
    for (const x of lf) {
      const m = d.lineStatus === "Active" ? activeLineOf : progressLineOf;
      if (!m.has(x.mediaDetailId)) m.set(x.mediaDetailId, idOf(d._id));
    }
  }
  const groups = new Map(); // key → { category, lineId, faces }
  for (const face of faces.values()) {
    const fid = face.mediaDetailId;
    const category = activeLineOf.has(fid) ? "connected" : progressLineOf.has(fid) ? "inProgress" : "noEb";
    const lineId = category === "connected" ? activeLineOf.get(fid) : category === "inProgress" ? progressLineOf.get(fid) : "";
    const key = lineId ? `line:${lineId}` : `face:${fid}`;
    if (!groups.has(key)) groups.set(key, { category, lineId, faces: [] });
    groups.get(key).faces.push(face);
  }

  const siteCounts = { connected: 0, inProgress: 0, noEb: 0 };
  const byCity = new Map();
  const siteRows = [];
  let combinedSites = 0;
  for (const { category, lineId, faces: gf } of groups.values()) {
    siteCounts[category] += 1;
    const first = gf[0];
    const line = lineId ? lineById.get(lineId) : null;
    const combined = gf.length > 1;
    if (combined) combinedSites += 1;
    // every line of the site's faces (a face can be in more than one line)
    const faceIds = new Set(gf.map((x) => x.mediaDetailId));
    const siteLines = picked.filter(({ faces: lf }) => lf.some((x) => faceIds.has(x.mediaDetailId))).map(({ d }) => lineById.get(idOf(d._id)));
    const billDue = siteLines.some((l) => l.billDue);
    const cityKey = first.city || "Unspecified";
    const ct = byCity.get(cityKey) || { city: cityKey, sites: 0, connected: 0, inProgress: 0, noEb: 0, billsDue: 0 };
    ct.sites += 1;
    ct[category] += 1;
    if (billDue) ct.billsDue += 1;
    byCity.set(cityKey, ct);
    siteRows.push({
      ...first,
      ...(combined
        ? {
            mediaCode: gf.map((x) => x.mediaCode).filter(Boolean).join(", "),
            mediaName: `Combined Sites (${gf.length})`,
            mediaType: uniq(gf.map((x) => x.mediaType)).join(", "),
            city: uniq(gf.map((x) => x.city)).join(", "),
            state: uniq(gf.map((x) => x.state)).join(", "),
            location: "",
            width: 0,
            height: 0,
            totalSqFt: 0,
            frontView: "",
            sites: gf.map(siteInfo),
          }
        : {}),
      cityKey,
      faceCount: gf.length,
      combined,
      category,
      categoryLabel: SITE_CATEGORIES[category],
      ebLineId: lineId,
      lines: siteLines.length,
      serviceConnectionNumbers: uniq(siteLines.filter((l) => l.lineStatus === "Active").map((l) => l.serviceConnectionNumber)),
      stageLabel: line?.stageLabel || "",
      nextAction: line?.nextAction || "",
      billDue,
      lastBillTo: siteLines.map((l) => l.lastBillTo).filter(Boolean).sort().pop() || null,
      currentStatus: category === "connected" ? (billDue ? "Active - Bill not updated" : "Active") : category === "inProgress" ? line?.stageLabel || "In Progress" : "No EB",
    });
  }
  siteRows.sort((a, b) => a.mediaName.localeCompare(b.mediaName) || a.mediaCode.localeCompare(b.mediaCode));

  const totalSites = siteRows.length;
  const totalLines = lineRows.length;
  const stagedLines = [...stageCounts.values()].reduce((a, b) => a + b, 0);
  const activeLines = lineRows.filter((l) => l.lineStatus === "Active").length;
  const totalBills = [...billCats.values()].reduce((a, c) => a + c.bills, 0);
  const money = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, k === "lines" ? v : r2(v)]));
  const totalSupply = [...supply.values()].reduce((a, b) => a + b, 0);

  return {
    today: dayKey(today),
    period: { startDate: fromKey, endDate: toKey }, // ✅ NEW — null / null = no period
    billDueDays: BILL_DUE_DAYS,
    summary: {
      totalSites, // a combined site counts once
      totalFaces: faces.size,
      combinedSites,
      connected: siteCounts.connected,
      inProgress: siteCounts.inProgress,
      noEb: siteCounts.noEb,
      totalLines,
      activeLines,
      inProgressLines: totalLines - activeLines,
      newLines: lineRows.filter((l) => l.entryType === 1).length,
      existingLines: lineRows.filter((l) => l.entryType === 2).length,
      combinedLines: lineRows.filter((l) => l.combined).length,
      billsDue,
    },
    siteStatus: Object.entries(siteCounts).map(([key, count]) => ({ key, label: SITE_CATEGORIES[key], count, percent: pct(count, totalSites) })),
    cmd,
    manager, // ✅ NEW
    stages: [...stageCounts].map(([type, count]) => ({ type, label: EB_STATUS_TYPES[type], count, percent: pct(count, stagedLines) })),
    dayWindows: {
      buckets: [...windows.values()],
      totals: {
        total: [...windows.values()].reduce((a, w) => a + w.total, 0),
        completed: [...windows.values()].reduce((a, w) => a + w.completed, 0),
        ongoing: [...windows.values()].reduce((a, w) => a + w.ongoing, 0),
      },
      avgCompletedDays: completedDays.length ? r2(completedDays.reduce((a, b) => a + b, 0) / completedDays.length) : 0,
    },
    cost: {
      new: money(cost.new),
      existing: money(cost.existing),
      total: money({
        lines: cost.new.lines + cost.existing.lines,
        applicationFee: cost.new.applicationFee + cost.existing.applicationFee,
        advanceAmount: cost.new.advanceAmount + cost.existing.advanceAmount,
        balanceAmount: cost.new.balanceAmount + cost.existing.balanceAmount,
        grandTotal: cost.new.grandTotal + cost.existing.grandTotal,
      }),
    },
    billStatus: [...billCats.values()].map((c) => ({ ...c, amount: r2(c.amount), units: r2(c.units), percent: pct(c.bills, totalBills) })),
    supplyTypes: [...supply].map(([label, count]) => ({ key: label, label, count, percent: pct(count, totalSupply) })).sort((a, b) => b.count - a.count),
    monthly: [...months.values()].map((m) => ({
      ...m,
      amount: r2(m.amount),
      units: r2(m.units),
      approvedAmount: r2(m.approvedAmount),
      pendingAmount: r2(m.pendingAmount),
      perUnit: m.units > 0 ? r2(m.amount / m.units) : 0,
    })),
    byCity: [...byCity.values()].sort((a, b) => b.sites - a.sites || a.city.localeCompare(b.city)),
    sites: siteRows,
    lines: lineRows,
    bills: billRows,
    // ✅ NEW — who was paid how much (balance distribution + Payment Receiver share)
    personAmounts: {
      grandTotal: r2(payoutTotal),
      persons: [...persons.values()]
        .sort((a, b) => LAST.indexOf(a.name) - LAST.indexOf(b.name) || b.total - a.total || a.name.localeCompare(b.name))
        .map((p) => ({ name: p.name, total: r2(p.total), entries: p.entries, lines: p.lines.size, percent: pct(p.total, payoutTotal) })),
      months: [...payoutMonths.values()].map((m) => ({ ...m, total: r2(m.total) })),
      rows: personRows.sort((a, b) => String(b.paidOn || "").localeCompare(String(a.paidOn || ""))),
    },
  };
};

module.exports = { computeEbDashboard, BILL_DUE_DAYS, BILL_CATEGORIES };
