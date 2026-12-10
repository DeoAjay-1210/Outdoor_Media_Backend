// ─────────────────────────────────────────────────────────────
// ✅ NEW — CMD Approved – UTR Pending Report (Excel + monthly mail)
//
// Bills the CMD has approved but whose payment (UTR / ledger entry) is not entered yet —
// exactly the Ledger screen "CMD Approved" filter (landOwnerMasterController: isDueApprovedByCmd
// + NOT isCmdDueFullySettled), every month up to the current month — plus New Bill / Advance bills
// (media.arrearsDue[], CMD approved) whose rent / GST is not paid yet (any month).
// Two sheets:
//   Rent Pending — a bill whose rent is not entered for every owner / required mode (Cash / Online)
//   GST Pending  — GST hold (withGst 1): unpaid GST balance rows of the bill;
//                  Direct GST (withGst 2): paid with the rent → pending while the rent is pending
// A bill with both pending is in both sheets; rent entered → only its GST stays (GST sheet).
// Read only — nothing is written to the database.
// ─────────────────────────────────────────────────────────────
const XLSX = require("xlsx-js-style");

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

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
const pad = (n) => String(n).padStart(2, "0");
const formatDMY = (d) => (d ? `${pad(d.getUTCDate())}-${MONTH_NAMES[d.getUTCMonth()]}-${d.getUTCFullYear()}` : "-"); // ✅ CHANGED — month in words: 01-November-2026
const joinUnique = (arr) => [...new Set(arr.map((v) => text(v)).filter(Boolean))].join(", ");
const DAY_MS = 24 * 60 * 60 * 1000;

// "November 2026" → month key, else null
const monthKeyOfLabel = (label) => {
  const parts = text(label).split(/\s+/);
  if (parts.length < 2) return null;
  const idx = MONTH_NAMES.findIndex((n) => n.slice(0, 3).toLowerCase() === parts[0].slice(0, 3).toLowerCase());
  const year = Number(parts[1]);
  return idx === -1 || !year ? null : monthKey(year, idx);
};
const billMonthKey = (due) => {
  const k = monthKeyOfLabel(due?.dueMonth);
  if (k !== null) return k;
  const d = toDate(due?.dueDate);
  return d ? monthKeyOfDate(d) : null;
};

// same rule as the Ledger "CMD Approved" filter (landOwnerMasterController.isDueApprovedByCmd)
const isDueApprovedByCmd = (due) =>
  Number(due?.approvalStatus) === 3 &&
  (due?.approvalSteps || []).some((s) => Number(s.role) === 3 && Number(s.status) === 2);

const cmdApprovedOn = (due) => {
  const step = (due?.approvalSteps || []).find((s) => Number(s.role) === 3 && Number(s.status) === 2 && s.approvedAt);
  return toDate(step?.approvedAt) || toDate(due?.ownerApprovalDate);
};

// rent of one bill (withGst 2: netPayable already includes the GST) — same as the Generated Bills Excel
const billRentOf = (b) => (Number(b.withGst) === 2 ? Math.max(0, num(b.netPayable) - num(b.gstAmount)) : num(b.netPayable));

const gstRowPaid = (r) => !!(r && (r.isPaid || text(r.utrNumber) !== ""));

// same landowner identity as the Ledger *LandOwners counts
const ownerKeyOf = (media, o) => (o.landOwnerMasterId ? String(o.landOwnerMasterId) : `${idOf(media._id)}_${String(o._id || o.name || "")}`);

const MODE_LABEL = { cash: "Cash", online: "Online" };
const modeLabel = (m) => MODE_LABEL[String(m).toLowerCase()] || text(m);

