// ─────────────────────────────────────────────────────────────
// ✅ NEW — Approved Bills Report (monthly Excel + mail)
//
// Every bill CMD-approved inside the month — exactly the Dashboard "Approved <month>" card
// (DashboardExtras.computeRental approved.total), row by row:
//   Bill      — this month's bills approved + past month bills approved in this month (per face)
//   New Bill / Advance — media.arrearsDue[] bills approved in this month (netPayable + gstAmount)
// One sheet ("Approved Bills"), grouped like the card tooltip ("Bill – Nov 2026", "Advance – Dec 2026"),
// same design as the Generated Bills Excel. Amount = the approved amount the card counts (no Rent / GST split).
// Read only — nothing is written to the database.
// ─────────────────────────────────────────────────────────────
const XLSX = require("xlsx-js-style");

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
const KIND_LABEL = { bill: "Bill", newBill: "New Bill", advance: "Advance" };
const KIND_ORDER = { bill: 0, newBill: 1, advance: 2 };

const idOf = (v) => (v === null || v === undefined ? "" : String(v._id || v));
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const r2 = (n) => Math.round(num(n) * 100) / 100;
const text = (v) => String(v ?? "").trim();
const toDate = (v) => {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};
const monthKey = (year, monthIdx) => year * 12 + monthIdx; // monthIdx 0-11
const monthKeyOfDate = (d) => monthKey(d.getUTCFullYear(), d.getUTCMonth());
const monthLabelOfKey = (k) => `${MONTH_NAMES[k % 12]} ${Math.floor(k / 12)}`;
const pad = (n) => String(n).padStart(2, "0");
const formatDMY = (d) => (d ? `${pad(d.getUTCDate())}-${MONTH_NAMES[d.getUTCMonth()].slice(0, 3)}-${d.getUTCFullYear()}` : "-"); // ✅ CHANGED — short month in words: 01-Nov-2026
const joinUnique = (arr) => [...new Set(arr.map((v) => text(v)).filter(Boolean))].join(", ");
const joinAll = (arr) => arr.map((v) => text(v)).filter(Boolean).join(", "); // ✅ NEW — one value per site (e.g. "Hoarding, Hoarding")

// "MM-YYYY" → month key, or null
const parseMonthYear = (str) => {
  const m = text(str).match(/^(\d{1,2})-(\d{4})$/);
  if (!m) return null;
  const month = Number(m[1]);
  return month >= 1 && month <= 12 ? monthKey(Number(m[2]), month - 1) : null;
};
const previousMonthKey = (now) => monthKeyOfDate(now) - 1;
const monthParamOfKey = (k) => `${pad((k % 12) + 1)}-${Math.floor(k / 12)}`;

// "November 2026" → month key, else null
const monthKeyOfLabel = (label) => {
  const parts = text(label).split(/\s+/);
  if (parts.length < 2) return null;
  const idx = MONTH_NAMES.findIndex((n) => n.slice(0, 3).toLowerCase() === parts[0].slice(0, 3).toLowerCase());
  const year = Number(parts[1]);
  return idx === -1 || !year ? null : monthKey(year, idx);
};

// CMD (final) approval date: the role-3 step, else the latest approval step, else ownerApprovalDate
function cmdApprovedOn(bill) {
  const steps = bill?.approvalSteps || [];
  const cmd = steps.find((s) => Number(s.role) === 3 && Number(s.status) === 2 && s.approvedAt);
  if (cmd) return toDate(cmd.approvedAt);
  let at = null;
  steps.forEach((s) => {
    const d = (Number(s.status) === 2 || Number(s.status) === 3) && toDate(s.approvedAt);
    if (d && (!at || d > at)) at = d;
  });
  return at || toDate(bill?.ownerApprovalDate) || toDate(bill?.createdAt);
}

