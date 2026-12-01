// ─────────────────────────────────────────────────────────────
// ✅ NEW — License request (new site license / renewal)
//   POST /admin/license-request          → create (Pending, waiting on License & EB Executive)
//   POST /admin/license-request/approve  → token role: License & EB Executive (7) → CMD (3)
//                                          (CMD can approve directly; earlier pending steps → Skipped; no reject)
//   POST /admin/license-request-list     → list + counts + summary
//   ledger-list / ledger-history          → CMD approved requests as licenseLedger rows
//   POST /admin/ledger-save [ { entryType: "license", … } ] → Accounts payment → Paid
//   POST /admin/license-master-save + licenseRequestId     → license saved → Completed
// GST is inside grandTotal (no GST hold). Payments are stored on the request,
// not in the site's ledger / ledgerHistory (existing rent / GST figures unchanged).
// ─────────────────────────────────────────────────────────────
const mongoose = require("mongoose");
const LicenseRequest = require("../../../../models/Admin/MediaOnboardingSchema/LicenseRequestSchema");
const LicenseMaster = require("../../../../models/Admin/MediaOnboardingSchema/LicenseMasterSchema");
const MediaOnboarding = require("../../../../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema");
const { successResponse, errorResponse } = require("../../../../utils/response");
const {
  computeLicenseTotals, readAmount, readText, badRequest, round2, nowIST, escapeRegex,
} = require("./LicenseMasterController");
const adinnOohBills = require("../../../../utils/adinnOohBills"); // ✅ NEW — bill number on CMD approval
const { sendLicenseCmdMail } = require("./licenseCmdMail"); // ✅ NEW — CMD approval mail (PHP licenseCmdApproval.php)
const { readFinancialYearAmounts, toFinancialYearAmounts, plainFinancialYears } = require("../../../../utils/licenseFinancialYears"); // ✅ NEW

const ROLE_NAMES = { 1: "Rental Executive", 2: "Rental Manager", 3: "CMD", 4: "Other", 5: "Accounts", 6: "Admin", 7: "License & EB Executive" };
// ✅ CHANGED — license approval: License & EB Executive (7) → CMD (3). CMD can approve directly (7 → Skipped).
// Rental Executive / Manager are no longer approvers (old requests keep their steps; CMD can still approve them).
const APPROVER_ROLES = [7, 3];
const newApprovalSteps = () => APPROVER_ROLES.map((r) => ({ role: r, roleName: ROLE_NAMES[r], status: "Pending", by: "", byUserId: null, at: null, remark: "" }));
const OPEN_STATUSES = ["Pending", "Approved", "Paid"];
const LEDGER_STATUSES = ["Approved", "Paid", "Completed"]; // CMD approved → shows in the ledger
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

const userIdOf = (user) => (mongoose.Types.ObjectId.isValid(user?._id) ? user._id : null);
const monthLabel = (d) => {
  const x = d ? new Date(d) : null;
  return x && !Number.isNaN(x.getTime()) ? `${MONTHS[x.getUTCMonth()]} ${x.getUTCFullYear()}` : null;
};

const toRequestResponse = (doc) => {
  const o = doc && doc.toObject ? doc.toObject() : { ...doc };
  return {
    ...o,
    currentPendingRoleName: o.currentPendingRole ? ROLE_NAMES[o.currentPendingRole] : null,
    financialYears: plainFinancialYears(o.financialYears), // ✅ NEW
    financialYearAmounts: toFinancialYearAmounts(o.financialYears, o.yearAmounts), // ✅ NEW — { "2025-2026": 20000, … }
  };
};

// next free LICREQ-0001 number (retried on a duplicate)
const nextRequestNo = async () => {
  const last = await LicenseRequest.findOne({}, "requestSeq").sort({ requestSeq: -1 }).lean();
  const seq = (Number(last?.requestSeq) || 0) + 1;
  return { requestSeq: seq, requestNo: `LICREQ-${String(seq).padStart(4, "0")}` };
};

// ─────────────────────────────────────────────────────────────
// ✅ NEW — POST /admin/license-request with requestId → edit (Pending only)
// Only sent fields change; totals recomputed. mediaId / mediaDetailId /
// requestType cannot change. Amount / size / lighting / GST / quotation change
// → approvals reset (all steps Pending, back to Rental Executive).
// requestRemark-only change → no reset. Each edit → editHistory.
// ─────────────────────────────────────────────────────────────
const RESET_FIELDS = [
  "length", "width", "lightingType", "applicationAmount", "bribeAmount", "gstApplicable",
  "yearAmounts.year1", "yearAmounts.year2", "yearAmounts.year3", "quotationPDF",
];
const getPath = (o, p) => p.split(".").reduce((v, k) => (v == null ? v : v[k]), o);