function defaultHelpers() {
  const L = require("../controllers/Admin/landOwnerMasterController/landOwnerMasterController"); // lazy: big controller
  const N = require("../controllers/Admin/MediaOnboardingController/LedgerNew2Controller");
  return {
    isCmdDueFullySettled: L.isCmdDueFullySettled,
    getRequiredModesShared: N.getRequiredModesShared,
    isOwnerModePaidForCycle: N.isOwnerModePaidForCycle,
    siteBill: require("../controllers/Admin/MediaOnboardingController/RentalDueNew2Controller").siteBillForOverdue,
  };
}

/**
 * docs = sites with an active face (ledger, ledgerHistory, gstBalanceHistory, rentalDue, landOwners, mediaDetails)
 * → { rent: [row], gst: [row], landlords: Set } — bills of months up to `uptoKey` (default: current month)
 */
function collectCmdApprovedUnpaid(docs, { uptoKey, now = new Date() } = {}, deps = {}) {
  const H = { ...defaultHelpersOnce(deps), ...(deps.helpers || {}) };
  const limit = uptoKey ?? monthKeyOfDate(now);
  const rent = [];
  const gst = [];
  const landlords = new Set();

  (docs || []).forEach((media) => {
    const faces = media.mediaDetails || [];
    const activeFaces = faces.filter((f) => Number(f.status) === 1);
    if (!activeFaces.length) return;
    const owners = media.landOwners || [];
    // combined site (one bill for every face) → one row per month, like the Generated Bills Excel
    const isCombined = Number(media.siteBillMode) === 1 || (faces.length > 0 && Number(faces[0].siteBillMode) === 1);
    const dueIds = new Set((media.rentalDue || []).map((d) => idOf(d._id)));

    // CMD-approved, not settled bills (Ledger "CMD Approved" filter) → row groups
    const groups = new Map();
    (media.rentalDue || []).forEach((due) => {
      if (!isDueApprovedByCmd(due)) return;
      const k = billMonthKey(due);
      if (k === null || k > limit) return;
      if (H.isCmdDueFullySettled(media, owners, due)) return;
      const face = due.mediaDetailId ? faces.find((f) => idOf(f._id) === idOf(due.mediaDetailId)) : null;
      if (due.mediaDetailId && (!face || Number(face.status) !== 1)) return; // removed / inactive face (not on the Ledger either)
      const rowKey = `${isCombined || !face ? "site" : idOf(face._id)}|${k}`;
      if (!groups.has(rowKey)) groups.set(rowKey, { k, faceIds: new Set(), dues: [] });
      const g = groups.get(rowKey);
      const faceId = face ? idOf(face._id) : "site";
      if (g.faceIds.has(faceId)) return; // duplicate stored bill of the same face and month
      g.faceIds.add(faceId);
      g.dues.push(due);
    });

    const usedGstRows = new Set();
    [...groups.values()].sort((a, b) => a.k - b.k).forEach(({ k, faceIds, dues }) => {
      // faces with a bill in this row (a site-level bill without a face → every active face)
      const shown = faceIds.has("site") ? activeFaces : activeFaces.filter((f) => faceIds.has(idOf(f._id)));
      const first = dues[0];
      owners.forEach((o) => landlords.add(ownerKeyOf(media, o)));
      const approvedAt = dues.map(cmdApprovedOn).filter(Boolean).sort((a, b) => b - a)[0] || null;
      const base = {
        billMonth: text(first.dueMonth) || `${MONTH_NAMES[k % 12]} ${Math.floor(k / 12)}`,
        billMonthKey: k,
        faceKeys: shown.map((f) => `${idOf(media._id)}_${idOf(f._id)}`),
        ownerKeys: owners.map((o) => ownerKeyOf(media, o)),
        mediaCode: joinUnique(shown.map((f) => f.mediaCode)) || "-",
        mediaName: joinUnique(shown.map((f) => f.mediaName)) || "-",
        mediaType: joinUnique(shown.map((f) => f.mediaType)) || "-",
        state: joinUnique(shown.map((f) => f.state)) || "-",
        city: joinUnique(shown.map((f) => f.city)) || "-",
        district: joinUnique(shown.map((f) => f.district)) || "-",
        billNo: joinUnique(dues.map((d) => d.adinn_ooh_bills || d.billNo)) || "-",
        billDate: dues.map((d) => toDate(d.dueDate)).filter(Boolean).sort((a, b) => a - b)[0] || null,
        cmdApprovedOn: approvedAt,
        daysPending: approvedAt ? Math.max(0, Math.floor((now.getTime() - approvedAt.getTime()) / DAY_MS)) : null,
      };

      // rent: owners / required modes (Cash / Online) without a ledger entry for this cycle
      const cycle = base.billDate;
      const pendingOwners = cycle
        ? owners
            .map((o) => ({
              name: text(o.name) || "-",
              modes: (H.getRequiredModesShared(Number(o.paymentCategory || 1)) || []).filter((m) => !H.isOwnerModePaidForCycle(media, o, m, cycle)),
            }))
            .filter((x) => x.modes.length)
        : owners.map((o) => ({ name: text(o.name) || "-", modes: [] }));
      const rentPending = pendingOwners.length > 0;
      // combined site: the bill is stored per face (each share rounded) → the whole bill (e.g. ₹1,99,999 → ₹2,00,000)
      // when the difference is only rounding (≤ 1 per stored row) — same rule as the Generated Bills Excel
      let rentSum = dues.reduce((s, d) => s + billRentOf(d), 0);
      let directGstSum = dues.filter((d) => Number(d.withGst) === 2).reduce((s, d) => s + num(d.gstAmount), 0);
      if (dues.length > 1 && typeof H.siteBill === "function" && base.billDate) {
        let whole = null;
        try { whole = H.siteBill(media, base.billDate); } catch (e) { whole = null; }
        if (whole) {
          if (Math.abs(num(whole.rent) - rentSum) <= dues.length) rentSum = num(whole.rent);
          if (directGstSum > 0 && Math.abs(num(whole.gst) - directGstSum) <= dues.length) directGstSum = num(whole.gst);
        }
      }
      if (rentPending) {
        rent.push({
          ...base,
          kind: "bill",
          billType: "Bill",
          landowners: joinUnique(pendingOwners.map((x) => x.name)) || "-",
          pendingMode: joinUnique(pendingOwners.flatMap((x) => x.modes.map(modeLabel))) || "-",
          amount: r2(rentSum),
        });
      }

      // GST hold (withGst 1): unpaid GST balance rows of these bills (rows not tagged to a stored bill: once per site / month)
      let gstAmount = 0;
      const gstTypes = [];
      const gstOwners = [];
      const holdDues = dues.filter((d) => Number(d.withGst) === 1);
      if (holdDues.length) {
        const ids = new Set(holdDues.map((d) => idOf(d._id)));
        const months = new Set(holdDues.map((d) => d.dueMonth));
        const rows = (media.gstBalanceHistory || []).filter((r) =>
          r && months.has(r.dueMonth) && !gstRowPaid(r) && !usedGstRows.has(idOf(r._id)) &&
          (!r.rentalDueId || ids.has(idOf(r.rentalDueId)) || !dueIds.has(idOf(r.rentalDueId))));
        rows.forEach((r) => {
          usedGstRows.add(idOf(r._id));
          gstAmount += Math.max(0, num(r.gstAmount) - num(r.paidAmount));
          gstOwners.push(r.ownerName);
        });
        if (rows.length) gstTypes.push("GST Hold");
      }
      // Direct GST (withGst 2): paid together with the rent → pending while the rent is pending
      const directDues = dues.filter((d) => Number(d.withGst) === 2 && num(d.gstAmount) > 0);
      if (rentPending && directDues.length) {
        gstAmount += directGstSum;
        gstTypes.push("Direct GST (with rent)");
        pendingOwners.forEach((x) => gstOwners.push(x.name));
      }
      if (gstTypes.length) {
        gst.push({
          ...base,
          kind: "bill",
          billType: "Bill",
          landowners: joinUnique(gstOwners) || joinUnique(owners.map((o) => o.name)) || "-",
          gstType: gstTypes.join(", "),
          amount: r2(gstAmount),
        });
      }
    });

    // ✅ New Bill / Advance (media.arrearsDue[], CMD approved on creation): payments live on the bill
    // (owners[].paidCash / paidOnline, rentPaid / gstPaid, payments[]) — not in the ledger
    collectArrears(media, activeFaces, now).forEach(({ rentRow, gstRow, ownerKeys }) => {
      if (rentRow) rent.push(rentRow);
      if (gstRow) gst.push(gstRow);
      if (rentRow || gstRow) ownerKeys.forEach((k) => landlords.add(k));
    });
  });
  return { rent, gst, landlords };
}

