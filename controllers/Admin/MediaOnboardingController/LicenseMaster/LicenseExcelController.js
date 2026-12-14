// ─────────────────────────────────────────────────────────────
// ✅ NEW — license-excel: License Excel download (2 sheets) — same design as the EB Excel
//   Sheet 1 "License Details"     — one row per media face (same faces as License Master):
//                                   site, application, receipt, current step, latest amount request,
//                                   current license (number, validity, status, amounts), FY amount in the chosen years
//   Sheet 2 "Year-wise Amounts"   — every financial-year amount of every issued license (current + previous
//                                   licenses of renewals) in the chosen years; FY rows + FY totals + grand total
//   body / query: fromYear, toYear ("2026-2027"; both optional — none = all financial years)
// ─────────────────────────────────────────────────────────────
const LicenseApplication = require("../../../../models/Admin/MediaOnboardingSchema/LicenseApplicationSchema");
const LicenseAmountRequest = require("../../../../models/Admin/MediaOnboardingSchema/LicenseAmountRequestSchema");
const LicenseMaster = require("../../../../models/Admin/MediaOnboardingSchema/LicenseMasterSchema");
const { errorResponse } = require("../../../../utils/response");
const { LICENSE_STATUS_NAMES } = require("../../../../utils/licenseStatusSync");
const H = require("../../../../utils/licenseFlowHelpers");
const V = require("./LicenseFlowViewController");
const { styledSheet, dash, day, dayTime, round2 } = require("../../EbMasterController/EbExcelController");
const { freezeHeaderInXlsxBuffer } = require("../RentalOOHExcelController");

const readYear = (body, key) => {
  const v = String(body[key] ?? "").trim();
  if (!v) return "";
  const m = /^(\d{4})-(\d{4})$/.exec(v);
  if (!m || Number(m[2]) !== Number(m[1]) + 1) throw H.badRequest(`${key} must be a financial year like 2026-2027`);
  return v;
};

const flagOf = (x) => (Number(x?.flagAmountEnabled) === 1 ? Number(x.flagAmount) || 0 : 0);
const licenseTotalOf = (l) => round2((Number(l.licenseAmount) || 0) + (Number(l.otherAmount) || 0) + flagOf(l));
const sizeOf = (x) => (Number(x?.length) || Number(x?.breadth) ? `${Number(x.length) || 0} × ${Number(x.breadth) || 0}` : "");
const fileUrl = (f) => f?.filePath || "";

const DETAIL_HEAD = [
  "S.No", "Site Name", "Media Code", "Media Type", "City", "State", "Application Type", "Application No.", "Application Date",
  "Application Status", "Application Amount", "Property ID", "Lighting Type", "Size (L × B)", "Total Sq.Ft", "Property Owners",
  "No. of Years", "Receipt No.", "Receipt Date", "Current Step", "Next Action", "Latest Amount Request", "Request Status",
  "Requested Amount", "License No.", "Payment Type", "Valid From", "Valid Till", "License Status", "License Amount",
  "Other Amount", "Flag Amount", "Total License Amount", "Renewals", "FY Amount (selected years)", "Issued By", "Issued At",
  "Created By", "License PDF URL",
];
const YEAR_HEAD = [
  "S.No", "Financial Year", "Site Name", "Media Code", "City", "License No.", "License Type", "Record", "Valid From",
  "Valid Till", "License Status", "Payment Type", "FY Amount", "Issued By", "Issued At", "License PDF URL",
];
const DETAIL_AMOUNTS = ["Application Amount", "Requested Amount", "License Amount", "Other Amount", "Flag Amount", "Total License Amount", "FY Amount (selected years)"];
const LICENSE_STATUS_COLOR = { Active: "38761D", "Expiring Soon": "C55A11", Expired: "C00000", Renewed: "595959" };

/**
 * pure: { apps, licenses, requests, info } → { details, years } — used by the download and the tests.
 * Faces are grouped exactly like POST /admin/license-application-list.
 */