const updateLicenseRequest = async (req, res) => {
  try {
    const body = req.body || {};
    const { requestId } = body;
    if (!mongoose.Types.ObjectId.isValid(requestId)) throw badRequest("requestId is not valid");
    const doc = await LicenseRequest.findById(requestId);
    if (!doc) return errorResponse(res, "License request not found", null, 404);
    if (doc.status !== "Pending") {
      throw badRequest(`License request can be edited only while Pending (current: ${doc.status})`);
    }
    const sentDiffers = (key, current) => {
      const v = body[key];
      if (v === undefined || v === null || v === "") return false;
      return key === "requestType" ? String(v).trim().toUpperCase() !== String(current) : String(v) !== String(current);
    };
    if (sentDiffers("mediaId", doc.mediaId) || sentDiffers("mediaDetailId", doc.mediaDetailId) || sentDiffers("requestType", doc.requestType)) {
      throw badRequest("mediaId / mediaDetailId / requestType cannot be changed");
    }

    // new values (not sent → current)
    const next = {
      length: readAmount(body, "length") ?? doc.length,
      width: readAmount(body, "width") ?? doc.width,
      lightingType: readText(body, "lightingType") ?? doc.lightingType,
      applicationAmount: readAmount(body, "applicationAmount") ?? doc.applicationAmount,
      bribeAmount: readAmount(body, "bribeAmount") ?? doc.bribeAmount,
      gstApplicable: doc.gstApplicable,
      yearAmounts: { year1: doc.yearAmounts?.year1 || 0, year2: doc.yearAmounts?.year2 || 0, year3: doc.yearAmounts?.year3 || 0 },
      quotationPDF: doc.quotationPDF ? doc.quotationPDF.toObject?.() || doc.quotationPDF : null,
      financialYears: plainFinancialYears(doc.financialYears), // ✅ NEW
    };
    if (body.gstApplicable !== undefined && body.gstApplicable !== null && body.gstApplicable !== "") {
      const g = Number(body.gstApplicable);
      if (![0, 1].includes(g)) throw badRequest("gstApplicable must be 0 (No) or 1 (Yes)");
      next.gstApplicable = g;
    }
    let yaRaw = body.yearAmounts;
    if (typeof yaRaw === "string" && yaRaw.trim()) {
      try { yaRaw = JSON.parse(yaRaw); } catch { throw badRequest("yearAmounts must be an object or JSON like {\"year1\":20000}"); }
    }
    if (yaRaw && typeof yaRaw === "object") {
      for (const y of ["year1", "year2", "year3"]) {
        const v = readAmount(yaRaw, y, `yearAmounts.${y}`);
        if (v !== undefined) next.yearAmounts[y] = v;
      }
    }
    // ✅ NEW — financialYearAmounts sent → replaces all 3 years (amounts + labels)
    const fya = readFinancialYearAmounts(body);
    if (fya) { next.yearAmounts = fya.yearAmounts; next.financialYears = fya.financialYears; }
    const qFile = (req.files || []).find((f) => f.fieldname === "quotationPDF");
    if (qFile) {
      const isPdf = qFile.mimetype === "application/pdf" || /\.pdf$/i.test(qFile.originalname || "");
      if (!isPdf) throw badRequest("quotationPDF must be a PDF file");
      next.quotationPDF = typeof req.processFile === "function" ? req.processFile(qFile) : null;
    }
    const remarkSent = body.requestRemark !== undefined || body.remark !== undefined;
    const requestRemark = remarkSent ? (readText(body, "requestRemark") ?? readText(body, "remark") ?? "") : doc.requestRemark;

    const current = doc.toObject();
    const changedFields = [];
    const oldVals = {};
    const newVals = {};
    for (const f of RESET_FIELDS) {
      const before = getPath(current, f) ?? null;
      const after = getPath(next, f) ?? null;
      const same = f === "quotationPDF" ? !qFile : String(before) === String(after);
      if (!same) { changedFields.push(f); oldVals[f] = before; newVals[f] = after; }
    }
    const remarkChanged = String(requestRemark || "") !== String(doc.requestRemark || "");
    if (remarkChanged) { changedFields.push("requestRemark"); oldVals.requestRemark = doc.requestRemark || ""; newVals.requestRemark = requestRemark || ""; }
    // ✅ NEW — financial year labels: tracked in editHistory, no approval reset on their own
    const oldFy = plainFinancialYears(current.financialYears);
    const fyChanged = [];
    ["year1", "year2", "year3"].forEach((y) => {
      if (oldFy[y] !== next.financialYears[y]) {
        const f = `financialYears.${y}`;
        fyChanged.push(f); changedFields.push(f); oldVals[f] = oldFy[y]; newVals[f] = next.financialYears[y];
      }
    });

    if (!changedFields.length) {
      return successResponse(res, "No changes to update", { ...toRequestResponse(doc), changedFields: [], approvalsReset: false }, 200);
    }

    const role = Number(req.user?.userType) || null;
    const now = nowIST();
    const amountsChanged = changedFields.some((f) => f !== "requestRemark" && !fyChanged.includes(f)); // ✅ CHANGED — year labels don't count
    if (fyChanged.length) { doc.financialYears = next.financialYears; doc.markModified("financialYears"); } // ✅ NEW
    if (amountsChanged) {
      const totals = computeLicenseTotals(next);
      oldVals.grandTotal = doc.grandTotal;
      Object.assign(doc, {
        length: next.length, width: next.width, lightingType: next.lightingType,
        applicationAmount: next.applicationAmount, bribeAmount: next.bribeAmount,
        gstApplicable: next.gstApplicable, yearAmounts: next.yearAmounts, quotationPDF: next.quotationPDF,
        ...totals,
      });
      newVals.grandTotal = doc.grandTotal;
    }
    if (remarkChanged) {
      doc.requestRemark = requestRemark || "";
      doc.requestRemarkBy = requestRemark ? req.user?.userName || "Admin" : "";
      doc.requestRemarkByRole = requestRemark ? role : null;
      doc.requestRemarkByRoleName = requestRemark && role ? ROLE_NAMES[role] || "" : "";
      doc.requestRemarkAt = requestRemark ? now : null;
    }

    // amounts changed after someone approved → approvals start again
    const steps = doc.approvalSteps || [];
    const approvalsReset = amountsChanged && steps.some((s) => s.status !== "Pending");
    const previousApprovalSteps = approvalsReset ? steps.map((s) => (s.toObject ? s.toObject() : { ...s })) : [];
    if (approvalsReset) {
      // ✅ CHANGED — reset to the License & EB Executive → CMD flow
      doc.approvalSteps = newApprovalSteps();
      doc.currentPendingRole = APPROVER_ROLES[0];
      doc.remark = "";
      doc.remarkBy = "";
      doc.remarkByRole = null;
      doc.remarkByRoleName = "";
      doc.remarkAt = null;
      doc.markModified("approvalSteps");
    }

    doc.editHistory = [...(doc.editHistory || []), {
      changedFields, old: oldVals, new: newVals, approvalsReset, previousApprovalSteps,
      editedBy: req.user?.userName || "Admin", editedByUserId: userIdOf(req.user), editedByRole: role, editedAt: now,
    }];
    doc.updatedAt = now;
    await doc.save();
    return successResponse(res, "License request updated", { ...toRequestResponse(doc), changedFields, approvalsReset }, 200);
  } catch (error) {
    return errorResponse(res, error.message, null, error.statusCode || 500);
  }
};