// ── New Bill / Advance (media.arrearsDue[]) ──────────────────────────────────
const ARREARS_LABEL = { arrears: "New Bill", advance: "Advance" };
const ownerMatches = (o, id) => text(id) !== "" && (text(id) === idOf(o.landOwnerId) || text(id) === idOf(o.landOwnerMasterId));
const arrearsModeAmount = (o, mode) => num(mode === "Cash" ? o.cashAmount : o.onlineAmount);
// same rule as utils/pendingArrearsUtrBills (owner flag, or a rental payment of that owner and mode)
const arrearsModePaid = (bill, o, mode) =>
  (mode === "Cash" ? o.paidCash : o.paidOnline) === true ||
  (bill.payments || []).some((p) => p && p.type === "rental" && p.paymentMode === mode && ownerMatches(o, p.landOwnerId));
// withGst of an arrears bill: its own, else the parent bill's (utils/rentRevisionArrears.effectiveWithGst)
const arrearsWithGst = (bill, media) => {
  const own = num(bill.withGst);
  if (own > 0) return own;
  const parent = (media.rentalDue || []).find((d) => idOf(d._id) === idOf(bill.parentRentalDueId));
  return num(parent && parent.withGst);
};

function collectArrears(media, activeFaces, now) {
  const faces = media.mediaDetails || [];
  const out = [];
  (media.arrearsDue || []).forEach((b) => {
    if (!b || (b.type !== "arrears" && b.type !== "advance")) return;
    if (num(b.approvalStatus || 3) !== 3) return; // CMD approved (created on CMD approval)
    const face = b.mediaDetailId ? faces.find((f) => idOf(f._id) === idOf(b.mediaDetailId)) : null;
    if (b.mediaDetailId && (!face || Number(face.status) !== 1)) return;
    const shown = face ? [face] : activeFaces;
    const billOwners = (b.owners || []).filter(Boolean);
    const siteOwner = (o) => (media.landOwners || []).find((x) => ownerMatches(o, x._id) || (x.landOwnerMasterId && ownerMatches(o, x.landOwnerMasterId))) || {};
    const ownerName = (o) => text(o.landOwnerName) || text(siteOwner(o).name) || "-";
    // same landlord identity as the Ledger counts: the site owner's (master id, else site_owner)
    const ownerKeys = billOwners.map((o) => {
      const so = siteOwner(o);
      if (so._id || so.landOwnerMasterId) return ownerKeyOf(media, so);
      return o.landOwnerMasterId ? idOf(o.landOwnerMasterId) : `${idOf(media._id)}_${idOf(o.landOwnerId)}`;
    });

    // rent: owner modes with an amount and no payment yet
    const pendingOwners = billOwners
      .map((o) => ({ name: ownerName(o), modes: ["Cash", "Online"].filter((md) => arrearsModeAmount(o, md) > 0 && !arrearsModePaid(b, o, md)) }))
      .filter((x) => x.modes.length);
    const rentLeft = Math.max(0, num(b.netPayable) - num(b.rentPaid));
    const rentPending = pendingOwners.length > 0 && rentLeft > 0;
    const gstLeft = Math.max(0, num(b.gstAmount) - num(b.gstPaid));
    const withGst = arrearsWithGst(b, media);
    if (!rentPending && gstLeft <= 0) return;

    const approvedAt = toDate(b.ownerApprovalDate) || toDate(b.createdAt);
    const k = billMonthKey(b) ?? (approvedAt ? monthKeyOfDate(approvedAt) : 0);
    const kind = b.type === "advance" ? "advance" : "newBill";
    const base = {
      kind,
      billType: ARREARS_LABEL[b.type],
      billMonth: text(b.dueMonth) || `${MONTH_NAMES[k % 12]} ${Math.floor(k / 12)}`,
      billMonthKey: k,
      faceKeys: shown.map((f) => `${idOf(media._id)}_${idOf(f._id)}`),
      ownerKeys,
      mediaCode: joinUnique(shown.map((f) => f.mediaCode)) || "-",
      mediaName: joinUnique(shown.map((f) => f.mediaName)) || "-",
      mediaType: joinUnique(shown.map((f) => f.mediaType)) || "-",
      state: joinUnique(shown.map((f) => f.state)) || "-",
      city: joinUnique(shown.map((f) => f.city)) || "-",
      district: joinUnique(shown.map((f) => f.district)) || "-",
      billNo: text(b.adinn_ooh_bills) || "-",
      billDate: toDate(b.dueDate),
      cmdApprovedOn: approvedAt,
      daysPending: approvedAt ? Math.max(0, Math.floor((now.getTime() - approvedAt.getTime()) / DAY_MS)) : null,
    };
    const rentRow = rentPending
      ? {
          ...base,
          landowners: joinUnique(pendingOwners.map((x) => x.name)) || "-",
          pendingMode: joinUnique(pendingOwners.flatMap((x) => x.modes)) || "-",
          amount: r2(rentLeft),
        }
      : null;
    // GST: Direct GST (withGst 2) is paid with the rent → pending while the rent is pending; otherwise GST hold
    let gstRow = null;
    if (gstLeft > 0 && (withGst !== 2 || rentPending)) {
      gstRow = {
        ...base,
        landowners: (withGst === 2 ? joinUnique(pendingOwners.map((x) => x.name)) : joinUnique(billOwners.map(ownerName))) || "-",
        gstType: withGst === 2 ? "Direct GST (with rent)" : "GST Hold",
        amount: r2(gstLeft),
      };
    }
    out.push({ rentRow, gstRow, ownerKeys });
  });
  return out;
}