/** one Approved card contribution → report row */
function toRow({ kind, media, face, entry, bill, amount, gst, billMonth }) {
  const faces = media.mediaDetails || [];
  const src = entry || bill || {};
  const own = face || (src.mediaDetailId ? faces.find((f) => idOf(f._id) === idOf(src.mediaDetailId)) : null);
  const list = own ? [own] : faces.filter((f) => Number(f.status) === 1);
  const shown = list.length ? list : faces;
  const billOwners = (bill?.owners || []).map((o) => o && (o.name || o.landOwnerName)).filter(Boolean);
  const ownerList = [...new Set((billOwners.length ? billOwners : (media.landOwners || []).map((o) => o && o.name)).map(text).filter(Boolean))];
  return {
    kind,
    billType: KIND_LABEL[kind] || "Bill",
    billMonth: text(billMonth) || text(src.dueMonth) || "-",
    billMonthKey: monthKeyOfLabel(billMonth || src.dueMonth),
    siteId: idOf(media._id),
    faceKeys: shown.map((f) => `${idOf(media._id)}_${idOf(f._id)}`),
    // ✅ CHANGED — per site, in the same order (several sites → comma separated)
    sites: shown.map((f) => ({ code: text(f.mediaCode), name: text(f.mediaName), type: text(f.mediaType) })),
    mediaCode: joinUnique(shown.map((f) => f.mediaCode)) || text(media.siteCode) || "-",
    mediaName: joinUnique(shown.map((f) => f.mediaName)) || text(media.mediaName) || "-",
    mediaType: joinAll(shown.map((f) => f.mediaType)) || "-",
    state: joinUnique(shown.map((f) => f.state)) || "-",
    city: joinUnique(shown.map((f) => f.city)) || "-",
    district: joinUnique(shown.map((f) => f.district)) || "-",
    landowners: ownerList.join(", ") || "-",
    ownerList, // ✅ NEW — Total Landowners = its length
    billNo: text(src.adinn_ooh_bills) || "-",
    cmdApprovedOn: cmdApprovedOn(src),
    gst: r2(gst), // ✅ NEW — GST part of the approved amount
    amount: r2(amount),
  };
}

/**
 * ✅ NEW — one row per bill: the per-site rows of the same bill (same site, bill type, bill month and bill no.)
 * become one row — media codes / names / types comma separated, GST and amount added up.
 */
function mergeSameBill(rows) {
  const map = new Map();
  rows.forEach((r, i) => {
    const billId = r.billNo && r.billNo !== "-" ? r.billNo : `row${i}`; // no bill no. → its own row
    const key = `${r.kind}|${r.siteId}|${r.billMonth}|${billId}`;
    const m = map.get(key);
    if (!m) {
      map.set(key, { ...r, faceKeys: [...r.faceKeys], sites: [...(r.sites || [])], ownerList: [...(r.ownerList || [])], _states: [r.state], _cities: [r.city], _districts: [r.district] });
      return;
    }
    r.faceKeys.forEach((k) => { if (!m.faceKeys.includes(k)) m.faceKeys.push(k); });
    (r.sites || []).forEach((s) => { if (!m.sites.some((x) => x.code === s.code && x.name === s.name)) m.sites.push(s); });
    (r.ownerList || []).forEach((o) => { if (!m.ownerList.includes(o)) m.ownerList.push(o); });
    m._states.push(r.state);
    m._cities.push(r.city);
    m._districts.push(r.district);
    m.gst = r2(num(m.gst) + num(r.gst));
    m.amount = r2(m.amount + r.amount);
    if (r.cmdApprovedOn && (!m.cmdApprovedOn || r.cmdApprovedOn > m.cmdApprovedOn)) m.cmdApprovedOn = r.cmdApprovedOn;
  });
  const clean = (arr) => joinUnique(arr.filter((v) => v && v !== "-")) || "-";
  return [...map.values()].map(({ _states, _cities, _districts, ...m }) => ({
    ...m,
    sites: (m.sites = [...m.sites].sort((a, b) => a.code.localeCompare(b.code))),
    mediaCode: joinAll(m.sites.map((s) => s.code)) || m.mediaCode,
    mediaName: joinAll(m.sites.map((s) => s.name)) || m.mediaName,
    mediaType: joinAll(m.sites.map((s) => s.type)) || m.mediaType,
    state: clean(_states),
    city: clean(_cities),
    district: clean(_districts),
    landowners: m.ownerList.join(", ") || "-",
  }));
}

