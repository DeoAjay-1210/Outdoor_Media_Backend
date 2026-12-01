// ─────────────────────────────────────────────────────────────
// ✅ NEW — License Master (per media face)
//   POST /admin/license-master-save → create / update (one record per mediaDetailId)
//   POST /admin/license-master-list → paged list + filters + summary
// ─────────────────────────────────────────────────────────────
const mongoose = require("mongoose");
const LicenseMaster = require("../../../../models/Admin/MediaOnboardingSchema/LicenseMasterSchema");
const MediaOnboarding = require("../../../../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema");
const LicenseRequest = require("../../../../models/Admin/MediaOnboardingSchema/LicenseRequestSchema"); // ✅ NEW — license from a paid request
const { successResponse, errorResponse } = require("../../../../utils/response");

const { addLicensePdfQr } = require("../../../../utils/licensePdfQr"); // ✅ NEW — QR of the license PDF link
const { readFinancialYearAmounts, toFinancialYearAmounts, plainFinancialYears } = require("../../../../utils/licenseFinancialYears"); // ✅ NEW
const { licenseStatusOf, LICENSE_STATUS_NAMES } = require("../../../../utils/licenseStatusSync"); // ✅ status rule shared with the daily cron

const IST_OFFSET_MS = 330 * 60000;
const nowIST = () => new Date(Date.now() + IST_OFFSET_MS);
const escapeRegex = (str) => String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const badRequest = (message) => Object.assign(new Error(message), { statusCode: 400 });

// number field: not sent → undefined (keep saved value), else must be a number ≥ 0
const readAmount = (body, key, label = key) => {
  const v = body[key];
  if (v === undefined) return undefined;
  if (v === null || v === "") return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw badRequest(`${label} must be a number 0 or more`);
  return n;
};
const readText = (body, key) => (body[key] === undefined ? undefined : String(body[key] ?? "").trim());

// "YYYY-MM-DD" / ISO date → Date (UTC midnight); "" / null → null
const parseValidTill = (v) => {
  if (v === undefined) return undefined;
  if (v === null || v === "") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v).trim());
  const d = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : new Date(v);
  if (Number.isNaN(d.getTime())) throw badRequest("licenseValidTill must be a valid date (YYYY-MM-DD)");
  return d;
};

// totals from the amounts (GST only on the 3 years license amount)
const computeLicenseTotals = ({ yearAmounts = {}, gstApplicable = 0, applicationAmount = 0, bribeAmount = 0, length = 0, width = 0 }) => {
  const gstPercentage = Number(gstApplicable) === 1 ? parseFloat(process.env.GST_PERCENTAGE || "18") : 0;
  const totalAmount = round2((Number(yearAmounts.year1) || 0) + (Number(yearAmounts.year2) || 0) + (Number(yearAmounts.year3) || 0));
  const gstAmount = round2((totalAmount * gstPercentage) / 100);
  const totalAmountWithGst = round2(totalAmount + gstAmount);
  const grandTotal = round2(totalAmountWithGst + (Number(applicationAmount) || 0) + (Number(bribeAmount) || 0));
  return { totalAmount, gstPercentage, gstAmount, totalAmountWithGst, grandTotal, totalSqFt: round2((Number(length) || 0) * (Number(width) || 0)) };
};