let cachedHelpers = null;
function defaultHelpersOnce(deps) {
  if (deps.helpers && deps.helpers.isCmdDueFullySettled) return {};
  if (!cachedHelpers) cachedHelpers = defaultHelpers();
  return cachedHelpers;
}

const KIND_ORDER = { bill: 0, newBill: 1, advance: 2 };
/** rows → groups: Bill by bill month (oldest first), then New Bill, then Advance; rows by media code */
function groupByMonth(rows) {
  const map = new Map();
  rows.forEach((r) => {
    const kind = r.kind || "bill";
    const key = `${kind}|${r.billMonthKey}`;
    if (!map.has(key)) map.set(key, { label: `${r.billType || "Bill"} – ${r.billMonth}`, kind, monthKey: r.billMonthKey, rows: [] });
    map.get(key).rows.push(r);
  });
  const groups = [...map.values()].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.monthKey - b.monthKey);
  groups.forEach((g) => g.rows.sort((a, b) => a.mediaCode.localeCompare(b.mediaCode) || a.mediaName.localeCompare(b.mediaName)));
  return groups;
}

const totalsOf = (rows) => ({
  bills: rows.length,
  sites: new Set(rows.flatMap((r) => r.faceKeys)).size,
  landlords: new Set(rows.flatMap((r) => r.ownerKeys)).size,
  amount: r2(rows.reduce((s, r) => s + r.amount, 0)),
});