// ─────────────────────────────────────────────────────────────
// POST /admin/license-request   (✅ requestId sent → edit, see updateLicenseRequest)
// ─────────────────────────────────────────────────────────────
const createLicenseRequest = async (req, res) => {
  try {
    const body = req.body || {};
    if (body.requestId !== undefined && body.requestId !== null && body.requestId !== "") {
      return updateLicenseRequest(req, res);
    }
    const { mediaId, mediaDetailId } = body;
    if (!mediaId || !mongoose.Types.ObjectId.isValid(mediaId)) throw badRequest("Valid mediaId is required");
    if (!mediaDetailId || !mongoose.Types.ObjectId.isValid(mediaDetailId)) throw badRequest("Valid mediaDetailId is required");
    const requestType = String(body.requestType || "").trim().toUpperCase();
    if (!["NEW", "RENEWAL"].includes(requestType)) throw badRequest("requestType must be NEW or RENEWAL");

    let quotationPDF = null;
    const qFile = (req.files || []).find((f) => f.fieldname === "quotationPDF");
    if (qFile) {
      const isPdf = qFile.mimetype === "application/pdf" || /\.pdf$/i.test(qFile.originalname || "");
      if (!isPdf) throw badRequest("quotationPDF must be a PDF file");
      quotationPDF = typeof req.processFile === "function" ? req.processFile(qFile) : null;
    }

    let gstApplicable = 0;
    if (body.gstApplicable !== undefined && body.gstApplicable !== null && body.gstApplicable !== "") {
      gstApplicable = Number(body.gstApplicable);
      if (![0, 1].includes(gstApplicable)) throw badRequest("gstApplicable must be 0 (No) or 1 (Yes)");
    }
    let yaRaw = body.yearAmounts;
    if (typeof yaRaw === "string" && yaRaw.trim()) {
      try { yaRaw = JSON.parse(yaRaw); } catch { throw badRequest("yearAmounts must be an object or JSON like {\"year1\":20000}"); }
    }
    const ya = yaRaw && typeof yaRaw === "object" ? yaRaw : {};
    let yearAmounts = {
      year1: readAmount(ya, "year1", "yearAmounts.year1") ?? 0,
      year2: readAmount(ya, "year2", "yearAmounts.year2") ?? 0,
      year3: readAmount(ya, "year3", "yearAmounts.year3") ?? 0,
    };
    // ✅ NEW — { "2025-2026": 20000, … } → year1..3 (sorted) + labels; wins over yearAmounts
    const fya = readFinancialYearAmounts(body);
    if (fya) yearAmounts = fya.yearAmounts;
    const financialYears = fya ? fya.financialYears : plainFinancialYears(null);
    const applicationAmount = readAmount(body, "applicationAmount") ?? 0;
    const bribeAmount = readAmount(body, "bribeAmount") ?? 0;
    let length = readAmount(body, "length");
    let width = readAmount(body, "width");
    let lightingType = readText(body, "lightingType");
    // ✅ CHANGED — create remark is "requestRemark" (old key "remark" still accepted);
    // stored separately so approver remarks never overwrite it
    const requestRemark = readText(body, "requestRemark") || readText(body, "remark") || "";

    const media = await MediaOnboarding.findById(mediaId, "mediaDetails").lean();
    if (!media) return errorResponse(res, "Media not found", null, 404);
    const face = (media.mediaDetails || []).find((d) => String(d._id) === String(mediaDetailId));
    if (!face) throw badRequest("mediaDetailId does not belong to this mediaId");

    const license = await LicenseMaster.findOne({ mediaDetailId }).lean();
    if (requestType === "NEW" && license) throw badRequest("This face already has a license. Use RENEWAL");
    if (requestType === "RENEWAL" && !license) throw badRequest("No license to renew for this face. Use NEW");
    const open = await LicenseRequest.findOne({ mediaDetailId, status: { $in: OPEN_STATUSES } }, "requestNo").lean();
    if (open) throw badRequest(`A license request is already open for this face (${open.requestNo})`);

    // RENEWAL: size / lighting not sent → the current license's
    if (license) {
      if (length === undefined) length = Number(license.length) || 0;
      if (width === undefined) width = Number(license.width) || 0;
      if (lightingType === undefined) lightingType = license.lightingType || "";
    }
    length = length ?? 0;
    width = width ?? 0;
    lightingType = lightingType ?? "";

    const totals = computeLicenseTotals({ yearAmounts, gstApplicable, applicationAmount, bribeAmount, length, width });
    const role = Number(req.user?.userType) || null;
    const now = nowIST();
    const base = {
      requestType,
      mediaId,
      mediaDetailId,
      mediaCode: face.mediaCode || "",
      mediaName: face.mediaName || "",
      city: face.city || "",
      licenseMasterId: license ? license._id : null,
      length,
      width,
      lightingType,
      applicationAmount,
      yearAmounts,
      financialYears, // ✅ NEW
      gstApplicable,
      bribeAmount,
      ...totals,
      quotationPDF,
      status: "Pending",
      currentPendingRole: APPROVER_ROLES[0], // ✅ CHANGED — License & EB Executive first
      approvalSteps: newApprovalSteps(),
      cmdApprovedAt: null,
      paymentStatus: null,
      payment: null,
      completedAt: null,
      requestRemark,
      requestRemarkBy: requestRemark ? req.user?.userName || "Admin" : "",
      requestRemarkByRole: requestRemark ? role : null,
      requestRemarkByRoleName: requestRemark && role ? ROLE_NAMES[role] || "" : "",
      requestRemarkAt: requestRemark ? now : null,
      // common remark: filled by approvals only
      remark: "",
      remarkBy: "",
      remarkByRole: null,
      remarkByRoleName: "",
      remarkAt: null,
      requestedBy: req.user?.userName || "Admin",
      requestedByUserId: userIdOf(req.user),
      requestedByRole: role,
      requestedAt: now,
      updatedAt: now,
    };

    let doc = null;
    for (let attempt = 0; attempt < 5 && !doc; attempt++) {
      try {
        doc = await LicenseRequest.create({ ...base, ...(await nextRequestNo()) });
      } catch (e) {
        if (e?.code !== 11000 || attempt === 4) throw e;
      }
    }
    return successResponse(res, "License request created", toRequestResponse(doc), 200);
  } catch (error) {
    return errorResponse(res, error.message, null, error.statusCode || 500);
  }
};