// ✅ CHANGED — licenseStatus is saved (on save + daily cron); a record never
// synced yet (no field) falls back to the live value
const toResponse = (doc, today) => {
  const o = doc.toObject ? doc.toObject() : { ...doc };
  const licenseStatus = o.licenseStatus === undefined ? licenseStatusOf(o.licenseValidTill, today) : o.licenseStatus;
  const out = { ...o, licenseStatus, licenseStatusName: licenseStatus ? LICENSE_STATUS_NAMES[licenseStatus] : null };
  // ✅ NEW — license from a request: payment done or not (null = direct entry)
  out.paymentStatus = o.licenseRequestId ? (o.payment ? "Paid" : "Pending") : null;
  // ✅ NEW — renewal history: status name per entry; renewalCount always present
  if (Array.isArray(o.licenseHistory)) {
    out.licenseHistory = o.licenseHistory.map((h) => ({
      ...h,
      licenseStatusName: h.licenseStatus ? LICENSE_STATUS_NAMES[h.licenseStatus] : null,
      financialYears: plainFinancialYears(h.financialYears), // ✅ NEW
      financialYearAmounts: toFinancialYearAmounts(h.financialYears, h.yearAmounts), // ✅ NEW
    }));
  }
  out.financialYears = plainFinancialYears(o.financialYears); // ✅ NEW
  out.financialYearAmounts = toFinancialYearAmounts(o.financialYears, o.yearAmounts); // ✅ NEW — { "2025-2026": 20000, … }
  out.renewalCount = Number(o.renewalCount) || (Array.isArray(o.licenseHistory) ? o.licenseHistory.length : 0);
  return out;
};

// ✅ NEW — copy of the current license for licenseHistory (isRenewal 1)
const LICENSE_HISTORY_FIELDS = [
  "applicationAmount", "licenseNumber", "propertyId", "length", "width", "totalSqFt", "lightingType",
  "licenseValidTill", "totalAmount", "gstApplicable", "gstPercentage", "gstAmount", "totalAmountWithGst",
  "bribeAmount", "grandTotal", "remark",
];
const plainFile = (f) => (f && f.filePath ? (f.toObject ? f.toObject() : { ...f }) : null); // ✅ NEW
const licenseHistoryEntry = (doc, user) => {
  const entry = { version: (doc.licenseHistory || []).length + 1 };
  LICENSE_HISTORY_FIELDS.forEach((k) => { entry[k] = doc[k]; });
  entry.yearAmounts = {
    year1: Number(doc.yearAmounts?.year1) || 0,
    year2: Number(doc.yearAmounts?.year2) || 0,
    year3: Number(doc.yearAmounts?.year3) || 0,
  };
  entry.financialYears = plainFinancialYears(doc.financialYears); // ✅ NEW — old license's years go with it
  entry.licensePDF = plainFile(doc.licensePDF); // ✅ NEW — old license's PDF stays with it
  entry.licenseRequestId = doc.licenseRequestId || null; // ✅ NEW — request + payment of that license
  entry.payment = doc.payment ? (doc.payment.toObject ? doc.payment.toObject() : { ...doc.payment }) : null;
  entry.licenseStatus = licenseStatusOf(doc.licenseValidTill); // status at renewal time
  entry.savedBy = doc.updatedBy || doc.createdBy || "";
  entry.savedAt = doc.updatedAt || doc.createdAt || null;
  entry.movedToHistoryAt = nowIST();
  entry.movedToHistoryBy = user?.userName || "Admin";
  entry.movedToHistoryByUserId = mongoose.Types.ObjectId.isValid(user?._id) ? user._id : null;
  return entry;
};