/** groups in card-tooltip order: Bill (by bill month), New Bill, Advance → [{ label, kind, rows }] */
function groupRows(rows) {
  const map = new Map();
  rows.forEach((r) => {
    const key = `${r.kind}|${r.billMonth}`;
    if (!map.has(key)) map.set(key, { label: `${r.billType} – ${r.billMonth}`, kind: r.kind, monthKey: r.billMonthKey ?? 0, rows: [] });
    map.get(key).rows.push(r);
  });
  const groups = [...map.values()].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.monthKey - b.monthKey);
  groups.forEach((g) => g.rows.sort((a, b) => a.mediaCode.localeCompare(b.mediaCode) || a.mediaName.localeCompare(b.mediaName)));
  return groups;
}

const siteCount = (rows) => new Set(rows.flatMap((r) => r.faceKeys)).size;
const summarizeGroups = (groups) => groups.map((g) => ({
  label: g.label, bills: g.rows.length, sites: siteCount(g.rows), amount: r2(g.rows.reduce((a, r) => a + r.amount, 0)),
}));

// ── Excel (same design as the Generated Bills Excel) ──────────────────────────
const HEADER_ROW = 3;
const FREEZE_ROWS = 4;
const FREEZE_COLS = 2; // ✅ CHANGED — S.No + Media Code (was 3 with the empty Month column)