function buildLicenseExcelRows({ apps = [], licenses = [], requests = [], info = new Map() }, { fromYear = "", toYear = "" } = {}) {
  const inRange = (y) => y && (!fromYear || y >= fromYear) && (!toYear || y <= toYear);
  const faces = new Map();
  const at = (id) => {
    const k = String(id);
    if (!faces.has(k)) faces.set(k, { app: null, lic: null, req: null, reqs: [] });
    return faces.get(k);
  };
  apps.forEach((a) => {
    const f = at(a.mediaDetailId);
    f.app = V.newerApp(f.app, a);
  });
  licenses.forEach((l) => (at(l.mediaDetailId).lic = l));
  [...requests]
    .sort((a, b) => new Date(b.requestedAt || 0) - new Date(a.requestedAt || 0) || String(b._id).localeCompare(String(a._id)))
    .forEach((r) => {
      const f = at(r.mediaDetailId);
      if (!f.req) f.req = r; // newest first
      f.reqs.push(r);
    });

  const details = [];
  const yearRows = [];
  faces.forEach(({ app, lic, req, reqs }, faceId) => {
    const src = app || lic || req;
    const fi = info.get(faceId) || {};
    const st = V.faceStage(app, req, lic, V.isRenewalOpen(app, reqs));
    const statusType = V.licenseStatusTypeOf(st);
    const shape = app || lic || {};

    // sheet 2: FY amounts of the current license + its previous licenses (renewals)
    let fyAmount = 0;
    const addYears = (l, record, status) =>
      (l.financialYearAmounts || []).forEach((y) => {
        if (!inRange(String(y.year || ""))) return;
        fyAmount += Number(y.amount) || 0;
        yearRows.push({
          year: String(y.year),
          cells: [
            0, String(y.year), src.mediaName || "", src.mediaCode || "", src.city || "", l.licenseNumber || "", l.requestType || "",
            record, day(l.validFrom), day(l.licenseValidTill), status, l.paymentType || "", round2(y.amount), l.issuedBy || "",
            dayTime(l.issuedAt), fileUrl(l.licensePDF),
          ],
        });
      });
    if (lic) {
      addYears(lic, "Current", LICENSE_STATUS_NAMES[lic.licenseStatus] || "");
      (lic.licenseHistory || []).forEach((h, i) => addYears(h, `Previous (v${h.version || i + 1})`, "Renewed"));
    }

    details.push([
      0,
      src.mediaName || "",
      src.mediaCode || "",
      fi.mediaType || "",
      src.city || "",
      fi.state || "",
      app ? V.APPLICATION_TYPE_NAMES[Number(app.applicationType) || 1] : lic ? "Existing" : "",
      app?.applicationNumber || lic?.applicationNumber || "",
      day(app?.createdAt),
      app?.status || "",
      round2(app?.applicationAmount ?? lic?.applicationAmount ?? 0),
      shape.propertyId || "",
      shape.lightingType || "",
      sizeOf(shape),
      Number(shape.totalSqFt) || 0,
      (app?.propertyOwners || []).map((o) => o?.name).filter(Boolean).join(", "),
      app ? Number(app.noOfYears) || "" : "",
      app?.receipt?.receiptNumber || "",
      day(app?.receipt?.receiptDate),
      V.LICENSE_STATUS_TYPES[statusType] || "",
      st.nextAction || "",
      req?.requestType || "",
      req?.status || "",
      round2(req?.totalAmount),
      lic?.licenseNumber || "",
      lic?.paymentType || "",
      day(lic?.validFrom),
      day(lic?.licenseValidTill),
      lic ? LICENSE_STATUS_NAMES[lic.licenseStatus] || "" : "",
      round2(lic?.licenseAmount),
      round2(lic?.otherAmount),
      round2(flagOf(lic)),
      lic ? licenseTotalOf(lic) : 0,
      Number(lic?.renewalCount) || 0,
      round2(fyAmount),
      lic?.issuedBy || "",
      dayTime(lic?.issuedAt),
      app?.createdBy || "",
      fileUrl(lic?.licensePDF),
    ]);
  });
  details.sort((x, y) => String(x[1]).localeCompare(String(y[1])) || String(x[2]).localeCompare(String(y[2])));
  details.forEach((r, i) => (r[0] = i + 1));

  // FY (oldest first), then site
  yearRows.sort((x, y) => x.year.localeCompare(y.year) || String(x.cells[2]).localeCompare(String(y.cells[2])));
  const years = yearRows.map(({ cells }, i) => [i + 1, ...cells.slice(1)]);
  return { details, years };
}