// ─────────────────────────────────────────────────────────────
// POST /admin/license-master-save
// ─────────────────────────────────────────────────────────────
const saveLicenseMaster = async (req, res) => {
  try {
    const body = req.body || {};
    const { mediaId, mediaDetailId } = body;
    if (!mediaId || !mongoose.Types.ObjectId.isValid(mediaId)) throw badRequest("Valid mediaId is required");
    if (!mediaDetailId || !mongoose.Types.ObjectId.isValid(mediaDetailId)) throw badRequest("Valid mediaDetailId is required");

    const media = await MediaOnboarding.findById(mediaId, "mediaDetails").lean();
    if (!media) return errorResponse(res, "Media not found", null, 404);
    const face = (media.mediaDetails || []).find((d) => String(d._id) === String(mediaDetailId));
    if (!face) throw badRequest("mediaDetailId does not belong to this mediaId");

    // ✅ NEW — isRenewal 1: the current license goes to licenseHistory, the sent
    // details become the new license. Not sent / 0: normal edit, no history.
    let isRenewal = 0;
    if (body.isRenewal !== undefined && body.isRenewal !== null && body.isRenewal !== "") {
      isRenewal = Number(body.isRenewal);
      if (![0, 1].includes(isRenewal)) throw badRequest("isRenewal must be 0 or 1");
    }

    // ✅ NEW — license PDF (form-data key "licensePDF"), PDF only
    let licensePDF;
    const pdfFile = (req.files || []).find((f) => f.fieldname === "licensePDF");
    if (pdfFile) {
      const isPdf = pdfFile.mimetype === "application/pdf" || /\.pdf$/i.test(pdfFile.originalname || "");
      if (!isPdf) throw badRequest("licensePDF must be a PDF file");
      licensePDF = typeof req.processFile === "function" ? req.processFile(pdfFile) : null;
    }

    let gstApplicable;
    if (body.gstApplicable !== undefined) {
      const g = Number(body.gstApplicable);
      if (![0, 1].includes(g)) throw badRequest("gstApplicable must be 0 (No) or 1 (Yes)");
      gstApplicable = g;
    }
    // form-data: yearAmounts[year1] … (nested) or a JSON string; raw JSON: object
    let yaRaw = body.yearAmounts;
    if (typeof yaRaw === "string" && yaRaw.trim()) {
      try { yaRaw = JSON.parse(yaRaw); } catch { throw badRequest("yearAmounts must be an object or JSON like {\"year1\":20000}"); }
    }
    const ya = yaRaw && typeof yaRaw === "object" ? yaRaw : {};
    const incoming = {
      applicationAmount: readAmount(body, "applicationAmount"),
      licenseNumber: readText(body, "licenseNumber"),
      propertyId: readText(body, "propertyId"),
      length: readAmount(body, "length"),
      width: readAmount(body, "width"),
      lightingType: readText(body, "lightingType"),
      licenseValidTill: parseValidTill(body.licenseValidTill),
      bribeAmount: readAmount(body, "bribeAmount"),
      remark: readText(body, "remark"),
      gstApplicable,
    };
    const incomingYears = {
      year1: readAmount(ya, "year1", "yearAmounts.year1"),
      year2: readAmount(ya, "year2", "yearAmounts.year2"),
      year3: readAmount(ya, "year3", "yearAmounts.year3"),
    };
    // ✅ NEW — financialYearAmounts { "2025-2026": 20000, … } → all 3 years (amounts + labels); wins over yearAmounts
    let incomingFinancialYears;
    const fya = readFinancialYearAmounts(body);
    if (fya) { Object.assign(incomingYears, fya.yearAmounts); incomingFinancialYears = fya.financialYears; }

    // ✅ NEW — licenseRequestId: license from a PAID license request (NEW / RENEWAL).
    // Amounts, size, lighting and GST come from the approved request (sent values ignored).
    let licenseRequest = null;
    if (body.licenseRequestId !== undefined && body.licenseRequestId !== null && body.licenseRequestId !== "") {
      if (!mongoose.Types.ObjectId.isValid(body.licenseRequestId)) throw badRequest("licenseRequestId is not valid");
      licenseRequest = await LicenseRequest.findById(body.licenseRequestId);
      if (!licenseRequest) return errorResponse(res, "License request not found", null, 404);
      if (String(licenseRequest.mediaDetailId) !== String(mediaDetailId) || String(licenseRequest.mediaId) !== String(mediaId)) {
        throw badRequest("License request does not belong to this mediaDetailId");
      }
      if (licenseRequest.status === "Completed") throw badRequest("License request already completed");
      // ✅ CHANGED — CMD approved (payment pending) or paid → license can be saved;
      // payment later via ledger-save completes the request
      if (!["Approved", "Paid"].includes(licenseRequest.status)) throw badRequest("CMD approval pending for this license request");
      if (!incoming.licenseValidTill) throw badRequest("licenseValidTill is required");
      isRenewal = licenseRequest.requestType === "RENEWAL" ? 1 : 0;
      Object.assign(incoming, {
        applicationAmount: Number(licenseRequest.applicationAmount) || 0,
        length: Number(licenseRequest.length) || 0,
        width: Number(licenseRequest.width) || 0,
        lightingType: licenseRequest.lightingType || "",
        bribeAmount: Number(licenseRequest.bribeAmount) || 0,
        gstApplicable: Number(licenseRequest.gstApplicable) || 0,
      });
      Object.assign(incomingYears, {
        year1: Number(licenseRequest.yearAmounts?.year1) || 0,
        year2: Number(licenseRequest.yearAmounts?.year2) || 0,
        year3: Number(licenseRequest.yearAmounts?.year3) || 0,
      });
      incomingFinancialYears = plainFinancialYears(licenseRequest.financialYears); // ✅ NEW — years from the request
    }

    const existing = await LicenseMaster.findOne({ mediaDetailId });
    if (existing && String(existing.mediaId) !== String(mediaId)) throw badRequest("This mediaDetailId already has a license under another mediaId");
    // ✅ NEW — this license was already saved from this request (payment pending) → plain update (no new renewal)
    const alreadyLinked = !!(licenseRequest && existing && existing.licenseRequestId && String(existing.licenseRequestId) === String(licenseRequest._id));
    if (alreadyLinked) isRenewal = 0;
    if (licenseRequest && licenseRequest.requestType === "NEW" && existing && !alreadyLinked) throw badRequest("This face already has a license"); // ✅ NEW
    if (isRenewal === 1) {
      if (!existing) throw badRequest("No license to renew for this mediaDetailId. Save it first.");
      if (!incoming.licenseValidTill) throw badRequest("licenseValidTill is required for renewal");
      // old license (with its own remark) → history, before the new details are applied
      existing.licenseHistory = [...(existing.licenseHistory || []), licenseHistoryEntry(existing, req.user)];
      existing.renewalCount = existing.licenseHistory.length;
      // the new license's remark is the one sent now (old remark stays in history)
      if (incoming.remark === undefined) incoming.remark = "";
      // ✅ NEW — old PDF stays in history; new license has only the PDF sent now
      existing.licensePDF = null;
      // ✅ NEW — old request / payment stay in history; new license gets its own (below)
      existing.licenseRequestId = null;
      existing.payment = null;
    }
    if (licensePDF !== undefined) incoming.licensePDF = licensePDF; // ✅ NEW — not sent → PDF kept (normal edit)

    const doc = existing || new LicenseMaster({
      mediaId,
      mediaDetailId,
      createdAt: nowIST(),
      createdBy: req.user?.userName || "Admin",
      createdByUserId: mongoose.Types.ObjectId.isValid(req.user?._id) ? req.user._id : null,
    });
    // only sent fields change (update keeps the saved values of fields not sent)
    Object.entries(incoming).forEach(([k, v]) => { if (v !== undefined) doc[k] = v; });
    const years = { year1: 0, year2: 0, year3: 0, ...(doc.yearAmounts ? { year1: doc.yearAmounts.year1, year2: doc.yearAmounts.year2, year3: doc.yearAmounts.year3 } : {}) };
    Object.entries(incomingYears).forEach(([k, v]) => { if (v !== undefined) years[k] = v; });
    doc.yearAmounts = years;
    // ✅ NEW — year labels: sent / from request → replaced; renewal without them → cleared; else kept
    if (incomingFinancialYears) doc.financialYears = incomingFinancialYears;
    else if (isRenewal === 1) doc.financialYears = plainFinancialYears(null);

    Object.assign(doc, computeLicenseTotals({
      yearAmounts: years,
      gstApplicable: doc.gstApplicable,
      applicationAmount: doc.applicationAmount,
      bribeAmount: doc.bribeAmount,
      length: doc.length,
      width: doc.width,
    }));
    if (licenseRequest) { // ✅ NEW — link the request + copy its payment
      doc.licenseRequestId = licenseRequest._id;
      const p = licenseRequest.payment ? (licenseRequest.payment.toObject ? licenseRequest.payment.toObject() : licenseRequest.payment) : null;
      doc.payment = p ? { paymentMode: p.paymentMode, utrNumber: p.utrNumber, bankRefNo: p.bankRefNo, paidAmount: p.paidAmount, paidDate: p.paidDate, remark: p.remark, paidBy: p.paidBy, paidAt: p.paidAt } : null;
    }
    doc.licenseStatus = licenseStatusOf(doc.licenseValidTill); // ✅ NEW — saved status (cron keeps it fresh)
    doc.licenseStatusUpdatedAt = nowIST();
    doc.mediaCode = face.mediaCode || "";
    doc.mediaName = face.mediaName || "";
    doc.city = face.city || "";
    doc.updatedAt = nowIST();
    doc.updatedBy = req.user?.userName || "Admin";
    doc.updatedByUserId = mongoose.Types.ObjectId.isValid(req.user?._id) ? req.user._id : null;
    await doc.save();

    // ✅ NEW — request done → Completed (licenseMasterId = this license)
    // ✅ CHANGED — payment pending (Approved) → request stays Approved, linked to this license;
    // ledger-save payment later copies the payment here and completes it
    if (licenseRequest) {
      if (licenseRequest.status === "Paid") {
        licenseRequest.status = "Completed";
        licenseRequest.completedAt = nowIST();
      }
      licenseRequest.licenseMasterId = doc._id;
      licenseRequest.updatedAt = nowIST();
      await licenseRequest.save();
    }

    const action = isRenewal === 1 ? "renewed" : existing ? "updated" : "created"; // ✅ CHANGED — + renewed
    return successResponse(res, isRenewal === 1 ? "License renewed successfully" : "License saved successfully", {
      action,
      ...toResponse(doc),
      licenseRequest: licenseRequest
        ? { _id: licenseRequest._id, requestNo: licenseRequest.requestNo, requestType: licenseRequest.requestType, status: licenseRequest.status, paymentStatus: licenseRequest.paymentStatus || null }
        : null, // ✅ NEW
    }, 200);
  } catch (error) {
    if (error?.code === 11000) return errorResponse(res, "License already exists for this mediaDetailId", null, 409);
    return errorResponse(res, error.message, null, error.statusCode || 500);
  }
};