// ── Excel (same design as the Generated Bills / Approved Bills Excel) ─────────
const HEADER_ROW = 3;
const FREEZE_ROWS = 4;
// Indian grouping (₹ 69,71,509) — Excel ignores "#,##,##0", so lakh / crore commas come from conditional sections
const NUM_FORMAT = '[>=10000000]"₹ "##","##","##","##0;[>=100000]"₹ "##","##","##0;"₹ "##,##0';

function buildSheet({ title, asOnText, note, typeHeader, typeOf, amountHeader, groups }) {
  const headers = [
    "S.No", "Bill Month", "Media Code", "Media Name", "Media Type", "State", "City", "District / Town",
    "Landowner Name", "Bill Type", typeHeader, "Bill No", "Bill Date", "CMD Approved On", "Days Since CMD Approval", amountHeader,
  ];
  const LAST_COL = headers.length - 1;
  const COL_COUNT = 14; // "N bill(s)" on total rows
  const COL_AMOUNT = LAST_COL;
  const blankRow = (first) => [first, ...Array(LAST_COL).fill("")];

  const styleHeader = { fill: { fgColor: { rgb: "002D62" } }, font: { color: { rgb: "FFFFFF" }, bold: true }, alignment: { horizontal: "center", vertical: "center", wrapText: true }, border: { top: { style: "thin" }, bottom: { style: "thin" } } };
  const styleMonthHeader = { fill: { fgColor: { rgb: "E9F0FD" } }, font: { color: { rgb: "002D62" }, bold: true }, alignment: { vertical: "center", wrapText: true }, border: { bottom: { style: "thin", color: { rgb: "D1D4D7" } } } };
  const styleTotalRow = (isEven) => ({ fill: { fgColor: { rgb: isEven ? "003399" : "38761D" } }, font: { color: { rgb: "FFFFFF" }, bold: true }, alignment: { horizontal: "center", vertical: "center", wrapText: true } });
  const styleGrandTotal = { fill: { fgColor: { rgb: "002D62" } }, font: { color: { rgb: "FFFFFF" }, bold: true }, alignment: { horizontal: "center", vertical: "center", wrapText: true } };
  const styleData = { border: { bottom: { style: "thin", color: { rgb: "D1D4D7" } } } };
  const styleNote = { font: { bold: true, italic: true, color: { rgb: "C00000" } }, alignment: { horizontal: "left", vertical: "center", wrapText: true } };

  const aoa = [];
  const merges = [];
  aoa.push(blankRow(title));
  merges.push({ s: { r: 0, c: 0 }, e: { r: 0, c: LAST_COL } });
  aoa.push(blankRow(`As On: ${asOnText}`));
  merges.push({ s: { r: 1, c: 0 }, e: { r: 1, c: LAST_COL } });
  aoa.push(blankRow(note));
  merges.push({ s: { r: 2, c: 0 }, e: { r: 2, c: LAST_COL } });
  aoa.push(headers);

  const groupHeaderRows = new Set();
  const groupTotalRows = new Set();
  const dataRows = new Set();
  let grand = 0;
  let grandCount = 0;
  groups.forEach(({ label, rows }) => {
    groupHeaderRows.add(aoa.length);
    merges.push({ s: { r: aoa.length, c: 0 }, e: { r: aoa.length, c: LAST_COL } });
    aoa.push(blankRow(`🗓️ ${label.toUpperCase()}`));
    let total = 0;
    rows.forEach((r, i) => {
      dataRows.add(aoa.length);
      aoa.push([
        i + 1, r.billMonth, r.mediaCode, r.mediaName, r.mediaType, r.state, r.city, r.district,
        r.landowners, r.billType || "Bill", typeOf(r), r.billNo, formatDMY(r.billDate), formatDMY(r.cmdApprovedOn),
        r.daysPending === null ? "-" : r.daysPending, r.amount,
      ]);
      total += r.amount;
    });
    groupTotalRows.add(aoa.length);
    const totalRow = blankRow(`${label.toUpperCase()} TOTAL`);
    totalRow[COL_COUNT] = `${rows.length} bill(s)`;
    totalRow[COL_AMOUNT] = r2(total);
    merges.push({ s: { r: aoa.length, c: 0 }, e: { r: aoa.length, c: 7 } });
    aoa.push(totalRow);
    aoa.push([]);
    grand += total;
    grandCount += rows.length;
  });
  if (!grandCount) {
    merges.push({ s: { r: aoa.length, c: 0 }, e: { r: aoa.length, c: LAST_COL } });
    aoa.push(blankRow("Nothing pending"));
    aoa.push([]);
  }
  const grandIdx = aoa.length;
  const grandRow = blankRow("GRAND TOTAL");
  grandRow[COL_COUNT] = `${grandCount} bill(s)`;
  grandRow[COL_AMOUNT] = r2(grand);
  merges.push({ s: { r: grandIdx, c: 0 }, e: { r: grandIdx, c: 7 } });
  aoa.push(grandRow);

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws.A1.s = { fill: { fgColor: { rgb: "FFFFFF" } }, font: { size: 18, bold: true, color: { rgb: "002D62" } }, alignment: { horizontal: "center", vertical: "center", wrapText: true } };
  ws.A2.s = { fill: { fgColor: { rgb: "002D62" } }, font: { color: { rgb: "FFFFFF" }, bold: true }, alignment: { horizontal: "center", vertical: "center", wrapText: true } };
  ws.A3.s = styleNote;

  const centered = new Set([0, 1, 4, 9, 10, 12, 13, 14, COL_AMOUNT]);
  let groupCounter = 0;
  for (let r = HEADER_ROW; r < aoa.length; r++) {
    for (let c = 0; c <= LAST_COL; c++) {
      const addr = XLSX.utils.encode_cell({ r, c });
      if (!ws[addr]) continue;
      if (r === HEADER_ROW) ws[addr].s = styleHeader;
      else if (groupHeaderRows.has(r)) ws[addr].s = styleMonthHeader;
      else if (groupTotalRows.has(r)) {
        ws[addr].s = styleTotalRow(groupCounter % 2 === 0);
        if (c === COL_AMOUNT) ws[addr].z = NUM_FORMAT;
        if (c === LAST_COL) groupCounter++;
      } else if (r === grandIdx) {
        ws[addr].s = styleGrandTotal;
        if (c === COL_AMOUNT) ws[addr].z = NUM_FORMAT;
      } else if (dataRows.has(r)) {
        ws[addr].s = { ...styleData, alignment: { vertical: "center", wrapText: true, horizontal: centered.has(c) ? "center" : "left" } };
        if (c === COL_AMOUNT) ws[addr].z = NUM_FORMAT;
      }
    }
  }

  ws["!merges"] = merges;
  ws["!freeze"] = { xSplit: "3", ySplit: String(FREEZE_ROWS), topLeftCell: `D${FREEZE_ROWS + 1}`, activePane: "bottomRight", state: "frozen" };
  ws["!views"] = [{ state: "frozen", xSplit: 3, ySplit: FREEZE_ROWS, topLeftCell: `D${FREEZE_ROWS + 1}`, activePane: "bottomRight" }];
  ws["!cols"] = [
    { wch: 8 }, { wch: 18 }, { wch: 20 }, { wch: 40 }, { wch: 18 }, { wch: 16 }, { wch: 16 }, { wch: 18 },
    { wch: 35 }, { wch: 14 }, { wch: 22 }, { wch: 26 }, { wch: 14 }, { wch: 18 }, { wch: 16 }, { wch: 20 },
  ];
  ws["!rows"] = [{ hpt: 35 }, { hpt: 25 }, { hpt: 35 }, { hpt: 35 }];
  return ws;
}