/** workbook buffer of buildLicenseExcelRows() */
function licenseWorkbook({ details, years, period }) {
  const XLSX = require("xlsx-js-style");
  const AMT = YEAR_HEAD.indexOf("FY Amount");
  const MERGE_TO = YEAR_HEAD.indexOf("Payment Type");
  const sum = (list, c) => round2(list.reduce((t, r) => t + (Number(r[c]) || 0), 0));

  // ── sheet 2: FY by FY (rows already sorted by FY)
  const groups = [];
  years.forEach((r) => {
    let g = groups[groups.length - 1];
    if (!g || g.name !== r[1]) groups.push((g = { name: r[1], list: [] }));
    g.list.push(r);
  });
  const totalRow = (label, list) => {
    const row = [label, ...Array(YEAR_HEAD.length - 1).fill("")];
    row[AMT] = sum(list, AMT);
    return row;
  };
  const plural = (n) => `${n} ${n === 1 ? "license" : "licenses"}`;
  const yearRows = [];
  groups.forEach((g, gi) => {
    yearRows.push({ kind: "month", cells: [`🗓️ FY ${g.name}`], mergeTo: "all" });
    g.list.forEach((r, i) => yearRows.push({ kind: "data", cells: dash([i + 1, ...r.slice(1)]) }));
    yearRows.push({ kind: gi % 2 === 0 ? "total0" : "total1", cells: totalRow(`FY ${g.name} TOTAL (${plural(g.list.length)})`, g.list), mergeTo: MERGE_TO });
    yearRows.push({ kind: "gap", cells: [] });
  });
  if (years.length) yearRows.push({ kind: "grand", cells: totalRow(`GRAND TOTAL (${plural(years.length)})`, years), mergeTo: MERGE_TO });
  else yearRows.push({ kind: "none", cells: ["No license amounts found for these financial years"], mergeTo: "all" });

  // ── sheet 1: one row per face + grand total of the amount columns
  const amountCols = DETAIL_AMOUNTS.map((h) => DETAIL_HEAD.indexOf(h));
  const firstAmount = Math.min(...amountCols);
  const detailRows = details.map((r) => ({ kind: "data", cells: dash(r) }));
  if (details.length) {
    const g = [`GRAND TOTAL (${details.length} ${details.length === 1 ? "record" : "records"})`, ...Array(DETAIL_HEAD.length - 1).fill("")];
    amountCols.forEach((c) => (g[c] = sum(details, c)));
    detailRows.push({ kind: "gap", cells: [] }, { kind: "grand", cells: g, mergeTo: firstAmount - 1 });
  } else detailRows.push({ kind: "none", cells: ["No license records found"], mergeTo: "all" });

  const center = (head, names) => names.map((h) => head.indexOf(h));
  const ws1 = styledSheet(XLSX, {
    title: "LICENSE REPORT - LICENSE DETAILS",
    period: `Financial Year: ${period}`,
    note: "Note: one row per media face (all License Master records). Total License Amount = license + other + flag amount of the current license. FY Amount = the license amounts of the selected financial years (current + previous licenses).",
    head: DETAIL_HEAD,
    widths: [7, 34, 18, 16, 14, 14, 18, 20, 15, 16, 16, 16, 15, 13, 11, 26, 10, 18, 15, 34, 28, 18, 14, 16, 22, 12, 15, 15, 15, 15, 15, 14, 18, 10, 18, 18, 22, 18, 60],
    rows: detailRows,
    amountCols,
    centerCols: [0, ...center(DETAIL_HEAD, ["Application Type", "Application Date", "Application Status", "Size (L × B)", "Total Sq.Ft", "No. of Years", "Receipt Date", "Request Status", "Payment Type", "Valid From", "Valid Till", "License Status", "Renewals"])],
    statusCol: DETAIL_HEAD.indexOf("License Status"),
    linkCol: DETAIL_HEAD.length - 1,
    linkTip: "Open license PDF",
    statusColors: LICENSE_STATUS_COLOR,
    freezeCols: 3,
  });
  const ws2 = styledSheet(XLSX, {
    title: "LICENSE REPORT - YEAR-WISE AMOUNTS",
    period: `Financial Year: ${period}`,
    note: "Note: every financial-year amount of every issued license. Current = the license in force; Previous = licenses replaced by a renewal. License PDF URL opens the license.",
    head: YEAR_HEAD,
    widths: [7, 15, 34, 18, 14, 22, 13, 15, 15, 15, 15, 13, 16, 18, 22, 60],
    rows: yearRows,
    amountCols: [AMT],
    centerCols: [0, ...center(YEAR_HEAD, ["Financial Year", "License Type", "Record", "Valid From", "Valid Till", "License Status", "Payment Type"])],
    statusCol: YEAR_HEAD.indexOf("License Status"),
    linkCol: YEAR_HEAD.length - 1,
    linkTip: "Open license PDF",
    statusColors: LICENSE_STATUS_COLOR,
    freezeCols: 3,
  });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws1, "License Details");
  XLSX.utils.book_append_sheet(wb, ws2, "Year-wise Amounts");
  const raw = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  try {
    return freezeHeaderInXlsxBuffer(raw, 4, 3);
  } catch (_) {
    return raw;
  }
}

const downloadLicenseExcel = async (req, res) => {
  try {
    const body = { ...(req.query || {}), ...(req.body || {}) };
    let fromYear = readYear(body, "fromYear");
    let toYear = readYear(body, "toYear");
    if (fromYear && toYear && toYear < fromYear) [fromYear, toYear] = [toYear, fromYear];

    const [apps, licenses, requests] = await Promise.all([
      LicenseApplication.find({}).lean(),
      LicenseMaster.find({}).lean(),
      LicenseAmountRequest.find({}).lean(),
    ]);
    const info = await V.faceInfoOf([...apps, ...licenses, ...requests].map((x) => x.mediaDetailId));
    const { details, years } = buildLicenseExcelRows({ apps, licenses, requests, info }, { fromYear, toYear });
    const period = fromYear || toYear
      ? `${fromYear || toYear}${toYear && toYear !== fromYear ? ` to ${toYear}` : ""}`
      : "All financial years";
    const buffer = licenseWorkbook({ details, years, period });

    const tag = fromYear || toYear ? `FY_${fromYear || toYear}_to_${toYear || fromYear}` : "All_Years";
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename=License_Report_${tag}.xlsx`);
    res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
    return res.send(buffer);
  } catch (error) {
    if (error?.statusCode === 400) return errorResponse(res, error.message, null, 400);
    console.error("License Excel generation error:", error?.message || error);
    return errorResponse(res, "Failed to generate License Excel", null, 500);
  }
};

module.exports = { downloadLicenseExcel, buildLicenseExcelRows, licenseWorkbook };