// ─────────────────────────────────────────────────────────────
// POST /admin/license-master-list
// body (all optional): pageNumber, count, search (mediaCode / mediaName /
// licenseNumber / propertyId), city (string / array / "A,B"), mediaId,
// mediaDetailId, gstApplicable (0/1), licenseStatus (1 Active / 2 Expiring Soon / 3 Expired),
// includeHistory (default: licenseHistory[] per row; 0 → hidden; renewalCount is always sent),
// ✅ includeQr (default 1: licensePDFQr per row / history; 0 → not sent),
// ✅ rowType ("LICENSE" saved only / "REQUEST" CMD approved NEW requests only; default both)
// ─────────────────────────────────────────────────────────────
const listLicenseMaster = async (req, res) => {
  try {
    const body = req.body || {};
    const pageNumber = parseInt(body.pageNumber) || 1;
    const count = parseInt(body.count) || 10;

    const filter = {};
    if (body.mediaId) {
      if (!mongoose.Types.ObjectId.isValid(body.mediaId)) throw badRequest("mediaId is not valid");
      filter.mediaId = body.mediaId;
    }
    if (body.mediaDetailId) {
      if (!mongoose.Types.ObjectId.isValid(body.mediaDetailId)) throw badRequest("mediaDetailId is not valid");
      filter.mediaDetailId = body.mediaDetailId;
    }
    if (body.gstApplicable !== undefined && body.gstApplicable !== "" && body.gstApplicable !== null) {
      filter.gstApplicable = Number(body.gstApplicable);
    }
    const cities = (Array.isArray(body.city) ? body.city : body.city ? String(body.city).split(",") : [])
      .map((c) => String(c).trim()).filter(Boolean);
    if (cities.length) filter.city = { $in: cities.map((c) => new RegExp(`^${escapeRegex(c)}$`, "i")) };
    const search = String(body.search || "").trim();
    if (search) {
      const rx = new RegExp(escapeRegex(search), "i");
      filter.$or = [{ mediaCode: rx }, { mediaName: rx }, { licenseNumber: rx }, { propertyId: rx }];
    }

    // ✅ CHANGED — licenseStatus filter on the saved status (daily cron)
    const wantStatus = Number(body.licenseStatus);
    if ([1, 2, 3].includes(wantStatus)) filter.licenseStatus = wantStatus;
    const today = nowIST();
    // ✅ CHANGED — licenseHistory sent by default; includeHistory 0 hides it
    const includeHistory = !(body.includeHistory !== undefined && body.includeHistory !== null && body.includeHistory !== "" && Number(body.includeHistory) === 0);
    // ✅ NEW — rowType "LICENSE" (saved) / "REQUEST" (CMD approved NEW request, license not saved yet)
    const rowType = String(body.rowType || "").trim().toUpperCase();
    if (rowType && !["LICENSE", "REQUEST"].includes(rowType)) throw badRequest("rowType must be LICENSE or REQUEST");

    const list = rowType === "REQUEST" ? [] : (await LicenseMaster.find(filter).sort({ updatedAt: -1, _id: -1 }).lean()).map((d) => {
      const row = toResponse(d, today);
      if (!includeHistory) delete row.licenseHistory;
      row.rowType = "LICENSE";
      return row;
    });

    // ✅ NEW — open RENEWAL request on a saved license → openRenewalRequest
    if (list.length) {
      const renewals = await LicenseRequest.find(
        { requestType: "RENEWAL", status: { $in: ["Pending", "Approved", "Paid"] }, mediaDetailId: { $in: list.map((d) => d.mediaDetailId) } },
        "requestNo status paymentStatus grandTotal cmdApprovedAt mediaDetailId",
      ).lean();
      const byFace = new Map(renewals.map((r) => [String(r.mediaDetailId), r]));
      list.forEach((row) => {
        const r = byFace.get(String(row.mediaDetailId));
        row.openRenewalRequest = r
          ? { _id: r._id, requestNo: r.requestNo, status: r.status, paymentStatus: r.paymentStatus, grandTotal: r.grandTotal, cmdApprovedAt: r.cmdApprovedAt }
          : null;
      });
    }

    // ✅ NEW — "License Pending" rows: NEW requests CMD approved (Approved / Paid), license not saved yet.
    // Not in the license totals; licenseStatus 1/2/3 filter → not shown.
    let pendingRows = [];
    if (rowType !== "LICENSE" && ![1, 2, 3].includes(wantStatus)) {
      const reqFilter = { requestType: "NEW", status: { $in: ["Approved", "Paid"] } };
      ["mediaId", "mediaDetailId", "gstApplicable", "city"].forEach((k) => { if (filter[k] !== undefined) reqFilter[k] = filter[k]; });
      if (search) {
        const rx = new RegExp(escapeRegex(search), "i");
        reqFilter.$or = [{ mediaCode: rx }, { mediaName: rx }, { requestNo: rx }];
      }
      const reqs = await LicenseRequest.find(reqFilter).sort({ cmdApprovedAt: -1, _id: -1 }).lean();
      const licensedFaces = reqs.length
        ? new Set((await LicenseMaster.find({ mediaDetailId: { $in: reqs.map((r) => r.mediaDetailId) } }, "mediaDetailId").lean()).map((l) => String(l.mediaDetailId)))
        : new Set();
      pendingRows = reqs.filter((r) => !licensedFaces.has(String(r.mediaDetailId))).map((r) => ({
        rowType: "REQUEST",
        _id: null,
        mediaId: r.mediaId,
        mediaDetailId: r.mediaDetailId,
        mediaCode: r.mediaCode || "",
        mediaName: r.mediaName || "",
        city: r.city || "",
        applicationAmount: r.applicationAmount || 0,
        licenseNumber: "",
        propertyId: "",
        length: r.length || 0,
        width: r.width || 0,
        totalSqFt: r.totalSqFt || 0,
        lightingType: r.lightingType || "",
        licenseValidTill: null,
        licenseStatus: null,
        licenseStatusName: "License Pending",
        yearAmounts: r.yearAmounts || { year1: 0, year2: 0, year3: 0 },
        financialYears: plainFinancialYears(r.financialYears), // ✅ NEW
        financialYearAmounts: toFinancialYearAmounts(r.financialYears, r.yearAmounts), // ✅ NEW
        totalAmount: r.totalAmount || 0,
        gstApplicable: r.gstApplicable || 0,
        gstPercentage: r.gstPercentage || 0,
        gstAmount: r.gstAmount || 0,
        totalAmountWithGst: r.totalAmountWithGst || 0,
        bribeAmount: r.bribeAmount || 0,
        grandTotal: r.grandTotal || 0,
        remark: r.requestRemark || "",
        licensePDF: null,
        licenseRequestId: r._id,
        payment: r.payment || null,
        licenseRequest: {
          _id: r._id, requestNo: r.requestNo, requestType: r.requestType, status: r.status,
          paymentStatus: r.paymentStatus, cmdApprovedAt: r.cmdApprovedAt, quotationPDF: r.quotationPDF || null,
        },
        ...(includeHistory ? { licenseHistory: [] } : {}),
        renewalCount: 0,
        openRenewalRequest: null,
      }));
    }

    const sum = (k) => round2(list.reduce((s, d) => s + (Number(d[k]) || 0), 0));
    const summary = {
      count: list.length,
      applicationAmount: sum("applicationAmount"),
      totalAmount: sum("totalAmount"),
      gstAmount: sum("gstAmount"),
      totalAmountWithGst: sum("totalAmountWithGst"),
      bribeAmount: sum("bribeAmount"),
      grandTotal: sum("grandTotal"),
      activeCount: list.filter((d) => d.licenseStatus === 1).length,
      expiringSoonCount: list.filter((d) => d.licenseStatus === 2).length,
      expiredCount: list.filter((d) => d.licenseStatus === 3).length,
      // ✅ NEW — CMD approved NEW requests waiting for the license (not in the totals above)
      licensePendingCount: pendingRows.length,
      licensePendingGrandTotal: round2(pendingRows.reduce((s, d) => s + (Number(d.grandTotal) || 0), 0)),
    };

    // pending rows first, then saved licenses
    const allRows = [...pendingRows, ...list];
    const totalCount = allRows.length;
    const start = (pageNumber - 1) * count;
    const pageRows = allRows.slice(start, start + count);
    // ✅ NEW — licensePDFQr (PNG data URL; scan → PDF) on this page's rows + their history; null when no PDF.
    // includeQr 0 → not generated (field not sent).
    const includeQr = !(body.includeQr !== undefined && body.includeQr !== null && body.includeQr !== "" && Number(body.includeQr) === 0);
    if (includeQr) for (const row of pageRows) await addLicensePdfQr(row);
    return successResponse(res, "License list fetched successfully", {
      pagination: { pageNumber, count, totalCount, totalPages: Math.ceil(totalCount / count) },
      summary,
      list: pageRows,
    }, 200);
  } catch (error) {
    return errorResponse(res, error.message, null, error.statusCode || 500);
  }
};

module.exports = {
  saveLicenseMaster,
  listLicenseMaster,
  computeLicenseTotals,
  licenseStatusOf,
  // ✅ NEW — shared with LicenseRequestController
  readAmount,
  readText,
  badRequest,
  round2,
  nowIST,
  escapeRegex,
};