const RENT_NOTE = "Note: Bills approved by CMD whose rent is not entered yet (no UTR / ledger entry) — same as the Ledger \"CMD Approved\" filter, plus New Bill / Advance bills not paid yet. Payment Mode Pending = the owner's mode(s) still to be entered. Rent Amount = bill rent (TDS included, without GST).";
const GST_NOTE = "Note: Bills approved by CMD whose GST is not paid yet. GST Hold = GST balance of the bill not paid (no UTR). Direct GST = GST paid together with the rent — pending while the rent is pending. A bill with rent and GST pending is in both sheets.";

/** { rentGroups, gstGroups, asOnText } → xlsx Buffer (sheets "Rent Pending", "GST Pending") */
function buildWorkbook({ rentGroups, gstGroups, asOnText }, deps = {}) {
  const freeze = deps.freezeHeaderInXlsxBuffer
    || require("../controllers/Admin/MediaOnboardingController/RentalOOHExcelController").freezeHeaderInXlsxBuffer; // lazy
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, buildSheet({
    title: "CMD APPROVED – RENT UTR PENDING", asOnText, note: RENT_NOTE,
    typeHeader: "Payment Mode Pending", typeOf: (r) => r.pendingMode, amountHeader: "Rent Amount (₹)", groups: rentGroups,
  }), "Rent Pending");
  XLSX.utils.book_append_sheet(wb, buildSheet({
    title: "CMD APPROVED – GST UTR PENDING", asOnText, note: GST_NOTE,
    typeHeader: "GST Type", typeOf: (r) => r.gstType, amountHeader: "GST Amount (₹)", groups: gstGroups,
  }), "GST Pending");
  return freeze(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }), FREEZE_ROWS, 3);
}