// ─────────────────────────────────────────────────────────────
// POST /admin/license-request/approve   { requestId, remark? }   (role from token)
// ─────────────────────────────────────────────────────────────
const approveLicenseRequest = async (req, res) => {
  try {
    const role = Number(req.user?.userType);
    if (!APPROVER_ROLES.includes(role)) {
      return errorResponse(res, "Only License & EB Executive or CMD can approve", null, 403);
    }
    const { requestId } = req.body || {};
    if (!requestId) throw badRequest("requestId is required");
    if (!mongoose.Types.ObjectId.isValid(requestId)) throw badRequest("requestId is not valid");
    const doc = await LicenseRequest.findById(requestId);
    if (!doc) return errorResponse(res, "License request not found", null, 404);
    if (doc.status !== "Pending") throw badRequest("License request is not pending approval");

    const steps = doc.approvalSteps || [];
    const myStep = steps.find((s) => Number(s.role) === role);
    if (!myStep) throw badRequest("Approval step not found for this role");
    // ✅ CHANGED — before CMD approval an already-approved role can approve again:
    // only its by / at / remark are updated (flow and other steps unchanged)
    if (myStep.status === "Approved") {
      const reNow = nowIST();
      const reRemark = readText(req.body || {}, "remark");
      myStep.by = req.user?.userName || "Admin";
      myStep.byUserId = userIdOf(req.user);
      myStep.at = reNow;
      if (reRemark) {
        myStep.remark = reRemark;
        doc.remark = reRemark;
        doc.remarkBy = myStep.by;
        doc.remarkByRole = role;
        doc.remarkByRoleName = ROLE_NAMES[role];
        doc.remarkAt = reNow;
      }
      doc.markModified("approvalSteps");
      doc.updatedAt = reNow;
      await doc.save();
      return successResponse(res, `License request re-approved by ${ROLE_NAMES[role]}`, { ...toRequestResponse(doc), reApproved: true }, 200);
    }
    if (role !== 3 && Number(doc.currentPendingRole) !== role) {
      throw badRequest(`Waiting on ${ROLE_NAMES[doc.currentPendingRole] || "another role"} approval`);
    }

    const remark = readText(req.body || {}, "remark") || "";
    const now = nowIST();
    if (role === 3) {
      // CMD direct approve → earlier steps still pending are skipped
      steps.forEach((s) => { if (Number(s.role) !== 3 && s.status === "Pending") s.status = "Skipped"; }); // ✅ CHANGED — any non-CMD step
    }
    myStep.status = "Approved";
    myStep.by = req.user?.userName || "Admin";
    myStep.byUserId = userIdOf(req.user);
    myStep.at = now;
    myStep.remark = remark;
    if (remark) {
      doc.remark = remark;
      doc.remarkBy = myStep.by;
      doc.remarkByRole = role;
      doc.remarkByRoleName = ROLE_NAMES[role];
      doc.remarkAt = now;
    }
    if (role === 3) {
      doc.status = "Approved";
      doc.currentPendingRole = null;
      doc.cmdApprovedAt = now;
      doc.paymentStatus = "Pending";
    } else {
      // ✅ CHANGED — next step in this request's own order (7 → 3)
      const next = steps.slice(steps.indexOf(myStep) + 1).find((s) => s.status === "Pending");
      doc.currentPendingRole = next ? Number(next.role) : 3;
    }
    doc.markModified("approvalSteps");
    doc.updatedAt = now;
    await doc.save();
    // ✅ NEW — CMD approval → ADINN OOH bill number (same format / counter as rent bills), before the mail
    if (role === 3 && !doc.adinn_ooh_bills) {
      const billNo = await adinnOohBills.ensureLicenseAdinnOohBill({ mediaId: doc.mediaId, requestId: doc._id, dueMonth: monthLabel(now) || "", billDate: new Date() });
      if (billNo) {
        doc.adinn_ooh_bills = billNo;
        await doc.save();
      }
    }
    // ✅ NEW — CMD approval → license approval mail (CMD_APPROVAL_MAIL + MAIL_MODE rules; never fails the approval)
    const mail = role === 3 ? await sendLicenseCmdMail(doc) : null;
    return successResponse(res, `License request approved by ${ROLE_NAMES[role]}`, { ...toRequestResponse(doc), reApproved: false, ...(mail ? { mail } : {}) }, 200);
  } catch (error) {
    return errorResponse(res, error.message, null, error.statusCode || 500);
  }
};