function buildSheet({ title, periodText, periodLabel, groups }) {
  // ✅ CHANGED — Month (always empty) and Bill No removed; GST Amount added before the Approved Amount
  const headers = [
    "S.No", "Media Code", "Media Name", "Media Type", "State", "City", "District / Town",
    "Total Landowners", "Landowner Name", "Bill Type", "Bill Month", "CMD Approved On", "GST Amount (₹)", "Approved Amount (₹)",
  ];
  const LAST_COL = headers.length - 1;
  const COL_COUNT = 11; // CMD Approved On column holds "N bill(s)" on total rows
  const COL_GST = 12;
  const COL_AMOUNT = LAST_COL;
  const LAST_INFO_COL = 6; // total labels merged over S.No … District / Town
  const blankRow = (first) => [first, ...Array(LAST_COL).fill("")];
  const NOTE = "Note: Bills approved by CMD in this month — the same amount as the Dashboard \"Approved\" card. Bill = this month's and past months' bills approved in the month (per face); New Bill / Advance = rent-revision bills approved in the month (rent + GST). GST Amount = the GST included in the Approved Amount.";

  const styleHeader = { fill: { fgColor: { rgb: "002D62" } }, font: { color: { rgb: "FFFFFF" }, bold: true }, alignment: { horizontal: "center", vertical: "center", wrapText: true }, border: { top: { style: "thin" }, bottom: { style: "thin" } } };
  const styleMonthHeader = { fill: { fgColor: { rgb: "E9F0FD" } }, font: { color: { rgb: "002D62" }, bold: true }, alignment: { vertical: "center", wrapText: true }, border: { bottom: { style: "thin", color: { rgb: "D1D4D7" } } } };
  const styleTotalRow = (isEven) => ({ fill: { fgColor: { rgb: isEven ? "003399" : "38761D" } }, font: { color: { rgb: "FFFFFF" }, bold: true }, alignment: { horizontal: "center", vertical: "center", wrapText: true } });
  const styleGrandTotal = { fill: { fgColor: { rgb: "002D62" } }, font: { color: { rgb: "FFFFFF" }, bold: true }, alignment: { horizontal: "center", vertical: "center", wrapText: true } };
  const styleData = { border: { bottom: { style: "thin", color: { rgb: "D1D4D7" } } } };
  const styleNote = { font: { bold: true, italic: true, color: { rgb: "C00000" } }, alignment: { horizontal: "left", vertical: "center", wrapText: true } };
  // Indian grouping (₹ 69,71,509) — Excel ignores "#,##,##0", so lakh / crore commas come from conditional sections
  const numFormat = '[>=10000000]"₹ "##","##","##","##0;[>=100000]"₹ "##","##","##0;"₹ "##,##0';

  const aoa = [];
  const merges = [];
  aoa.push(blankRow(title));
  merges.push({ s: { r: 0, c: 0 }, e: { r: 0, c: LAST_COL } });
  aoa.push(blankRow(`Report Period: ${periodText}`));
  merges.push({ s: { r: 1, c: 0 }, e: { r: 1, c: LAST_COL } });
  aoa.push(blankRow(NOTE));
  merges.push({ s: { r: 2, c: 0 }, e: { r: 2, c: LAST_COL } });
  aoa.push(headers);

  const groupHeaderRows = new Set();
  const groupTotalRows = new Set();
  const dataRows = new Set();
  let grand = 0;
  let grandGst = 0;
  let grandCount = 0;
  groups.forEach(({ label, rows }) => {
    groupHeaderRows.add(aoa.length);
    merges.push({ s: { r: aoa.length, c: 0 }, e: { r: aoa.length, c: LAST_COL } });
    aoa.push(blankRow(`🗓️ ${label.toUpperCase()}`));
    let total = 0;
    let totalGst = 0;
    rows.forEach((r, i) => {
      dataRows.add(aoa.length);
      aoa.push([
        i + 1, r.mediaCode, r.mediaName, r.mediaType, r.state, r.city, r.district,
        (r.ownerList || []).length, r.landowners, r.billType, r.billMonth, r.cmdApprovedOn ? formatDMY(r.cmdApprovedOn) : "-", r.gst || 0, r.amount,
      ]);
      total += r.amount;
      totalGst += r.gst || 0;
    });
    groupTotalRows.add(aoa.length);
    const totalRow = blankRow(`${label.toUpperCase()} TOTAL`);
    totalRow[COL_COUNT] = `${rows.length} bill(s)`;
    totalRow[COL_GST] = r2(totalGst);
    totalRow[COL_AMOUNT] = r2(total);
    merges.push({ s: { r: aoa.length, c: 0 }, e: { r: aoa.length, c: LAST_INFO_COL } });
    aoa.push(totalRow);
    aoa.push([]);
    grand += total;
    grandGst += totalGst;
    grandCount += rows.length;
  });
  if (!grandCount) {
    merges.push({ s: { r: aoa.length, c: 0 }, e: { r: aoa.length, c: LAST_COL } });
    aoa.push(blankRow("No bills approved in this period"));
    aoa.push([]);
  }
  const grandIdx = aoa.length;
  const grandRow = blankRow(`GRAND TOTAL (${periodLabel})`);
  grandRow[COL_COUNT] = `${grandCount} bill(s)`;
  grandRow[COL_GST] = r2(grandGst);
  grandRow[COL_AMOUNT] = r2(grand);
  merges.push({ s: { r: grandIdx, c: 0 }, e: { r: grandIdx, c: LAST_INFO_COL } });
  aoa.push(grandRow);

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws.A1.s = { fill: { fgColor: { rgb: "FFFFFF" } }, font: { size: 18, bold: true, color: { rgb: "002D62" } }, alignment: { horizontal: "center", vertical: "center", wrapText: true } };
  ws.A2.s = { fill: { fgColor: { rgb: "002D62" } }, font: { color: { rgb: "FFFFFF" }, bold: true }, alignment: { horizontal: "center", vertical: "center", wrapText: true } };
  ws.A3.s = styleNote;

  const centered = new Set([0, 3, 7, 9, 10, COL_COUNT, COL_GST, COL_AMOUNT]);
  const money = new Set([COL_GST, COL_AMOUNT]);
  let groupCounter = 0;
  for (let r = HEADER_ROW; r < aoa.length; r++) {
    for (let c = 0; c <= LAST_COL; c++) {
      const addr = XLSX.utils.encode_cell({ r, c });
      if (!ws[addr]) continue;
      if (r === HEADER_ROW) ws[addr].s = styleHeader;
      else if (groupHeaderRows.has(r)) ws[addr].s = styleMonthHeader;
      else if (groupTotalRows.has(r)) {
        ws[addr].s = styleTotalRow(groupCounter % 2 === 0);
        if (money.has(c)) ws[addr].z = numFormat;
        if (c === LAST_COL) groupCounter++;
      } else if (r === grandIdx) {
        ws[addr].s = styleGrandTotal;
        if (money.has(c)) ws[addr].z = numFormat;
      } else if (dataRows.has(r)) {
        ws[addr].s = { ...styleData, alignment: { vertical: "center", wrapText: true, horizontal: centered.has(c) ? "center" : "left" } };
        if (money.has(c)) ws[addr].z = numFormat;
      }
    }
  }

  ws["!merges"] = merges;
  // ✅ CHANGED — frozen: S.No + Media Code (the empty Month column is gone)
  ws["!freeze"] = { xSplit: String(FREEZE_COLS), ySplit: String(FREEZE_ROWS), topLeftCell: `C${FREEZE_ROWS + 1}`, activePane: "bottomRight", state: "frozen" };
  ws["!views"] = [{ state: "frozen", xSplit: FREEZE_COLS, ySplit: FREEZE_ROWS, topLeftCell: `C${FREEZE_ROWS + 1}`, activePane: "bottomRight" }];
  ws["!cols"] = [
    { wch: 8 }, { wch: 24 }, { wch: 40 }, { wch: 18 }, { wch: 16 }, { wch: 16 }, { wch: 18 },
    { wch: 12 }, { wch: 35 }, { wch: 14 }, { wch: 18 }, { wch: 18 }, { wch: 18 }, { wch: 22 },
  ];
  ws["!rows"] = [{ hpt: 35 }, { hpt: 25 }, { hpt: 35 }, { hpt: 35 }];
  return ws;
}