const monthSummary = (rentGroups, gstGroups) => {
  const map = new Map();
  const add = (groups, field) => groups.forEach((g) => {
    const key = `${g.kind}|${g.monthKey}`;
    if (!map.has(key)) map.set(key, { label: g.label, kind: g.kind, monthKey: g.monthKey, rentBills: 0, rentAmount: 0, gstBills: 0, gstAmount: 0 });
    const m = map.get(key);
    m[`${field}Bills`] += g.rows.length;
    m[`${field}Amount`] = r2(m[`${field}Amount`] + g.rows.reduce((s, r) => s + r.amount, 0));
  });
  add(rentGroups, "rent");
  add(gstGroups, "gst");
  return [...map.values()]
    .sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.monthKey - b.monthKey)
    .map(({ monthKey: _k, kind: _kind, ...m }) => m);
};

/** load the sites and build the report (as on `now`, bills up to the current month) */
async function generateCmdApprovedUnpaidReport({ now = new Date() } = {}, deps = {}) {
  const Media = deps.Media || require("../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema");
  // same documents as the Ledger summary; full documents — the combined-site whole bill (siteBillForOverdue) needs them
  const docs = deps.docs || await Media.find({ "mediaDetails.status": 1 }).lean();
  const { rent, gst, landlords } = collectCmdApprovedUnpaid(docs, { now }, deps);
  const rentGroups = groupByMonth(rent);
  const gstGroups = groupByMonth(gst);
  const asOnText = formatDMY(now);
  const buffer = buildWorkbook({ rentGroups, gstGroups, asOnText }, deps);
  return {
    buffer,
    fileName: `CMD_Approved_UTR_Pending_${asOnText}.xlsx`,
    asOnText,
    summary: {
      rent: totalsOf(rent),
      gst: totalsOf(gst),
      landlords: landlords.size,
      sites: new Set([...rent, ...gst].flatMap((r) => r.faceKeys)).size,
      months: monthSummary(rentGroups, gstGroups),
    },
  };
}

module.exports = {
  isDueApprovedByCmd,
  billRentOf,
  collectCmdApprovedUnpaid,
  groupByMonth,
  totalsOf,
  buildWorkbook,
  generateCmdApprovedUnpaidReport,
};