// ─────────────────────────────────────────────────────────────
// POST /admin/license-request-list
// body (all optional): pageNumber, count, status, requestType, roleType (7/3, old 1/2 →
// waiting on that role; 3 = every Pending request), search (requestNo /
// mediaCode / mediaName), city (string / array / "A,B"), mediaId, mediaDetailId
// ─────────────────────────────────────────────────────────────
const listLicenseRequests = async (req, res) => {
  try {
    const body = req.body || {};
    const pageNumber = parseInt(body.pageNumber) || 1;
    const count = parseInt(body.count) || 10;

    const base = {};
    if (body.mediaId) {
      if (!mongoose.Types.ObjectId.isValid(body.mediaId)) throw badRequest("mediaId is not valid");
      base.mediaId = body.mediaId;
    }
    if (body.mediaDetailId) {
      if (!mongoose.Types.ObjectId.isValid(body.mediaDetailId)) throw badRequest("mediaDetailId is not valid");
      base.mediaDetailId = body.mediaDetailId;
    }
    const cities = (Array.isArray(body.city) ? body.city : body.city ? String(body.city).split(",") : [])
      .map((c) => String(c).trim()).filter(Boolean);
    if (cities.length) base.city = { $in: cities.map((c) => new RegExp(`^${escapeRegex(c)}$`, "i")) };
    const search = String(body.search || "").trim();
    if (search) {
      const rx = new RegExp(escapeRegex(search), "i");
      base.$or = [{ requestNo: rx }, { mediaCode: rx }, { mediaName: rx }];
    }
    const requestType = String(body.requestType || "").trim().toUpperCase();
    if (requestType) {
      if (!["NEW", "RENEWAL"].includes(requestType)) throw badRequest("requestType must be NEW or RENEWAL");
      base.requestType = requestType;
    }

    // counts: same base filters, without status / roleType
    const all = await LicenseRequest.find(base).sort({ requestedAt: -1, _id: -1 }).lean();
    const counts = {
      Pending: 0, Approved: 0, Paid: 0, Completed: 0,
      pendingAtExecutive: 0, pendingAtManager: 0, pendingAtCmd: 0, pendingAtLicenseEb: 0, // ✅ NEW — + 7
      newCount: 0, renewalCount: 0,
    };
    all.forEach((r) => {
      if (counts[r.status] !== undefined) counts[r.status] += 1;
      if (r.status === "Pending") {
        if (Number(r.currentPendingRole) === 1) counts.pendingAtExecutive += 1;
        if (Number(r.currentPendingRole) === 2) counts.pendingAtManager += 1;
        if (Number(r.currentPendingRole) === 3) counts.pendingAtCmd += 1;
        if (Number(r.currentPendingRole) === 7) counts.pendingAtLicenseEb += 1; // ✅ NEW
      }
      if (r.requestType === "NEW") counts.newCount += 1;
      if (r.requestType === "RENEWAL") counts.renewalCount += 1;
    });

    let list = all;
    const status = String(body.status || "").trim();
    if (status) {
      if (!["Pending", "Approved", "Paid", "Completed"].includes(status)) throw badRequest("status must be Pending, Approved, Paid or Completed");
      list = list.filter((r) => r.status === status);
    }
    const roleType = Number(body.roleType);
    if ([1, 2, 3, 7].includes(roleType)) { // ✅ CHANGED — + 7
      list = list.filter((r) => r.status === "Pending" && (roleType === 3 || Number(r.currentPendingRole) === roleType));
    }

    const summary = {
      grandTotal: round2(list.reduce((s, r) => s + (Number(r.grandTotal) || 0), 0)),
      paidAmount: round2(list.filter((r) => r.payment).reduce((s, r) => s + (Number(r.payment.paidAmount) || 0), 0)),
      paymentPendingAmount: round2(list.filter((r) => r.status === "Approved").reduce((s, r) => s + (Number(r.grandTotal) || 0), 0)),
    };
    const totalCount = list.length;
    const start = (pageNumber - 1) * count;
    return successResponse(res, "License request list fetched successfully", {
      pagination: { pageNumber, count, totalCount, totalPages: Math.ceil(totalCount / count) },
      counts,
      summary,
      list: list.slice(start, start + count).map(toRequestResponse),
    }, 200);
  } catch (error) {
    return errorResponse(res, error.message, null, error.statusCode || 500);
  }
};