function periodTexts(k) {
  const first = new Date(Date.UTC(Math.floor(k / 12), k % 12, 1));
  const last = new Date(Date.UTC(Math.floor(k / 12), (k % 12) + 1, 0));
  return { periodText: `${formatDMY(first)} to ${formatDMY(last)}`, periodLabel: monthLabelOfKey(k) };
}

/** rows → xlsx Buffer ("Approved Bills" sheet) */
function buildApprovedBillsWorkbook({ groups, monthKey: k }, deps = {}) {
  const freeze = deps.freezeHeaderInXlsxBuffer
    || require("../controllers/Admin/MediaOnboardingController/RentalOOHExcelController").freezeHeaderInXlsxBuffer; // lazy
  const { periodText, periodLabel } = periodTexts(k);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, buildSheet({ title: `APPROVED BILLS REPORT — ${periodLabel.toUpperCase()}`, periodText, periodLabel, groups }), "Approved Bills");
  return freeze(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }), FREEZE_ROWS, FREEZE_COLS);
}

/**
 * Approved card rows of one month, from the Dashboard's own computation (DashboardExtras.computeRental).
 * docs = every site (the dashboard uses the sites with an active face).
 */
function collectApprovedBills(docs, k, deps = {}) {
  const X = deps.dashboard || require("../controllers/Admin/DashboardController/DashboardExtras"); // lazy
  const parsed = X.parseFilters({ month: monthParamOfKey(k) });
  const active = (docs || []).filter((d) => (d.mediaDetails || []).some((f) => Number(f.status) === 1));
  const rows = [];
  X.computeRental(active, parsed.range, parsed.filters, { pendingRevisions: [], onApprovedRow: (x) => rows.push(toRow(x)) });
  return mergeSameBill(rows); // ✅ CHANGED — one row per bill (several sites → comma separated)
}

/** load the sites and build the report of one month (default: previous month) */
async function generateApprovedBillsReport({ monthKey: k }, deps = {}) {
  const Media = deps.Media || require("../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema");
  const docs = deps.docs || await Media.find({}).lean(); // same documents as the Dashboard (loadDocs)
  const rows = collectApprovedBills(docs, k, deps);
  const groups = groupRows(rows);
  const buffer = buildApprovedBillsWorkbook({ groups, monthKey: k }, deps);
  const { periodText, periodLabel } = periodTexts(k);
  return {
    buffer,
    fileName: `Approved_Bills_${periodLabel.replace(/\s+/g, "_")}.xlsx`,
    periodText,
    periodLabel,
    summary: {
      groups: summarizeGroups(groups),
      total: { bills: rows.length, sites: siteCount(rows), amount: r2(rows.reduce((a, r) => a + r.amount, 0)) },
    },
  };
}

module.exports = {
  parseMonthYear,
  previousMonthKey,
  monthLabelOfKey,
  periodTexts,
  toRow,
  mergeSameBill,
  groupRows,
  collectApprovedBills,
  buildApprovedBillsWorkbook,
  generateApprovedBillsReport,
};
