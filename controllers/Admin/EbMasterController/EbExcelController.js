// ─────────────────────────────────────────────────────────────
// ✅ NEW — 16 eb-excel: EB Excel download (2 sheets)
//   Sheet 1 "EB Details"        — every EB line: site, application, advance / balance, connection,
//                                 + balance distribution (who gets how much of the balance)
//   Sheet 2 "Bills Month-wise"  — every bill whose bill month is in the chosen months
//                                 (bill month = month of billToDate, IST), month as a name ("November 2026"),
//                                 amount, status; month rows + month totals + grand total
//   Design: same as the Ledger (UTR Tracker) Excel (xlsx-js-style)
//   body / query: fromMonth, toMonth ("YYYY-MM"; both optional — none = all months)
// ─────────────────────────────────────────────────────────────
const EbMaster = require("../../../models/Admin/EbMasterSchema/EbMasterSchema");
const { errorResponse } = require("../../../utils/response");
const H = require("../../../utils/licenseFlowHelpers");
const E = require("./ebHelpers");
const { freezeHeaderInXlsxBuffer } = require("../MediaOnboardingController/RentalOOHExcelController");

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const SHORT = MONTH_NAMES.map((m) => m.slice(0, 3));
const IST_MS = 330 * 60 * 1000;

const istOf = (d) => {
  const t = d ? new Date(d).getTime() : NaN;
  return Number.isFinite(t) ? new Date(t + IST_MS) : null;
};
/** "01 Nov 2026" */
const day = (d) => {
  const x = istOf(d);
  return x ? `${String(x.getUTCDate()).padStart(2, "0")} ${SHORT[x.getUTCMonth()]} ${x.getUTCFullYear()}` : "";
};
/** "01 Nov 2026, 02:05 PM" */
const dayTime = (d) => {
  const x = istOf(d);
  if (!x) return "";
  const h = x.getUTCHours();
  return `${day(d)}, ${String(h % 12 || 12).padStart(2, "0")}:${String(x.getUTCMinutes()).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
};
/** bill month key "2026-11" (IST) */
const monthKeyOf = (d) => {
  const x = istOf(d);
  return x ? `${x.getUTCFullYear()}-${String(x.getUTCMonth() + 1).padStart(2, "0")}` : "";
};
/** "November 2026" */
const monthName = (key) => {
  const [y, m] = String(key).split("-").map(Number);
  return y && m ? `${MONTH_NAMES[m - 1]} ${y}` : "";
};

const readMonth = (body, key) => {
  const v = String(body[key] ?? "").trim();
  if (!v) return "";
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(v)) throw H.badRequest(`${key} must be YYYY-MM`);
  return v;
};

const PHASES = { 1: "Single Phase", 3: "Three Phase" };
const supplyOf = (a) => a.supplyType || [a.categoryOfSupply, a.tariffApplied].filter(Boolean).join(" / ");
const codesOf = (l) => (l.faces || []).map((f) => f.mediaCode).filter(Boolean).join(", ");
/** every site name of the line, one per line: "Site A,\nSite B" */
const siteNamesOf = (l) => {
  const names = [...new Set((l.faces || []).map((f) => String(f.mediaName || "").trim()).filter(Boolean))];
  return names.join(",\n") || l.mediaName || "";
};
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const inr = (n) => `₹${round2(n).toLocaleString("en-IN")}`;
// ✅ NEW — balance distribution: receiver (+ share) and each item, one per line
//   "Paid To: Ramesh - ₹8,000 (20%)\nAD - ₹2,000 (50%)\nWireman - ₹3,000"
const distributionOf = (r) => {
  if (!r || (!r.payeeName && !(r.items || []).length)) return "";
  const pct = (p) => (Number(p) > 0 ? ` (${p}%)` : "");
  return [
    r.payeeName ? `Paid To: ${r.payeeName}${Number(r.payeeAmount) > 0 ? ` - ${inr(r.payeeAmount)}${pct(r.payeePercent)}` : ""}` : null, // ✅ CHANGED — % or fixed share
    ...(r.items || []).filter((it) => it.name || it.amount).map((it) => `${it.name || "-"} - ${inr(it.amount)}${pct(it.percent)}`),
    Number(r.meterAmount) > 0 ? `Meter - ${inr(r.meterAmount)}` : null,
  ].filter(Boolean).join("\n");
};
// ✅ NEW — advance details: who it was paid to, one per line — "Paid To: Arun\nPhone: 98…"
const advanceDetailsOf = (r) => {
  if (!r || (!r.payeeName && !r.payeePhone)) return "";
  return [`Paid To: ${r.payeeName || "-"}`, r.payeePhone ? `Phone: ${r.payeePhone}` : null].filter(Boolean).join("\n");
};

/** landowner bill: who is paid, one detail per line */
const paidToOf = (o) => (o ? [o.name, o.phone, o.bankName, o.accountNumber && `A/C: ${o.accountNumber}`, o.ifsc && `IFSC: ${o.ifsc}`].filter(Boolean).join("\n") : "");

const DETAIL_HEAD = [
  "S.No", "Site Name", "Media Codes", "City", "Entry Type", "EB Status", "Applicant Name", "Address",
  "Application Ref No.", "Application Date", "Connection / Supply Type", "Load Applied", "Phase", "Application Fee",
  "Other Amount", "Other Amount Details", "Total Amount", "Balance Amount", "Balance Distribution", "SC No.",
  "Meter No.", "Account Holder", "Bank", "Account No.", "IFSC", // ✅ CHANGED — Activated At / Created By / Created At removed
  // ✅ CHANGED — + Advance Details, + Balance Distribution; Bills / Bill Amount (selected months) removed
];
const BILL_HEAD = [
  "S.No", "Bill Month", "Site Name", "Media Codes", "SC No.", "Meter No.", "Bill From", "Bill To", "Days", "Units",
  "Amount", "Approver", "Status", "Approved At", "Entered By", "Entered At", "Remark",
  "Bill Type", "Paid To (Landowner)",
];

/** pure: lines → { details: rows[][], bills: rows[][] } — used by the download and the tests */
function buildEbExcelRows(lines, { fromMonth = "", toMonth = "" } = {}) {
  const inRange = (key) => key && (!fromMonth || key >= fromMonth) && (!toMonth || key <= toMonth);
  const billRows = [];
  const details = [];
  const bySite = (x, y) => String(x.mediaName || "").localeCompare(String(y.mediaName || ""));
  [...lines].sort(bySite).forEach((l) => {
    const a = l.application || {};
    const c = l.connection || {};
    const bills = (l.bills || []).filter((b) => b.status !== E.SKIPPED && inRange(monthKeyOf(E.billMonthDate(b)))); // skipped: nothing is paid
    bills.forEach((b) => billRows.push({ l, b, key: monthKeyOf(E.billMonthDate(b)) }));
    details.push([
      0,
      siteNamesOf(l),
      codesOf(l),
      l.city || "",
      E.ENTRY_TYPES[l.entryType] || "",
      E.ebStatusNameOf(l), // ✅ CHANGED — waiting for Rental Manager / CMD
      a.applicantName || "",
      a.address || "",
      a.applicationReferenceNo || "",
      day(a.applicationDate),
      supplyOf(a),
      a.loadApplied || "",
      PHASES[a.phase] || "",
      round2(a.applicationFee),
      round2(l.advanceRequest?.amount),
      advanceDetailsOf(l.advanceRequest), // ✅ NEW
      round2(E.overallOf(l).totalAmount), // other amount + balance
      E.overallOf(l).balanceAmount,
      E.balancesOf(l).map(distributionOf).filter(Boolean).join("\n\n"), // every balance request
      c.serviceConnectionNumber || "",
      c.meterNumber || "",
      c.accountHolderName || "",
      c.bankName || "",
      c.accountNumber || "",
      c.ifsc || "",
    ]);
  });
  details.forEach((r, i) => (r[0] = i + 1));

  // month (oldest first), then site
  billRows.sort((x, y) => x.key.localeCompare(y.key) || bySite(x.l, y.l));
  const bills = billRows.map(({ l, b, key }, i) => [
    i + 1,
    monthName(key),
    siteNamesOf(l),
    codesOf(l),
    l.connection?.serviceConnectionNumber || "",
    l.connection?.meterNumber || "",
    day(b.billFromDate),
    day(b.billToDate),
    Number(b.billDays) || 0,
    Number(b.units) || 0,
    round2(b.amount),
    E.ROLE_NAMES[b.approvalRole] || "",
    b.status === E.EXECUTIVE_PENDING ? "Waiting for Rental Executive" : b.status || "",
    b.status === "Approved" ? dayTime(b.approvedAt) : "",
    b.createdBy || "",
    dayTime(b.createdAt),
    b.remark || "",
    E.isLandownerBill(b) ? "Landowner" : "TNPDCL",
    paidToOf(b.landowner),
  ]);
  return { details, bills };
}

// ── Excel design: same look as the Ledger (UTR Tracker) Excel — navy title / period / header, note row,
//    month rows "🗓️ NOVEMBER 2026", S.No within the month, month totals (blue / green), grand total, ₹ format
const MONEY = "₹ #,##,##0";
const LINE = { bottom: { style: "thin", color: { rgb: "D1D4D7" } } };
const S = {
  title: { fill: { fgColor: { rgb: "FFFFFF" } }, font: { size: 18, bold: true, color: { rgb: "002D62" } }, alignment: { horizontal: "center", vertical: "center" } },
  period: { fill: { fgColor: { rgb: "002D62" } }, font: { color: { rgb: "FFFFFF" }, bold: true }, alignment: { horizontal: "center", vertical: "center" } },
  note: { font: { bold: true, italic: true, color: { rgb: "C00000" } }, alignment: { horizontal: "left", vertical: "center", wrapText: true } },
  head: { fill: { fgColor: { rgb: "002D62" } }, font: { color: { rgb: "FFFFFF" }, bold: true }, alignment: { horizontal: "center", vertical: "center", wrapText: true }, border: { top: { style: "thin" }, bottom: { style: "thin" } } },
  month: { fill: { fgColor: { rgb: "E9F0FD" } }, font: { color: { rgb: "002D62" }, bold: true }, alignment: { vertical: "center" }, border: LINE },
  total: (even) => ({ fill: { fgColor: { rgb: even ? "003399" : "38761D" } }, font: { color: { rgb: "FFFFFF" }, bold: true }, alignment: { horizontal: "center", vertical: "center" } }),
  grand: { fill: { fgColor: { rgb: "002D62" } }, font: { color: { rgb: "FFFFFF" }, bold: true }, alignment: { horizontal: "center", vertical: "center" } },
  none: { font: { bold: true, italic: true, color: { rgb: "C00000" } }, alignment: { horizontal: "center", vertical: "center" } },
};
const STATUS_COLOR = { Approved: "38761D", Pending: "C55A11", Rejected: "C00000" };

/** one styled sheet: rows = [{ kind, cells }], amountCols / centerCols / linkCol by column index */
// ✅ CHANGED — linkTip / statusColors: shared with the License Excel
function styledSheet(XLSX, { title, period, note, head, widths, rows, amountCols = [], centerCols = [], statusCol = -1, linkCol = -1, freezeCols = 1, linkTip = "Open file", statusColors = STATUS_COLOR }) {
  const LAST = head.length - 1;
  const blank = (first) => [first, ...Array(LAST).fill("")];
  const aoa = [blank(title), blank(period), blank(note), head];
  const kind = ["title", "period", "note", "head"];
  const merges = [0, 1, 2].map((r) => ({ s: { r, c: 0 }, e: { r, c: LAST } }));
  rows.forEach((r) => {
    aoa.push(r.cells || []);
    kind.push(r.kind);
    if (r.mergeTo !== undefined) merges.push({ s: { r: aoa.length - 1, c: 0 }, e: { r: aoa.length - 1, c: r.mergeTo === "all" ? LAST : r.mergeTo } });
  });
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  const amount = new Set(amountCols);
  const center = new Set(centerCols);
  for (let r = 0; r < aoa.length; r++) {
    for (let c = 0; c <= LAST; c++) {
      const addr = XLSX.utils.encode_cell({ r, c });
      if (!ws[addr]) continue;
      const k = kind[r];
      if (k === "title" || k === "period" || k === "note" || k === "head" || k === "month" || k === "grand" || k === "none") ws[addr].s = S[k];
      else if (k === "total0" || k === "total1") ws[addr].s = S.total(k === "total0");
      else if (k === "data") {
        ws[addr].s = { border: LINE, alignment: { vertical: "center", wrapText: c !== linkCol, horizontal: center.has(c) ? "center" : "left" } };
        if (c === statusCol) ws[addr].s.font = { bold: true, color: { rgb: statusColors[aoa[r][c]] || "000000" } };
        if (c === linkCol && aoa[r][c] && aoa[r][c] !== "-") {
          ws[addr].l = { Target: aoa[r][c], Tooltip: linkTip };
          ws[addr].s.font = { color: { rgb: "0563C1" }, underline: true };
        }
      }
      if (amount.has(c) && ["data", "total0", "total1", "grand"].includes(k) && typeof aoa[r][c] === "number") ws[addr].z = MONEY;
    }
  }
  ws["!merges"] = merges;
  ws["!cols"] = widths.map((wch) => ({ wch }));
  ws["!rows"] = [{ hpt: 35 }, { hpt: 25 }, { hpt: 22 }, { hpt: 35 }];
  ws["!views"] = [{ state: "frozen", xSplit: freezeCols, ySplit: 4, topLeftCell: XLSX.utils.encode_cell({ r: 4, c: freezeCols }), activePane: "bottomRight" }];
  return ws;
}

const dash = (row) => row.map((v) => (v === "" || v === null || v === undefined ? "-" : v));

/** workbook buffer of buildEbExcelRows() */
function ebWorkbook({ details, bills, period }) {
  const XLSX = require("xlsx-js-style");
  const AMT = BILL_HEAD.indexOf("Amount");
  const UNITS = BILL_HEAD.indexOf("Units");
  const DAYS = BILL_HEAD.indexOf("Days");
  // ── sheet 2: month by month (rows already sorted by month)
  const months = [];
  bills.forEach((r) => {
    let m = months[months.length - 1];
    if (!m || m.name !== r[1]) months.push((m = { name: r[1], list: [] }));
    m.list.push(r);
  });
  const sum = (list, c) => round2(list.reduce((t, r) => t + (Number(r[c]) || 0), 0));
  const totalRow = (label, list) => {
    const row = [label, ...Array(BILL_HEAD.length - 1).fill("")];
    row[UNITS] = sum(list, UNITS);
    row[AMT] = sum(list, AMT);
    return row;
  };
  const billRows = [];
  months.forEach((m, mi) => {
    billRows.push({ kind: "month", cells: [`🗓️ ${m.name.toUpperCase()}`], mergeTo: "all" });
    m.list.forEach((r, i) => billRows.push({ kind: "data", cells: dash([i + 1, ...r.slice(1)]) }));
    billRows.push({ kind: mi % 2 === 0 ? "total0" : "total1", cells: totalRow(`${m.name.toUpperCase()} TOTAL (${m.list.length} ${m.list.length === 1 ? "bill" : "bills"})`, m.list), mergeTo: DAYS });
    billRows.push({ kind: "gap", cells: [] });
  });
  if (bills.length) billRows.push({ kind: "grand", cells: totalRow(`GRAND TOTAL (${bills.length} ${bills.length === 1 ? "bill" : "bills"})`, bills), mergeTo: DAYS });
  else billRows.push({ kind: "none", cells: ["No EB bills found for these months"], mergeTo: "all" });

  // ── sheet 1: one row per EB line + grand total of the amount columns
  // ✅ CHANGED — bill count / amount columns removed; total = Application Fee / Advance / Total / Balance
  const DETAIL_AMOUNTS = ["Application Fee", "Other Amount", "Total Amount", "Balance Amount"].map((h) => DETAIL_HEAD.indexOf(h));
  const detailRows = details.map((r) => ({ kind: "data", cells: dash(r) }));
  if (details.length) {
    const g = [`GRAND TOTAL (${details.length} EB ${details.length === 1 ? "line" : "lines"})`, ...Array(DETAIL_HEAD.length - 1).fill("")];
    DETAIL_AMOUNTS.forEach((c) => (g[c] = round2(details.reduce((t, r) => t + (Number(r[c]) || 0), 0))));
    detailRows.push({ kind: "gap", cells: [] }, { kind: "grand", cells: g, mergeTo: DETAIL_AMOUNTS[0] - 1 });
  } else detailRows.push({ kind: "none", cells: ["No EB lines found"], mergeTo: "all" });

  const ws1 = styledSheet(XLSX, {
    title: "EB REPORT - EB DETAILS",
    period: `Bill Month: ${period}`,
    note: "Note: one row per EB line (all EB lines). Other Amount Details = who the other amount was paid to (name + phone). Balance Distribution = who gets how much of the balance (Paid To + each item).",
    head: DETAIL_HEAD,
    widths: [7, 34, 26, 14, 11, 28, 22, 30, 20, 15, 24, 13, 13, 15, 15, 38, 15, 15, 36, 16, 16, 22, 20, 20, 14],
    rows: detailRows,
    amountCols: DETAIL_AMOUNTS,
    centerCols: [0, 3, 4, 9, 12],
    freezeCols: 2,
  });
  const ws2 = styledSheet(XLSX, {
    title: "EB REPORT - BILLS MONTH-WISE",
    period: `Bill Month: ${period}`,
    note: "Note: bill month = month of the Bill To date (landowner bills: month of the Bill From date). Approved = approved by Rental Manager / CMD; Pending = waiting for approval; Rejected = sent back.",
    head: BILL_HEAD,
    widths: [7, 17, 34, 24, 15, 14, 14, 14, 8, 10, 14, 16, 28, 22, 16, 22, 26, 13, 30],
    rows: billRows,
    amountCols: [AMT],
    centerCols: [0, 1, 6, 7, DAYS, UNITS, BILL_HEAD.indexOf("Status"), BILL_HEAD.indexOf("Approved At")],
    statusCol: BILL_HEAD.indexOf("Status"),
    freezeCols: 2,
  });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws1, "EB Details");
  XLSX.utils.book_append_sheet(wb, ws2, "Bills Month-wise");
  const raw = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  try {
    return freezeHeaderInXlsxBuffer(raw, 4, 2);
  } catch (_) {
    return raw;
  }
}

const downloadEbExcel = async (req, res) => {
  try {
    const body = { ...(req.query || {}), ...(req.body || {}) };
    let fromMonth = readMonth(body, "fromMonth");
    let toMonth = readMonth(body, "toMonth");
    if (fromMonth && toMonth && toMonth < fromMonth) [fromMonth, toMonth] = [toMonth, fromMonth];

    const lines = await EbMaster.find({}).lean();
    const { details, bills } = buildEbExcelRows(lines, { fromMonth, toMonth });
    const period = fromMonth || toMonth
      ? `${monthName(fromMonth || toMonth)}${toMonth && toMonth !== fromMonth ? ` to ${monthName(toMonth)}` : ""}`
      : "All months";
    const buffer = ebWorkbook({ details, bills, period });

    const tag = fromMonth || toMonth ? `${fromMonth || toMonth}_to_${toMonth || fromMonth}` : "All_Months";
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename=EB_Report_${tag}.xlsx`);
    res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
    return res.send(buffer);
  } catch (error) {
    if (error?.statusCode === 400) return errorResponse(res, error.message, null, 400);
    console.error("EB Excel generation error:", error?.message || error);
    return errorResponse(res, "Failed to generate EB Excel", null, 500);
  }
};

// ✅ CHANGED — styledSheet / dash / day / dayTime / round2 shared with the License Excel
module.exports = { downloadEbExcel, buildEbExcelRows, ebWorkbook, DETAIL_HEAD, distributionOf, advanceDetailsOf, monthName, monthKeyOf, readMonth, styledSheet, dash, day, dayTime, round2 };