// ─────────────────────────────────────────────────────────────
// Ledger rows (ledger-list / ledger-history / ledger-save response)
// ─────────────────────────────────────────────────────────────
const licenseLedgerRow = (r) => {
  const p = r.payment || null;
  return {
    licenseRequestId: r._id,
    requestNo: r.requestNo,
    requestType: r.requestType,
    billNo: r.adinn_ooh_bills || "", // ✅ NEW — ADINN OOH bill number (CMD approval)
    billType: "LICENSE",
    dueMonth: monthLabel(r.cmdApprovedAt),
    mediaDetailId: r.mediaDetailId,
    mediaCode: r.mediaCode,
    mediaName: r.mediaName,
    lightingType: r.lightingType,
    totalSqFt: r.totalSqFt,
    applicationAmount: r.applicationAmount,
    yearAmounts: r.yearAmounts,
    financialYearAmounts: toFinancialYearAmounts(r.financialYears, r.yearAmounts), // ✅ NEW
    totalAmount: r.totalAmount,
    gstApplicable: r.gstApplicable,
    gstPercentage: r.gstPercentage,
    gstAmount: r.gstAmount,
    gstHold: false,
    bribeAmount: r.bribeAmount,
    amount: r.grandTotal,
    cmdApprovedAt: r.cmdApprovedAt,
    isPaid: !!p,
    paymentStatus: p ? "Paid" : "Unpaid",
    paymentMode: p ? p.paymentMode : null,
    utrNumber: p ? p.utrNumber || "" : "",
    bankRefNo: p ? p.bankRefNo || "" : "",
    paidDate: p ? p.paidDate : null,
    remark: p ? p.remark || "" : "",
    paidBy: p ? p.paidBy || "" : "",
    paidAt: p ? p.paidAt : null,
  };
};

const licenseLedgerTotals = (rows) => {
  const paid = rows.filter((r) => r.isPaid);
  const unpaid = rows.filter((r) => !r.isPaid);
  const sum = (list, k) => round2(list.reduce((s, r) => s + (Number(r[k]) || 0), 0));
  return {
    count: rows.length,
    totalAmount: sum(rows, "amount"),
    gstAmount: sum(rows, "gstAmount"),
    paidCount: paid.length,
    paidAmount: sum(paid, "amount"),
    unpaidCount: unpaid.length,
    unpaidAmount: sum(unpaid, "amount"),
  };
};

/** mediaId → licenseLedger rows (CMD approved requests); inRange(date) optional (by CMD approval date) */
const licenseLedgerByMedia = async (mediaIds, inRange = null) => {
  const ids = (mediaIds || []).filter((id) => mongoose.Types.ObjectId.isValid(String(id))).map((id) => new mongoose.Types.ObjectId(String(id)));
  const map = new Map();
  if (!ids.length) return map;
  const docs = await LicenseRequest.find({ mediaId: { $in: ids }, status: { $in: LEDGER_STATUSES } }).sort({ cmdApprovedAt: 1, _id: 1 }).lean();
  docs.forEach((r) => {
    if (inRange && r.cmdApprovedAt && !inRange(new Date(r.cmdApprovedAt))) return;
    const k = String(r.mediaId);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(licenseLedgerRow(r));
  });
  return map;
};

// ─────────────────────────────────────────────────────────────
// POST /admin/ledger-save — array (or one object) of { entryType: "license", … }
// All items checked first; any error → nothing saved.
// ─────────────────────────────────────────────────────────────
const isLicenseItem = (x) => !!x && typeof x === "object" && String(x.entryType || "").toLowerCase() === "license";
const isLicenseLedgerBody = (body) =>
  Array.isArray(body) ? body.length > 0 && body.every(isLicenseItem) : isLicenseItem(body);
const hasMixedLicenseItems = (body) => Array.isArray(body) && body.some(isLicenseItem) && !body.every(isLicenseItem);

const parsePaidDate = (v) => {
  if (v === undefined || v === null || v === "") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v).trim());
  if (!m) return undefined;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return Number.isNaN(d.getTime()) ? undefined : d;
};

const saveLicenseLedgerPayments = async (req, res) => {
  try {
    if (hasMixedLicenseItems(req.body)) {
      return errorResponse(res, "License entries cannot be mixed with rent / GST entries in one request", null, 400);
    }
    const items = Array.isArray(req.body) ? req.body : [req.body];
    const errors = [];
    const seen = new Set();
    const validIds = items.map((it) => it?.licenseRequestId).filter((id) => id && mongoose.Types.ObjectId.isValid(String(id)));
    const docs = validIds.length ? await LicenseRequest.find({ _id: { $in: validIds } }) : [];
    const byId = new Map(docs.map((d) => [String(d._id), d]));
    const today = nowIST();
    const todayDate = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));
    const planned = [];

    items.forEach((it, index) => {
      const fail = (message) => errors.push({ index, licenseRequestId: it?.licenseRequestId || null, message });
      const id = it?.licenseRequestId;
      if (!id) return fail("licenseRequestId is required");
      if (!mongoose.Types.ObjectId.isValid(String(id))) return fail("licenseRequestId is not valid");
      if (seen.has(String(id))) return fail("Same licenseRequestId sent twice in this request");
      seen.add(String(id));
      const doc = byId.get(String(id));
      if (!doc) return fail("License request not found");
      if (it.mediaId && String(doc.mediaId) !== String(it.mediaId)) return fail("License request does not belong to this mediaId");
      if (doc.payment) return fail(`License payment already saved (UTR ${doc.payment.utrNumber || doc.payment.paymentMode})`);
      if (doc.status !== "Approved") return fail("CMD approval pending for this license request");
      const paymentMode = String(it.paymentMode || "").trim();
      if (!["Online", "Cash"].includes(paymentMode)) return fail("paymentMode must be Online or Cash");
      const utrNumber = String(it.utrNumber || "").trim();
      if (paymentMode === "Online" && !utrNumber) return fail("utrNumber is required when paymentMode is Online");
      const paidDate = parsePaidDate(it.date);
      if (paidDate === undefined) return fail("date must be YYYY-MM-DD");
      planned.push({
        index,
        doc,
        payment: {
          paymentMode,
          utrNumber,
          bankRefNo: String(it.bankRefNo || "").trim(),
          paidAmount: Number(doc.grandTotal) || 0,
          paidDate: paidDate || todayDate,
          remark: String(it.remark || "").trim(),
          paidBy: req.user?.userName || "Admin",
          paidByUserId: userIdOf(req.user),
          paidAt: nowIST(),
        },
      });
    });

    if (errors.length) {
      return errorResponse(res, `License payments not saved: ${errors.length} of ${items.length} items have errors`, { errors }, 400);
    }

    const results = [];
    for (const p of planned) {
      p.doc.payment = p.payment;
      p.doc.paymentStatus = "Paid";
      p.doc.status = "Paid";
      p.doc.updatedAt = nowIST();
      // ✅ NEW — license already saved from this request (before payment) → payment copied there, request Completed
      let licenseUpdated = false;
      if (p.doc.licenseMasterId) {
        const lic = await LicenseMaster.findOne({ _id: p.doc.licenseMasterId, licenseRequestId: p.doc._id });
        if (lic) {
          const pay = p.payment;
          lic.payment = { paymentMode: pay.paymentMode, utrNumber: pay.utrNumber, bankRefNo: pay.bankRefNo, paidAmount: pay.paidAmount, paidDate: pay.paidDate, remark: pay.remark, paidBy: pay.paidBy, paidAt: pay.paidAt };
          lic.updatedAt = nowIST();
          await lic.save();
          p.doc.status = "Completed";
          p.doc.completedAt = nowIST();
          licenseUpdated = true;
        }
      }
      await p.doc.save();
      const o = p.doc.toObject();
      results.push({
        index: p.index,
        status: "saved",
        mediaId: o.mediaId,
        licenseRequestId: o._id,
        requestNo: o.requestNo,
        requestStatus: o.status,
        licenseUpdated, // ✅ NEW — true: license already saved → payment copied, request Completed
        licenseLedger: licenseLedgerRow(o),
      });
    }
    return successResponse(res, `License payments saved (${results.length})`, {
      savedCount: results.length,
      totalPaidAmount: round2(results.reduce((s, r) => s + (Number(r.licenseLedger.amount) || 0), 0)),
      results,
    }, 200);
  } catch (error) {
    return errorResponse(res, error.message, null, error.statusCode || 500);
  }
};

module.exports = {
  createLicenseRequest,
  updateLicenseRequest,
  approveLicenseRequest,
  listLicenseRequests,
  saveLicenseLedgerPayments,
  isLicenseLedgerBody,
  hasMixedLicenseItems,
  licenseLedgerRow,
  licenseLedgerTotals,
  licenseLedgerByMedia,
  ROLE_NAMES,
};
