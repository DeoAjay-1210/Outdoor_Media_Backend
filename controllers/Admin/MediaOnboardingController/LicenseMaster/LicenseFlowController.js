// ─────────────────────────────────────────────────────────────
// ✅ NEW — License flow (replaces the old license request / master save / license ledger)
//   Step 1  POST /admin/license-application           userType 1  create / edit (+ resubmit after reject)
//   Step 2  POST /admin/license-application-approval  CMD         action 1 approve (→ mail) / 2 reject
//   Step 3  POST /admin/license-application-receipt   userType 1  receipt PDF
//   Step 4  POST /admin/license-amount-request        userType 1  first (licenseApplicationId) / renewal (licenseId)
//   Step 5  POST /admin/license-amount-approval       CMD         action 1 approve (→ mail) / 2 reject
//   Step 6  POST /admin/license-issue                 userType 1  Online / DD, License No, License PDF → License Master
// One application per face; every later license is a renewal (Step 4 with licenseId).
// ✅ NEW — or a Renewal Application (applicationType 4): Step 1 with licenseId → same Steps 2–6 as a
// new license; Step 6 renews that License Master (old license → licenseHistory, renewalCount + 1).
// No GST, no ledger entry.
// ─────────────────────────────────────────────────────────────
const LicenseApplication = require("../../../../models/Admin/MediaOnboardingSchema/LicenseApplicationSchema");
const LicenseAmountRequest = require("../../../../models/Admin/MediaOnboardingSchema/LicenseAmountRequestSchema");
const LicenseMaster = require("../../../../models/Admin/MediaOnboardingSchema/LicenseMasterSchema");
const MediaOnboarding = require("../../../../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema");
const { successResponse, errorResponse } = require("../../../../utils/response");
const { licenseStatusOf, LICENSE_STATUS_NAMES } = require("../../../../utils/licenseStatusSync");
const { sendLicenseCmdMail } = require("./licenseCmdMail");
const { notifyLicenseChat } = require("./licenseChat"); // ✅ NEW — Google Chat (License space)
const { rememberDistributionNames } = require("./LicenseDistributionNameController"); // ✅ NEW — saved distribution names
const { assertOtherAmountsReady, linkOtherAmountToAmountRequest } = require("./LicenseOtherAmountController"); // ✅ NEW — Other Amounts step
const H = require("../../../../utils/licenseFlowHelpers");
const AS = require("../../../../utils/licenseApplicationStatus"); // ✅ NEW — Application Status

const { nowIST, round2, badRequest, forbidden, notFound, isId, isSent, userIdOf, LICENSE_EB_ROLE, CMD_ROLE, APPLICATION_DOCUMENTS } = H;

const requireRole = (req, role, message) => {
  if (Number(req.user?.userType) !== role) throw forbidden(message);
};
const fail = (res, error) => errorResponse(res, error.message, null, error.statusCode || 500);
const plain = (d) => (d && d.toObject ? d.toObject() : d ? { ...d } : null);
const fileOrNull = (f) => H.plainFile(f);

// ─────────────────────────────────────────────────────────────
// response shapes
// ─────────────────────────────────────────────────────────────
const APPLICATION_NEXT_ACTION = {
  Pending: "Waiting for CMD approval (application)",
  Rejected: "Edit & resubmit",
  Approved: "Upload receipt",
  "Receipt Uploaded": "Send amount request",
  Saved: "Send amount request", // type 2 Renewal
  Existing: "Licensed", // type 3
};
/** ✅ NEW — "Not Uploaded" set automatically (receipt saved / renewal saved); no-op once a status exists */
const setDefaultApplicationStatus = (doc, user, now, remark) => {
  if (doc.applicationStatus) return;
  doc.applicationStatus = AS.DEFAULT_APPLICATION_STATUS;
  doc.applicationStatusAt = now;
  doc.applicationStatusBy = user?.userName || "";
  doc.applicationStatusHistory = [
    ...(doc.applicationStatusHistory || []),
    AS.statusHistoryEntry({ status: AS.DEFAULT_APPLICATION_STATUS, previousStatus: "", statusAt: now, remark, user, at: now }),
  ];
  if (typeof doc.markModified === "function") doc.markModified("applicationStatusHistory");
};

/** ✅ NEW — Application Status "Licensed" set by the system (final license saved / existing license created) */
const licensedStatusFields = (doc, user, now, remark) => {
  const previous = AS.applicationStatusOf(doc);
  return {
    applicationStatus: AS.LICENSED_STATUS,
    applicationStatusAt: now,
    applicationStatusBy: user?.userName || "",
    applicationStatusHistory: [
      ...(doc?.applicationStatusHistory || []),
      AS.statusHistoryEntry({ status: AS.LICENSED_STATUS, previousStatus: previous === AS.LICENSED_STATUS ? "" : previous, statusAt: now, remark, user, at: now }),
    ],
  };
};

// ✅ CHANGED — opts.amountRequestSent: Application Status locked (detail screen passes it)
const toApplicationResponse = (doc, opts = {}) => {
  const a = plain(doc);
  if (!a) return null;
  const documents = {};
  Object.keys(APPLICATION_DOCUMENTS).forEach((k) => (documents[k] = fileOrNull(a.documents?.[k])));
  const receipt = a.receipt
    ? {
        ...a.receipt,
        paymentType: a.receipt.paymentType || "", // ✅ NEW
        onlineReceiptPDF: fileOrNull(a.receipt.onlineReceiptPDF), // ✅ NEW
        ddPDF: fileOrNull(a.receipt.ddPDF), // ✅ NEW
        receiptPDF: fileOrNull(a.receipt.receiptPDF),
      }
    : null;
  return {
    licenseApplicationId: a._id,
    mediaId: a.mediaId,
    mediaDetailId: a.mediaDetailId,
    mediaCode: a.mediaCode,
    mediaName: a.mediaName,
    city: a.city,
    cityFlow: a.cityFlow || H.cityFlowOf(a.city), // ✅ NEW
    hasElectrical: !!a.hasElectrical, // ✅ NEW
    applicationPaymentType: a.applicationPaymentType || "", // ✅ NEW
    applicationDdBeneficiaryName: a.applicationDdBeneficiaryName || "", // ✅ NEW
    cityDecision: a.cityDecision ? { ...a.cityDecision, letter: fileOrNull(a.cityDecision.letter) } : null, // ✅ NEW
    applicationNumber: a.applicationNumber,
    applicationAmount: a.applicationAmount,
    applicationType: a.applicationType,
    applicationTypeName: H.APPLICATION_TYPES[a.applicationType] || "",
    licenseId: a.licenseId || null, // ✅ NEW — type 4: license being renewed
    cycle: a.cycle || 1, // ✅ NEW
    propertyId: a.propertyId,
    lightingType: a.lightingType,
    length: a.length,
    breadth: a.breadth,
    width: a.width,
    totalSqFt: a.totalSqFt,
    propertyOwners: a.propertyOwners || [],
    noOfYears: a.noOfYears,
    hoardingBoundary: H.plainHoardingBoundary(a.hoardingBoundary), // ✅ NEW
    documents,
    status: a.status,
    approvalSteps: H.presentApplicationSteps(a), // ✅ CHANGED — submitter step reads Created; ✅ + Rental Manager step
    approvalHistory: a.approvalHistory || [],
    cmdApprovedAt: a.cmdApprovedAt || null,
    managerApprovalStatus: H.managerApprovalStatusOf(a), // ✅ NEW — Pending / Approved / Rejected / Skipped / ""
    pendingManagerApproval: a.status === "Pending" && H.managerApprovalStatusOf(a) === "Pending", // ✅ NEW
    rejectReason: a.rejectReason || "",
    rejectedAt: a.rejectedAt || null,
    lastRejectReason: a.lastRejectReason || "",
    resubmitCount: a.resubmitCount || 0,
    receipt,
    // ✅ NEW — Application Status (own key: `status` above is the approval workflow status)
    applicationStatusInfo: AS.toApplicationStatusResponse(a, opts),
    isCancelled: AS.isCancelledApplication(a),
    remark: a.remark || "",
    nextAction: AS.isCancelledApplication(a)
      ? "Cancelled — create a new application"
      : a.status === "Pending" && H.managerApprovalStatusOf(a) === "Pending"
      ? "Waiting for Rental Manager / CMD approval (application)" // ✅ NEW
      : APPLICATION_NEXT_ACTION[a.status] || "",
    createdBy: a.createdBy,
    createdAt: a.createdAt,
    updatedBy: a.updatedBy,
    updatedAt: a.updatedAt,
  };
};

const AMOUNT_NEXT_ACTION = {
  Pending: "Waiting for CMD approval (amount)",
  Rejected: "Edit & resubmit",
  Approved: "Issue license",
  Licensed: "Licensed",
};
const toAmountResponse = (doc) => {
  const r = plain(doc);
  if (!r) return null;
  return {
    amountRequestId: r._id,
    requestType: r.requestType,
    licenseApplicationId: r.licenseApplicationId || null,
    licenseId: r.licenseId || null,
    mediaId: r.mediaId,
    mediaDetailId: r.mediaDetailId,
    mediaCode: r.mediaCode,
    mediaName: r.mediaName,
    city: r.city,
    financialYearAmounts: H.toYearObject(r.financialYearAmounts),
    years: (r.financialYearAmounts || []).map((y) => y.year),
    licenseAmount: r.licenseAmount,
    otherAmounts: r.otherAmounts || [],
    otherAmount: r.otherAmount,
    flagAmountEnabled: r.flagAmountEnabled,
    flagAmount: r.flagAmount,
    flagAmountPDF: fileOrNull(r.flagAmountPDF),
    flagPaymentType: r.flagPaymentType || "", // ✅ NEW
    flagDdPDF: fileOrNull(r.flagDdPDF), // ✅ NEW
    gstEnabled: r.gstEnabled || 0, // ✅ NEW
    gstAmount: r.gstAmount || 0,
    lwfAmount: r.lwfAmount || 0,
    applicationFeeAmount: r.applicationFeeAmount || 0,
    demandPDF: fileOrNull(r.demandPDF),
    demandExtracted: r.demandExtracted || null,
    paymentType: r.paymentType || "",
    ddBeneficiaries: r.ddBeneficiaries || {},
    issueDocs: r.issueDocs
      ? {
          ddPDF: fileOrNull(r.issueDocs.ddPDF),
          gstDdPDF: fileOrNull(r.issueDocs.gstDdPDF),
          appFeeDdPDF: fileOrNull(r.issueDocs.appFeeDdPDF),
          combinedDdPDF: fileOrNull(r.issueDocs.combinedDdPDF),
          combinedDds: Array.isArray(r.issueDocs.combinedDds) ? r.issueDocs.combinedDds : [],
          urns: r.issueDocs.urns || {},
          ddSavedAt: r.issueDocs.ddSavedAt || null,
          ddAcknowledgementPDF: fileOrNull(r.issueDocs.ddAcknowledgementPDF),
          ackSavedAt: r.issueDocs.ackSavedAt || null,
        }
      : null,
    totalAmount: r.totalAmount,
    status: r.status,
    approvalSteps: r.requestType === "Existing" ? H.presentSteps(r.approvalSteps) : H.presentApplicationSteps(r), // ✅ CHANGED — + Rental Manager step
    approvalHistory: r.approvalHistory || [],
    cmdApprovedAt: r.cmdApprovedAt || null,
    managerApprovalStatus: r.requestType === "Existing" ? "" : H.managerApprovalStatusOf(r), // ✅ NEW
    pendingManagerApproval: r.status === "Pending" && H.managerApprovalStatusOf(r) === "Pending", // ✅ NEW
    rejectReason: r.rejectReason || "",
    rejectedAt: r.rejectedAt || null,
    lastRejectReason: r.lastRejectReason || "",
    resubmitCount: r.resubmitCount || 0,
    issuedLicenseId: r.issuedLicenseId || null,
    issuedLicenseNumber: r.issuedLicenseNumber || "",
    licensedAt: r.licensedAt || null,
    remark: r.remark || "",
    nextAction: r.status === "Pending" && r.requestType !== "Existing" && H.managerApprovalStatusOf(r) === "Pending"
      ? "Waiting for Rental Manager / CMD approval (amount)" // ✅ NEW
      : AMOUNT_NEXT_ACTION[r.status] || "",
    requestedBy: r.requestedBy,
    requestedAt: r.requestedAt,
    updatedBy: r.updatedBy,
    updatedAt: r.updatedAt,
  };
};

const LICENSE_KEYS = [
  "licenseApplicationId", "amountRequestId", "requestType", "applicationNumber", "propertyId", "lightingType",
  "length", "breadth", "width", "totalSqFt", "hoardingBoundary", "licenseNumber", "paymentType", "ddPDF", "onlineReceiptPDF", "appFeeDdPDF", "gstDdPDF", "ddAcknowledgementPDF", "ddVerification", "gstEnabled", "gstAmount", "lwfAmount", "applicationFeeAmount", "urnNumber", "beneficiaryName", "licenseDate", "validFrom", "licenseValidTill",
  "financialYearAmounts", "licenseAmount", "otherAmounts", "otherAmount", "flagAmountEnabled", "flagAmount",
  "flagAmountPDF", "flagPaymentType", "flagDdPDF", "totalAmount", "licensePDF", "remark", "issuedBy", "issuedByUserId", "issuedAt",
];
// face identity / bookkeeping of a License Master record — not part of a license snapshot
const LICENSE_IDENTITY_KEYS = new Set([
  "_id", "mediaId", "mediaDetailId", "mediaCode", "mediaName", "city", "licenseHistory", "renewalCount",
  "createdAt", "updatedAt", "licenseStatusUpdatedAt",
]);
const licenseView = (l) => ({
  licenseApplicationId: l.licenseApplicationId || null,
  amountRequestId: l.amountRequestId || null,
  requestType: l.requestType || "",
  applicationNumber: l.applicationNumber || "",
  propertyId: l.propertyId || "",
  lightingType: l.lightingType || "",
  length: l.length || 0,
  breadth: l.breadth || 0,
  width: l.width || 0,
  totalSqFt: l.totalSqFt || 0,
  hoardingBoundary: H.plainHoardingBoundary(l.hoardingBoundary), // ✅ NEW
  licenseNumber: l.licenseNumber || "",
  licenseDate: l.licenseDate || null, // ✅ NEW
  paymentType: l.paymentType || "",
  ddPDF: fileOrNull(l.ddPDF),
  onlineReceiptPDF: fileOrNull(l.onlineReceiptPDF), // ✅ NEW
  appFeeDdPDF: fileOrNull(l.appFeeDdPDF), // ✅ NEW — other cities
  gstDdPDF: fileOrNull(l.gstDdPDF),
  ddAcknowledgementPDF: fileOrNull(l.ddAcknowledgementPDF),
  ddVerification: l.ddVerification || null,
  gstEnabled: l.gstEnabled || 0,
  gstAmount: l.gstAmount || 0,
  lwfAmount: l.lwfAmount || 0,
  applicationFeeAmount: l.applicationFeeAmount || 0,
  urnNumber: l.urnNumber || "", // ✅ NEW
  beneficiaryName: l.beneficiaryName || "", // ✅ NEW
  validFrom: l.validFrom || null,
  validTill: l.licenseValidTill || null,
  licenseStatus: l.licenseStatus ?? null,
  licenseStatusName: l.licenseStatus ? LICENSE_STATUS_NAMES[l.licenseStatus] || "" : "",
  financialYearAmounts: H.toYearObject(l.financialYearAmounts),
  licenseAmount: l.licenseAmount || 0,
  otherAmounts: l.otherAmounts || [],
  otherAmount: l.otherAmount || 0,
  flagAmountEnabled: l.flagAmountEnabled || 0,
  flagAmount: l.flagAmount || 0,
  flagAmountPDF: fileOrNull(l.flagAmountPDF),
  flagPaymentType: l.flagPaymentType || "", // ✅ NEW
  flagDdPDF: fileOrNull(l.flagDdPDF), // ✅ NEW
  totalAmount: l.totalAmount || 0,
  licensePDF: fileOrNull(l.licensePDF),
  remark: l.remark || "",
  issuedBy: l.issuedBy || "",
  issuedAt: l.issuedAt || null,
});
const toLicenseResponse = (doc) => {
  const l = plain(doc);
  if (!l) return null;
  return {
    licenseId: l._id,
    mediaId: l.mediaId,
    mediaDetailId: l.mediaDetailId,
    mediaCode: l.mediaCode,
    mediaName: l.mediaName,
    city: l.city,
    ...licenseView(l),
    renewalCount: l.renewalCount || 0,
    licenseHistory: (l.licenseHistory || []).map((h) => ({
      historyId: h._id,
      version: h.version,
      ...licenseView(h),
      movedToHistoryAt: h.movedToHistoryAt || null,
      movedToHistoryBy: h.movedToHistoryBy || "",
    })),
    updatedAt: l.updatedAt,
  };
};

// ─────────────────────────────────────────────────────────────
// Step 1 — POST /admin/license-application (form-data)
// ─────────────────────────────────────────────────────────────
const readApplicationFields = (req) => {
  const body = req.body || {};
  const out = {};
  ["applicationNumber", "propertyId", "lightingType", "remark", "applicationDdBeneficiaryName"].forEach((k) => {
    const v = H.readText(body, k);
    if (v !== undefined) out[k] = v;
  });
  ["applicationAmount", "length", "breadth", "width"].forEach((k) => {
    const v = H.readAmount(body, k);
    if (v !== undefined) out[k] = v;
  });
  if (isSent(body.noOfYears)) {
    const n = Number(body.noOfYears);
    if (![1, 2, 3].includes(n)) throw badRequest("noOfYears must be 1, 2 or 3");
    out.noOfYears = n;
  }
  const owners = H.readPropertyOwners(body);
  if (owners !== undefined) out.propertyOwners = owners;
  const boundary = H.readHoardingBoundary(body); // ✅ NEW
  if (boundary !== undefined) out.hoardingBoundary = boundary;
  // ✅ NEW — electrical yes / no; Chennai application payment option (Online / DD)
  if (isSent(body.hasElectrical)) out.hasElectrical = ["1", "true", "yes"].includes(String(body.hasElectrical).toLowerCase());
  if (body.applicationPaymentType !== undefined) {
    const p = String(body.applicationPaymentType ?? "").trim();
    if (p && !["Online", "DD"].includes(p)) throw badRequest("applicationPaymentType must be Online or DD");
    out.applicationPaymentType = p;
  }
  const documents = {};
  Object.keys(APPLICATION_DOCUMENTS).forEach((k) => {
    const f = H.pdfFromReq(req, k);
    if (f !== undefined) documents[k] = f;
  });
  return { fields: out, documents };
};

// ✅ NEW — applicationType: 1 New (CMD → receipt → amount) / 2 Renewal (no application
// approval / receipt → amount request) / 3 Existing (no approval: license saved at once)
const readApplicationType = (body) => {
  if (!isSent(body.applicationType)) return undefined;
  const t = Number(body.applicationType);
  if (![1, 2, 3, 4].includes(t)) throw badRequest("applicationType must be 1 (New), 2 (Renewal), 3 (Existing) or 4 (Renewal Application)"); // ✅ CHANGED — + 4
  return t;
};

const sqFt = (length, breadth) => round2((Number(length) || 0) * (Number(breadth) || 0));

/** comparable string of an application field (arrays / objects by value) */
const fieldKey = (k, v) => {
  if (k === "propertyOwners") return JSON.stringify((v || []).map((o) => o.name));
  if (k === "hoardingBoundary") return JSON.stringify(H.plainHoardingBoundary(v)); // ✅ NEW
  return String(v ?? "");
};

/** apply sent application fields / documents to a doc; returns changed field names */
const applyApplicationChanges = (doc, fields, documents) => {
  const changedFields = [];
  Object.entries(fields).forEach(([k, v]) => {
    const before = fieldKey(k, doc[k]);
    const after = fieldKey(k, v);
    if (before !== after) {
      doc[k] = v;
      changedFields.push(k);
    }
  });
  Object.entries(documents).forEach(([k, f]) => {
    doc.documents = { ...(plain(doc.documents) || {}), [k]: f };
    changedFields.push(k);
  });
  if (changedFields.includes("length") || changedFields.includes("breadth")) doc.totalSqFt = sqFt(doc.length, doc.breadth);
  if (typeof doc.markModified === "function") doc.markModified("documents");
  return changedFields;
};

// ── type 3 (Existing): license fields sent with the application ──
const readExistingLicenseFields = (req) => {
  const body = req.body || {};
  const out = {};
  const licenseNumber = H.readText(body, "licenseNumber");
  if (licenseNumber !== undefined) out.licenseNumber = licenseNumber;
  if (body.paymentType !== undefined) {
    const p = String(body.paymentType ?? "").trim();
    if (p && !["Online", "DD"].includes(p)) throw badRequest("paymentType must be Online or DD");
    out.paymentType = p;
  }
  const validFrom = H.readDate(body, "validFrom");
  if (validFrom !== undefined) out.validFrom = validFrom;
  const validTill = H.readDate(body, "validTill");
  if (validTill !== undefined) out.licenseValidTill = validTill;
  ["ddPDF", "onlineReceiptPDF", "licensePDF", "flagAmountPDF", "flagDdPDF"].forEach((k) => { // ✅ + onlineReceiptPDF, flagDdPDF
    const f = H.pdfFromReq(req, k);
    if (f !== undefined) out[k] = f;
  });
  // ✅ NEW — same as a New License: flag amount payment option, DD URN / beneficiary, license date
  if (body.flagPaymentType !== undefined) {
    const f = String(body.flagPaymentType ?? "").trim();
    if (f && !["Online", "DD"].includes(f)) throw badRequest("flagPaymentType must be Online or DD");
    out.flagPaymentType = f;
  }
  ["urnNumber", "beneficiaryName"].forEach((k) => {
    const v = H.readText(body, k);
    if (v !== undefined) out[k] = v;
  });
  const licenseDate = H.readDate(body, "licenseDate");
  if (licenseDate !== undefined) out.licenseDate = licenseDate;
  const receipt = {};
  // ✅ NEW — receipt payment type + its PDF (own keys: ddPDF / onlineReceiptPDF are the license's here)
  if (body.receiptPaymentType !== undefined) {
    const p = String(body.receiptPaymentType ?? "").trim();
    if (p && !["Online", "DD"].includes(p)) throw badRequest("receiptPaymentType must be Online or DD");
    receipt.paymentType = p;
  }
  const receiptOnline = H.pdfFromReq(req, "receiptOnlineReceiptPDF");
  if (receiptOnline !== undefined) receipt.onlineReceiptPDF = receiptOnline;
  const receiptDd = H.pdfFromReq(req, "receiptDdPDF");
  if (receiptDd !== undefined) receipt.ddPDF = receiptDd;
  // ✅ NEW — receipt DD URN / Beneficiary (own keys: urnNumber / beneficiaryName are the license's)
  const receiptUrn = H.readText(body, "receiptUrnNumber");
  if (receiptUrn !== undefined) receipt.urnNumber = receiptUrn;
  const receiptBeneficiary = H.readText(body, "receiptBeneficiaryName");
  if (receiptBeneficiary !== undefined) receipt.beneficiaryName = receiptBeneficiary;
  const receiptNumber = H.readText(body, "receiptNumber");
  if (receiptNumber !== undefined) receipt.receiptNumber = receiptNumber;
  const receiptDate = H.readDate(body, "receiptDate");
  if (receiptDate !== undefined) {
    H.assertNotFutureDate(receiptDate, "receiptDate"); // ✅ NEW — up to today only
    receipt.receiptDate = receiptDate;
  }
  const receiptPDF = H.pdfFromReq(req, "receiptPDF");
  if (receiptPDF !== undefined) receipt.receiptPDF = receiptPDF;
  return { license: out, receipt };
};

/** final checks of a type 3 license (after create / edit values are merged) */
// ✅ CHANGED — other cities: every PDF is optional (Chennai keeps them required)
const checkExistingLicense = (lic, flagAmountEnabled, cityFlow = "Chennai") => {
  if (!lic.licenseNumber) throw badRequest("licenseNumber is required (applicationType 3)");
  // ✅ CHANGED — validFrom is optional (not sent → null); checked against validTill only when sent
  if (!lic.licenseValidTill) throw badRequest("validTill is required (applicationType 3)");
  if (lic.validFrom && new Date(lic.licenseValidTill) <= new Date(lic.validFrom)) throw badRequest("validTill must be after validFrom");
  if (cityFlow === "Other") return;
  if (!H.plainFile(lic.licensePDF)) throw badRequest("licensePDF is required (applicationType 3)");
  if (lic.paymentType === "DD" && !H.plainFile(lic.ddPDF)) throw badRequest("ddPDF is required for DD");
  if (Number(flagAmountEnabled) === 1 && !H.plainFile(lic.flagAmountPDF)) throw badRequest("flagAmountPDF is required when flagAmountEnabled is 1");
  if (Number(flagAmountEnabled) === 1 && lic.flagPaymentType === "DD" && !H.plainFile(lic.flagDdPDF)) {
    throw badRequest("flagDdPDF (Flag amount DD) is required");
  }
};

/**
 * ✅ NEW — type 3: beneficiary names read from the uploaded DDs (flag DD; other cities also the
 * Financial Year + LWF and GST DDs). Read from the PDFs on the app, so never required here.
 */
const readExistingBeneficiaries = (body, current = {}, { flagIsDd = false, otherCityDd = false } = {}) => {
  const sent = H.readJson(body, "ddBeneficiaries");
  const names = sent && typeof sent === "object" ? sent : current || {};
  const clean = (k) => String(names?.[k] ?? "").trim();
  return {
    applicationFee: "",
    licenseLwf: otherCityDd ? clean("licenseLwf") : "",
    gst: otherCityDd ? clean("gst") : "",
    flag: flagIsDd ? clean("flag") : "",
  };
};

/**
 * ✅ NEW — type 3, other cities, DD (same as the New License final step): Financial Year + LWF DD
 * (ddPDF) and GST DD — one PDF each or both in one combined PDF — + the DD acknowledgement, all
 * optional. A DD in the combined PDF points to that file. URNs (ddUrns JSON) are kept for any city.
 */
const readExistingDdDocs = (req, lic, cityFlow, current = {}) => {
  const body = req.body || {};
  const sentUrns = H.readJson(body, "ddUrns");
  const urns = { ...(current.urns || {}), ...(sentUrns && typeof sentUrns === "object" ? sentUrns : {}) };
  Object.keys(urns).forEach((k) => {
    urns[k] = String(urns[k] ?? "").trim();
  });
  if (cityFlow !== "Other" || lic.paymentType !== "DD") {
    return { urns, gstDdPDF: null, combinedDdPDF: null, combinedDds: [], ddAcknowledgementPDF: null };
  }
  const wanted = H.readJson(body, "combinedDds");
  const combinedDds = wanted !== undefined
    ? (Array.isArray(wanted) ? wanted : []).map(String).filter((k) => ["licenseLwf", "gst"].includes(k))
    : current.combinedDds || [];
  const combinedDdPDF = combinedDds.length ? H.pdfFromReq(req, "combinedDdPDF") || current.combinedDdPDF || null : null;
  const inCombined = (k) => combinedDds.includes(k);
  if (inCombined("licenseLwf") && combinedDdPDF) lic.ddPDF = combinedDdPDF;
  const gstDdPDF = inCombined("gst") ? combinedDdPDF : H.pdfFromReq(req, "gstDdPDF") || current.gstDdPDF || null;
  const ddAcknowledgementPDF = H.pdfFromReq(req, "ddAcknowledgementPDF") || current.ddAcknowledgementPDF || null;
  return { urns, gstDdPDF, combinedDdPDF, combinedDds, ddAcknowledgementPDF };
};

const applicationSnapshot = (a) => ({
  applicationNumber: a.applicationNumber || "",
  propertyId: a.propertyId || "",
  lightingType: a.lightingType || "",
  length: a.length || 0,
  breadth: a.breadth || 0,
  width: a.width || 0,
  totalSqFt: a.totalSqFt || 0,
  hoardingBoundary: H.plainHoardingBoundary(a.hoardingBoundary), // ✅ NEW
});
const amountFieldsOf = (r) => ({
  financialYearAmounts: plain({ x: r.financialYearAmounts || [] }).x.map((y) => plain(y)),
  licenseAmount: r.licenseAmount,
  otherAmounts: plain({ x: r.otherAmounts || [] }).x.map((p) => plain(p)),
  otherAmount: r.otherAmount,
  flagAmountEnabled: r.flagAmountEnabled,
  flagAmount: r.flagAmount,
  gstEnabled: r.gstEnabled || 0, // ✅ NEW — other cities: GST 18% + LWF
  gstAmount: r.gstAmount || 0,
  lwfAmount: r.lwfAmount || 0,
  totalAmount: r.totalAmount,
});

/**
 * ✅ NEW — type 3 (existing license): other cities carry GST 18% (always on), LWF and the demand,
 * the same as their amount requests; Chennai has none. Not sent → [current] values.
 */
const readExistingExtras = (req, current, cityFlow) => {
  if (cityFlow !== "Other") return { extras: { gstEnabled: 0, lwfAmount: 0, gstManualAmount: 0 }, demandPDF: undefined };
  const body = req.body || {};
  const extras = { gstEnabled: 1 };
  ["lwfAmount", "gstManualAmount"].forEach((k) => {
    const v = H.readAmount(body, k);
    extras[k] = v !== undefined ? H.round2(v) : Number(current?.[k]) || 0;
  });
  return { extras, demandPDF: H.pdfFromReq(req, "demandPDF") };
};
const existingResponse = (app, request, license, extra = {}) => ({
  ...extra,
  application: toApplicationResponse(app),
  amountRequest: toAmountResponse(request),
  license: toLicenseResponse(license),
});

/** type 3 create: application (Existing) + amount request (Licensed) + License Master — no approval / mail */
const createExistingLicense = async (req, res, { base, fields, documentsFull, user, now }) => {
  const body = req.body || {};
  const fya = H.readFinancialYearAmounts(body);
  if (!fya) throw badRequest("financialYearAmounts is required (applicationType 3)");
  const otherAmounts = H.readOtherAmounts(body) || [];
  const flag = H.readFlag(body);
  const { license: licFields, receipt } = readExistingLicenseFields(req);
  // ✅ NEW — flag payment option: Chennai default Online, other cities default DD
  const flagOn = Number(flag.flagAmountEnabled) === 1;
  licFields.flagPaymentType = flagOn ? licFields.flagPaymentType || (base.cityFlow === "Other" ? "DD" : "Online") : "";
  if (!(flagOn && licFields.flagPaymentType === "DD")) licFields.flagDdPDF = null;
  // ✅ NEW — other cities, DD: separate / combined DDs + acknowledgement; names read from the DDs
  const ddDocs = readExistingDdDocs(req, licFields, base.cityFlow);
  const otherCityDd = base.cityFlow === "Other" && licFields.paymentType === "DD";
  const beneficiaries = readExistingBeneficiaries(body, {}, { flagIsDd: flagOn && licFields.flagPaymentType === "DD", otherCityDd });
  checkExistingLicense(licFields, flag.flagAmountEnabled, base.cityFlow);
  // ✅ NEW — other cities: GST / LWF + demand (optional for an existing license, like all its PDFs)
  const { extras: gstLwf, demandPDF } = readExistingExtras(req, {}, base.cityFlow);

  const hasReceipt = Object.keys(receipt).length > 0;
  const created = [];
  try {
    const app = await LicenseApplication.create({
      ...base,
      applicationType: 3,
      ...fields,
      totalSqFt: sqFt(fields.length, fields.breadth),
      documents: documentsFull,
      status: "Existing",
      approvalSteps: [],
      approvalHistory: [],
      receipt: hasReceipt
        ? { receiptNumber: "", receiptDate: null, receiptPDF: null, remark: "", ...receipt, uploadedBy: user?.userName || "", uploadedByUserId: userIdOf(user), uploadedAt: now }
        : null,
      // ✅ NEW — an existing license is already issued: Application Status "Licensed" (no Zone / Police steps)
      ...licensedStatusFields(null, user, now, "Existing license created"),
      createdBy: user?.userName || "",
      createdByUserId: userIdOf(user),
      createdAt: now,
      updatedBy: user?.userName || "",
      updatedAt: now,
    });
    created.push(app);
    const parts = { financialYearAmounts: fya, otherAmounts, ...flag, ...gstLwf };
    const request = await LicenseAmountRequest.create({
      requestType: "Existing",
      demandPDF: demandPDF || null, // ✅ NEW
      demandExtracted: H.readJson(body, "demandExtracted") ?? null,
      licenseApplicationId: app._id,
      licenseId: null,
      mediaId: base.mediaId,
      mediaDetailId: base.mediaDetailId,
      mediaCode: base.mediaCode,
      mediaName: base.mediaName,
      city: base.city,
      ...parts,
      ...H.amountTotals(parts),
      flagAmountPDF: flag.flagAmountEnabled ? licFields.flagAmountPDF || null : null,
      flagPaymentType: licFields.flagPaymentType, // ✅ NEW
      flagDdPDF: licFields.flagDdPDF || null, // ✅ NEW
      ddBeneficiaries: beneficiaries, // ✅ NEW
      // ✅ NEW — other cities, DD: the DDs as on a New License (issueDocs)
      issueDocs: otherCityDd
        ? {
            ddPDF: licFields.ddPDF || null,
            gstDdPDF: ddDocs.gstDdPDF,
            appFeeDdPDF: null,
            combinedDdPDF: ddDocs.combinedDdPDF,
            combinedDds: ddDocs.combinedDds,
            urns: { licenseLwf: ddDocs.urns.licenseLwf || licFields.urnNumber || "", gst: ddDocs.urns.gst || "", applicationFee: "" },
            ddSavedAt: now,
            ddAcknowledgementPDF: ddDocs.ddAcknowledgementPDF,
            ackSavedAt: ddDocs.ddAcknowledgementPDF ? now : null,
          }
        : null,
      status: "Licensed",
      approvalSteps: [],
      approvalHistory: [],
      remark: fields.remark || "",
      requestedBy: user?.userName || "",
      requestedByUserId: userIdOf(user),
      requestedAt: now,
      licensedAt: now,
      issuedLicenseNumber: licFields.licenseNumber,
      issuedBy: user?.userName || "",
      updatedBy: user?.userName || "",
      updatedAt: now,
    });
    created.push(request);
    const license = new LicenseMaster({
      mediaId: base.mediaId,
      mediaDetailId: base.mediaDetailId,
      mediaCode: base.mediaCode,
      mediaName: base.mediaName,
      city: base.city,
      licenseApplicationId: app._id,
      amountRequestId: request._id,
      requestType: "Existing",
      ...applicationSnapshot(app),
      licenseNumber: licFields.licenseNumber,
      paymentType: licFields.paymentType || "",
      ddPDF: licFields.paymentType === "DD" ? licFields.ddPDF : null,
      onlineReceiptPDF: licFields.paymentType === "Online" ? licFields.onlineReceiptPDF || null : null, // ✅ NEW
      validFrom: licFields.validFrom,
      licenseValidTill: licFields.licenseValidTill,
      licenseStatus: licenseStatusOf(licFields.licenseValidTill),
      licenseStatusUpdatedAt: now,
      ...amountFieldsOf(request),
      flagAmountPDF: flag.flagAmountEnabled ? licFields.flagAmountPDF || null : null,
      flagPaymentType: licFields.flagPaymentType, // ✅ NEW
      flagDdPDF: licFields.flagDdPDF || null, // ✅ NEW
      urnNumber: licFields.paymentType === "DD" ? licFields.urnNumber || ddDocs.urns.licenseLwf || "" : "", // ✅ NEW
      beneficiaryName: licFields.paymentType === "DD" ? licFields.beneficiaryName || beneficiaries.licenseLwf || "" : "", // ✅ NEW
      gstDdPDF: ddDocs.gstDdPDF, // ✅ NEW — other cities
      ddAcknowledgementPDF: ddDocs.ddAcknowledgementPDF, // ✅ NEW — other cities
      ddVerification: { urns: ddDocs.urns, beneficiaries, combinedDds: ddDocs.combinedDds }, // ✅ NEW
      licenseDate: licFields.licenseDate || null, // ✅ NEW
      licensePDF: licFields.licensePDF || null,
      remark: fields.remark || "",
      issuedBy: user?.userName || "",
      issuedByUserId: userIdOf(user),
      issuedAt: now,
      renewalCount: 0,
      licenseHistory: [],
      createdAt: now,
      updatedAt: now,
    });
    await license.save();
    request.issuedLicenseId = license._id;
    await request.save();
    notifyLicenseChat("existing", { application: app, license });
    return successResponse(res, "Existing license saved", existingResponse(app, request, license), 200);
  } catch (e) {
    // nothing half-saved: remove what this call created
    await Promise.all(created.map((d) => (typeof d.deleteOne === "function" ? d.deleteOne().catch(() => null) : null)));
    if (e?.code === 11000) throw badRequest("Application already exists for this face — use renewal");
    throw e;
  }
};

/** type 3 edit: application + amount request + License Master, no approval / mail; history "Edited" */
const editExistingLicense = async (req, res, { doc, fields, documents, user, now }) => {
  const body = req.body || {};
  const [request, license] = await Promise.all([
    LicenseAmountRequest.findOne({ licenseApplicationId: doc._id, requestType: "Existing" }),
    LicenseMaster.findOne({ mediaDetailId: doc.mediaDetailId }),
  ]);
  if (!request || !license) throw notFound("Existing license not found for this application");
  const renewed = (Number(license.renewalCount) || 0) > 0 ||
    (await LicenseAmountRequest.exists({ mediaDetailId: doc.mediaDetailId, requestType: { $ne: "Existing" } }));
  if (renewed) throw badRequest("Existing license already renewed — cannot edit");

  const changedFields = applyApplicationChanges(doc, fields, documents);

  // receipt
  const { license: licFields, receipt } = readExistingLicenseFields(req);
  if (Object.keys(receipt).length) {
    const cur = plain(doc.receipt) || { receiptNumber: "", receiptDate: null, receiptPDF: null, remark: "" };
    doc.receipt = { ...cur, ...receipt, uploadedBy: user?.userName || "", uploadedByUserId: userIdOf(user), uploadedAt: now };
    Object.keys(receipt).forEach((k) => changedFields.push(k));
  }

  // amounts
  const fya = H.readFinancialYearAmounts(body);
  if (fya && JSON.stringify(fya) !== JSON.stringify((request.financialYearAmounts || []).map((y) => ({ year: y.year, amount: y.amount })))) {
    request.financialYearAmounts = fya;
    changedFields.push("financialYearAmounts");
  }
  const otherAmounts = H.readOtherAmounts(body);
  if (otherAmounts) {
    request.otherAmounts = otherAmounts;
    changedFields.push("otherAmounts");
  }
  const flag = H.readFlag(body, request);
  if (flag.flagAmountEnabled !== request.flagAmountEnabled) changedFields.push("flagAmountEnabled");
  if (flag.flagAmount !== request.flagAmount) changedFields.push("flagAmount");
  // ✅ NEW — other cities: GST / LWF + a replaced demand
  const { extras: gstLwf, demandPDF } = readExistingExtras(req, plain(request), doc.cityFlow === "Other" ? "Other" : "Chennai");
  Object.entries(gstLwf).forEach(([k, v]) => {
    if ((Number(request[k]) || 0) !== v) {
      request[k] = v;
      changedFields.push(k);
    }
  });
  if (demandPDF) {
    request.demandPDF = demandPDF;
    changedFields.push("demandPDF");
  }
  Object.assign(request, flag, H.amountTotals({ ...plain(request), ...flag, financialYearAmounts: plain({ x: request.financialYearAmounts }).x, otherAmounts: plain({ x: request.otherAmounts }).x }));

  // license fields (merged with the current ones for the checks)
  const LIC_KEYS = {
    licenseNumber: "licenseNumber", paymentType: "paymentType", validFrom: "validFrom", licenseValidTill: "validTill",
    ddPDF: "ddPDF", onlineReceiptPDF: "onlineReceiptPDF", licensePDF: "licensePDF", flagAmountPDF: "flagAmountPDF",
    flagDdPDF: "flagDdPDF", flagPaymentType: "flagPaymentType", urnNumber: "urnNumber", beneficiaryName: "beneficiaryName", licenseDate: "licenseDate", // ✅ NEW
  };
  Object.entries(licFields).forEach(([k, v]) => {
    const isFile = ["ddPDF", "onlineReceiptPDF", "licensePDF", "flagAmountPDF", "flagDdPDF"].includes(k);
    const before = license[k] instanceof Date ? license[k].getTime() : String(license[k] ?? "");
    const after = v instanceof Date ? v.getTime() : String(v ?? "");
    if (isFile || before !== after) {
      license[k] = v;
      changedFields.push(LIC_KEYS[k]);
    }
  });
  if (Number(flag.flagAmountEnabled) !== 1) license.flagAmountPDF = null;
  if (license.paymentType !== "DD") license.ddPDF = null;
  if (license.paymentType !== "Online") license.onlineReceiptPDF = null; // ✅ NEW
  // ✅ NEW — flag payment option + its DD / beneficiary
  const existingCityFlow = doc.cityFlow === "Other" ? "Other" : "Chennai";
  const flagOn = Number(flag.flagAmountEnabled) === 1;
  if (!flagOn) license.flagPaymentType = "";
  else if (!license.flagPaymentType) license.flagPaymentType = existingCityFlow === "Other" ? "DD" : "Online";
  if (!(flagOn && license.flagPaymentType === "DD")) license.flagDdPDF = null;
  // ✅ NEW — other cities, DD: separate / combined DDs + acknowledgement; names read from the DDs
  const otherCityDd = existingCityFlow === "Other" && license.paymentType === "DD";
  const curDocs = plain(request.issueDocs) || {};
  const ddDocs = readExistingDdDocs(req, license, existingCityFlow, curDocs);
  const beneficiaries = readExistingBeneficiaries(body, plain(request.ddBeneficiaries) || {}, {
    flagIsDd: flagOn && license.flagPaymentType === "DD",
    otherCityDd,
  });
  if (JSON.stringify(beneficiaries) !== JSON.stringify({ applicationFee: "", licenseLwf: "", gst: "", flag: "", ...(plain(request.ddBeneficiaries) || {}) })) {
    changedFields.push("ddBeneficiaries");
  }
  const ddFilesSent = (req.files || []).some((f) => ["combinedDdPDF", "gstDdPDF", "ddAcknowledgementPDF"].includes(f.fieldname));
  if (ddFilesSent || body.combinedDds !== undefined || body.ddUrns !== undefined) changedFields.push("ddDocs");
  request.ddBeneficiaries = beneficiaries;
  request.flagPaymentType = license.flagPaymentType || "";
  request.flagDdPDF = license.flagDdPDF || null;
  license.gstDdPDF = ddDocs.gstDdPDF;
  license.ddAcknowledgementPDF = ddDocs.ddAcknowledgementPDF;
  license.ddVerification = { urns: ddDocs.urns, beneficiaries, combinedDds: ddDocs.combinedDds };
  request.issueDocs = otherCityDd
    ? {
        ...curDocs,
        ddPDF: license.ddPDF || null,
        gstDdPDF: ddDocs.gstDdPDF,
        appFeeDdPDF: null,
        combinedDdPDF: ddDocs.combinedDdPDF,
        combinedDds: ddDocs.combinedDds,
        urns: { licenseLwf: ddDocs.urns.licenseLwf || license.urnNumber || "", gst: ddDocs.urns.gst || "", applicationFee: "" },
        ddSavedAt: curDocs.ddSavedAt || now,
        ddAcknowledgementPDF: ddDocs.ddAcknowledgementPDF,
        ackSavedAt: ddDocs.ddAcknowledgementPDF ? curDocs.ackSavedAt || now : null,
      }
    : null;
  checkExistingLicense(plain(license), flag.flagAmountEnabled, existingCityFlow);

  const unique = [...new Set(changedFields)];
  if (!unique.length) {
    return successResponse(res, "No changes to update", existingResponse(doc, request, license, { changedFields: [] }), 200);
  }

  request.flagAmountPDF = license.flagAmountPDF || null;
  request.issuedLicenseNumber = license.licenseNumber;
  request.remark = doc.remark || "";
  request.updatedBy = user?.userName || "";
  request.updatedAt = now;
  Object.assign(license, applicationSnapshot(doc), amountFieldsOf(request), {
    licenseStatus: licenseStatusOf(license.licenseValidTill),
    licenseStatusUpdatedAt: now,
    remark: doc.remark || "",
    updatedAt: now,
  });
  doc.approvalHistory = [...(doc.approvalHistory || []), H.historyEntry(4, user, now, fields.remark ?? "", unique)];
  doc.updatedBy = user?.userName || "";
  doc.updatedAt = now;
  if (typeof doc.markModified === "function") doc.markModified("approvalHistory");
  await doc.save();
  await request.save();
  await license.save();
  return successResponse(res, "Existing license updated", existingResponse(doc, request, license, { changedFields: unique }), 200);
};

const saveLicenseApplication = async (req, res) => {
  try {
    requireRole(req, LICENSE_EB_ROLE, "Only Rental Executive can create an application");
    const body = req.body || {};
    const applicationType = readApplicationType(body);
    const { fields, documents } = readApplicationFields(req);
    const now = nowIST();
    const user = req.user;

    // ── edit ──
    if (isSent(body.licenseApplicationId)) {
      if (!isId(body.licenseApplicationId)) throw badRequest("licenseApplicationId is not valid");
      const doc = await LicenseApplication.findById(body.licenseApplicationId);
      if (!doc) throw notFound("License application not found");
      if ((isSent(body.mediaDetailId) && String(body.mediaDetailId) !== String(doc.mediaDetailId)) ||
          (isSent(body.mediaId) && String(body.mediaId) !== String(doc.mediaId))) {
        throw badRequest("mediaDetailId cannot be changed");
      }
      const type = Number(doc.applicationType) || 1;
      if (applicationType !== undefined && applicationType !== type) throw badRequest("applicationType cannot be changed");

      // type 3 — Existing
      if (type === 3) return await editExistingLicense(req, res, { doc, fields, documents, user, now });

      // type 2 — Renewal: editable until the amount request is sent (no approval)
      if (type === 2) {
        AS.assertNotCancelled(doc); // ✅ NEW
        if (doc.status !== "Saved" || (await LicenseAmountRequest.exists({ licenseApplicationId: doc._id }))) {
          throw badRequest("Renewal application cannot be edited after the amount request is sent");
        }
        const changedFields = applyApplicationChanges(doc, fields, documents);
        if (!changedFields.length) {
          return successResponse(res, "No changes to update", { ...toApplicationResponse(doc), changedFields: [] }, 200);
        }
        doc.approvalHistory = [...(doc.approvalHistory || []), H.historyEntry(4, user, now, fields.remark ?? "", changedFields)];
        doc.updatedBy = user?.userName || "";
        doc.updatedAt = now;
        if (typeof doc.markModified === "function") doc.markModified("approvalHistory");
        await doc.save();
        return successResponse(res, "Renewal application updated", { ...toApplicationResponse(doc), changedFields }, 200);
      }

      // ✅ NEW — other cities: no approval — editable (site locked) until the amount request is sent
      if (doc.cityFlow === "Other") {
        AS.assertNotCancelled(doc);
        if (await LicenseAmountRequest.exists({ licenseApplicationId: doc._id })) {
          throw badRequest("Application cannot be edited after the amount request is sent");
        }
        const changedFields = applyApplicationChanges(doc, fields, documents);
        if (!changedFields.length) {
          return successResponse(res, "No changes to update", { ...toApplicationResponse(doc), changedFields: [] }, 200);
        }
        doc.approvalHistory = [...(doc.approvalHistory || []), H.historyEntry(4, user, now, fields.remark ?? "", changedFields)];
        doc.updatedBy = user?.userName || "";
        doc.updatedAt = now;
        if (typeof doc.markModified === "function") doc.markModified("approvalHistory");
        await doc.save();
        return successResponse(res, "License application updated", { ...toApplicationResponse(doc), changedFields }, 200);
      }

      // type 1 — New: Pending / Rejected → (re)submit to CMD
      if (!["Pending", "Rejected"].includes(doc.status)) throw badRequest("Only Pending / Rejected application can be edited");
      const changedFields = applyApplicationChanges(doc, fields, documents);
      if (!changedFields.length && doc.status === "Pending") {
        return successResponse(res, "No changes to update", { ...toApplicationResponse(doc), changedFields: [] }, 200);
      }
      const resubmitted = H.applyResubmit(doc, user, now, fields.remark ?? "", changedFields, { managerStep: H.hasManagerApproval(doc) }); // ✅ CHANGED — + Rental Manager step
      await doc.save();
      if (resubmitted) notifyLicenseChat("application", { application: doc, resubmitted: true, changedFields });
      return successResponse(
        res,
        resubmitted ? "License application resubmitted for CMD approval" : "License application updated",
        { ...toApplicationResponse(doc), changedFields },
        200,
      );
    }

    // ── ✅ NEW — create a Renewal Application (type 4): licenseId sent ──
    if (isSent(body.licenseId) || applicationType === 4) {
      return await createRenewalApplication(req, res, { body, fields, documents, user, now });
    }

    // ── create ──
    const type = applicationType || 1;
    const { mediaId, mediaDetailId } = body;
    if (!isId(mediaId)) throw badRequest("mediaId is required");
    if (!isId(mediaDetailId)) throw badRequest("mediaDetailId is required");

    const media = await MediaOnboarding.findById(mediaId, "mediaDetails").lean();
    if (!media) throw notFound("Media not found");
    const face = (media.mediaDetails || []).find((d) => String(d._id) === String(mediaDetailId));
    if (!face) throw badRequest("mediaDetailId does not belong to this mediaId");
    // ✅ NEW — Chennai keeps the GCC flow; other cities: acknowledgement instead of application no. / property id
    const cityFlow = H.cityFlowOf(face.city);

    if (cityFlow === "Chennai" && !fields.applicationNumber) throw badRequest("applicationNumber is required");
    if (!isSent(body.applicationAmount)) throw badRequest("applicationAmount is required");
    if (!fields.propertyOwners) throw badRequest("propertyOwners: at least one name is required");
    if (!fields.noOfYears) throw badRequest("noOfYears must be 1, 2 or 3");
    if (cityFlow === "Chennai" && type === 1 && fields.applicationPaymentType === "DD" && !fields.applicationDdBeneficiaryName) {
      throw badRequest("applicationDdBeneficiaryName is required when the application fee is paid by DD");
    }
    // ✅ CHANGED — New (1) / Existing (3): dimensions mandatory; documents per city (Existing: all optional)
    if ([1, 3].includes(type)) {
      ["length", "breadth", "width"].forEach((k) => {
        if (!(Number(fields[k]) > 0)) throw badRequest(`${k} is required`);
      });
      H.requiredApplicationDocuments({ type, cityFlow, lightingType: fields.lightingType }).forEach((k) => {
        if (!documents[k]) throw badRequest(`${APPLICATION_DOCUMENTS[k]} (${k}) is required`);
      });
    }
    // ✅ CHANGED — a cancelled application does not count: the site can get a new application
    const [existingApp, existingLicense] = await Promise.all([
      LicenseApplication.findOne({ mediaDetailId, applicationStatus: { $ne: AS.CANCELLED_STATUS } }, "_id").lean(),
      LicenseMaster.findOne({ mediaDetailId }, "_id").lean(),
    ]);
    if (existingApp || existingLicense) throw badRequest("Application already exists for this face — use renewal");

    const documentsFull = {};
    Object.keys(APPLICATION_DOCUMENTS).forEach((k) => (documentsFull[k] = documents[k] || null));
    const base = { mediaId, mediaDetailId, mediaCode: face.mediaCode || "", mediaName: face.mediaName || "", city: face.city || "", cityFlow };
    const otherCityNew = cityFlow === "Other" && type === 1; // ✅ NEW — saved without RM / CMD approval

    if (type === 3) return await createExistingLicense(req, res, { base, fields, documentsFull, user, now });

    // ✅ NEW — type 2 (Renewal) has no receipt step: its Application Status starts at "Not Uploaded" now
    // ✅ CHANGED — other cities (no approval / receipt) also start their Application Status at once
    const statusStart = type === 2 || otherCityNew
      ? {
          applicationStatus: AS.DEFAULT_APPLICATION_STATUS,
          applicationStatusAt: now,
          applicationStatusBy: user?.userName || "",
          applicationStatusHistory: [AS.statusHistoryEntry({ status: AS.DEFAULT_APPLICATION_STATUS, statusAt: now, remark: "Set automatically when the renewal was saved", user, at: now })],
        }
      : {};
    let doc;
    try {
      doc = await LicenseApplication.create({
        ...base,
        ...statusStart,
        applicationType: type,
        ...fields,
        totalSqFt: sqFt(fields.length, fields.breadth),
        documents: documentsFull,
        // type 2 (Renewal): no application approval / receipt → straight to the amount request
        // ✅ CHANGED — other cities: no application approval → Approved at once (receipt step next)
        // ✅ CHANGED — other cities: "Saved" (no RM / CMD approval, no payment receipt) → Other Amounts
        status: type === 2 || otherCityNew ? "Saved" : "Pending",
        approvalSteps: type === 2 || otherCityNew ? [] : H.submittedApplicationSteps(user, now), // ✅ CHANGED — + Rental Manager step
        approvalHistory: [],
        createdBy: user?.userName || "",
        createdByUserId: userIdOf(user),
        createdAt: now,
        updatedBy: user?.userName || "",
        updatedAt: now,
      });
    } catch (e) {
      if (e?.code === 11000) {
        // the old unique index on mediaDetailId is still in the database and the face has a cancelled application
        const cancelledApp = await LicenseApplication.exists({ mediaDetailId, applicationStatus: AS.CANCELLED_STATUS });
        throw badRequest(cancelledApp
          ? "New application cannot be saved yet — the database index on mediaDetailId must be updated (run the license renewal index migration)"
          : "Application already exists for this face — use renewal");
      }
      throw e;
    }
    if (!otherCityNew) notifyLicenseChat(type === 2 ? "renewalSaved" : "application", { application: doc });
    return successResponse(
      res,
      type === 2 ? "Renewal application saved" : otherCityNew ? "License application saved" : "License application sent for CMD approval",
      toApplicationResponse(doc),
      200,
    );
  } catch (error) {
    return fail(res, error);
  }
};

// ─────────────────────────────────────────────────────────────
// ✅ NEW — Step 1, type 4 Renewal Application: POST /admin/license-application with licenseId.
// Allowed any time (no expiry window). Documents are optional and only new uploads are kept (nothing is copied);
// propertyId / lightingType / length / breadth / width default to the current license.
// ─────────────────────────────────────────────────────────────
const RENEWAL_LICENSE_DEFAULTS = ["propertyId", "lightingType", "length", "breadth", "width", "hoardingBoundary"]; // ✅ CHANGED — + hoardingBoundary

/** a type 4 application of this face that has not been licensed yet (one open renewal per face) */
const openRenewalApplication = async (mediaDetailId) => {
  // ✅ CHANGED — a cancelled renewal application is closed (a new one can be created)
  const apps = await LicenseApplication.find({ mediaDetailId, applicationType: 4, applicationStatus: { $ne: AS.CANCELLED_STATUS } }, "_id status").lean();
  for (const a of apps) {
    const licensed = await LicenseAmountRequest.exists({ licenseApplicationId: a._id, status: "Licensed" });
    if (!licensed) return a;
  }
  return null;
};

const createRenewalApplication = async (req, res, { body, fields, documents, user, now }) => {
  if (!isSent(body.licenseId)) throw badRequest("licenseId is required for a renewal application");
  if (!isId(body.licenseId)) throw badRequest("licenseId is not valid");
  const license = await LicenseMaster.findById(body.licenseId).lean();
  if (!license) throw notFound("License not found");
  if ((isSent(body.mediaDetailId) && String(body.mediaDetailId) !== String(license.mediaDetailId)) ||
      (isSent(body.mediaId) && String(body.mediaId) !== String(license.mediaId))) {
    throw badRequest("mediaId / mediaDetailId do not match this license");
  }
  if (!fields.applicationNumber) throw badRequest("applicationNumber is required");
  if (!isSent(body.applicationAmount)) throw badRequest("applicationAmount is required");
  if (!fields.propertyOwners) throw badRequest("propertyOwners: at least one name is required");
  if (!fields.noOfYears) throw badRequest("noOfYears must be 1, 2 or 3");
  // ✅ CHANGED — documents are optional (same as a New application); not uploaded → null

  const open = await openRenewalApplication(license.mediaDetailId);
  if (open) throw badRequest(`A renewal application is already open for this face (${open.status}) — edit it with licenseApplicationId`);
  const openRequest = await LicenseAmountRequest.findOne({ mediaDetailId: license.mediaDetailId, status: { $in: OPEN_REQUEST_STATUSES } }, "status").lean();
  if (openRequest) throw badRequest(`An amount request is already open for this face (${openRequest.status})`);

  const defaults = {};
  RENEWAL_LICENSE_DEFAULTS.forEach((k) => {
    if (fields[k] === undefined && license[k] !== undefined && license[k] !== null) defaults[k] = license[k];
  });
  const all = { ...defaults, ...fields };
  const documentsFull = {};
  Object.keys(APPLICATION_DOCUMENTS).forEach((k) => (documentsFull[k] = documents[k] || null));

  let doc;
  try {
    doc = await LicenseApplication.create({
      mediaId: license.mediaId,
      mediaDetailId: license.mediaDetailId,
      mediaCode: license.mediaCode || "",
      mediaName: license.mediaName || "",
      city: license.city || "",
      applicationType: 4,
      licenseId: license._id,
      cycle: (Number(license.renewalCount) || 0) + 2,
      ...all,
      totalSqFt: sqFt(all.length, all.breadth),
      documents: documentsFull,
      status: "Pending",
      approvalSteps: H.submittedApplicationSteps(user, now), // ✅ CHANGED — + Rental Manager step
      approvalHistory: [],
      createdBy: user?.userName || "",
      createdByUserId: userIdOf(user),
      createdAt: now,
      updatedBy: user?.userName || "",
      updatedAt: now,
    });
  } catch (e) {
    // the old unique index on mediaDetailId is still in the database
    if (e?.code === 11000) throw badRequest("Renewal application cannot be saved yet — the database index on mediaDetailId must be updated (run the license renewal index migration)");
    throw e;
  }
  notifyLicenseChat("application", { application: doc });
  return successResponse(res, "Renewal application sent for CMD approval", {
    ...toApplicationResponse(doc),
    renewalOf: {
      licenseNumber: license.licenseNumber || "",
      validFrom: license.validFrom || null,
      licenseValidTill: license.licenseValidTill || null,
      renewalCount: license.renewalCount || 0,
    },
  }, 200);
};

// ─────────────────────────────────────────────────────────────
// Step 2 — POST /admin/license-application-approval { licenseApplicationId, action, remark }
// ─────────────────────────────────────────────────────────────
// ✅ CHANGED — Rental Manager (2) or CMD (3). The Manager acts only while the application is
// Pending and the Manager step is Pending (approve → stays Pending for the CMD). The CMD does
// not wait for the Manager: a Manager step still Pending becomes Skipped.
const approveLicenseApplication = async (req, res) => {
  try {
    const role = Number(req.user?.userType);
    if (![CMD_ROLE, H.RENTAL_MANAGER_ROLE].includes(role)) throw forbidden("Only Rental Manager or CMD can approve");
    if (role === H.RENTAL_MANAGER_ROLE) return await approveLicenseApplicationByManager(req, res);
    const body = req.body || {};
    if (!isSent(body.licenseApplicationId)) throw badRequest("licenseApplicationId is required");
    if (!isId(body.licenseApplicationId)) throw badRequest("licenseApplicationId is not valid");
    const action = H.readAction(body);
    const remark = H.readText(body, "remark") || "";
    const doc = await LicenseApplication.findById(body.licenseApplicationId);
    if (!doc) throw notFound("License application not found");
    if (doc.status !== "Pending") throw badRequest("Application is not pending CMD approval");
    AS.assertNotCancelled(doc); // ✅ NEW
    H.applyCmdDecision(doc, action, remark, req.user, nowIST(), { managerStep: H.hasManagerApproval(doc) }); // ✅ CHANGED — Manager step Skipped
    await doc.save();
    notifyLicenseChat("applicationDecision", { application: doc, action });
    const mail = action === 1 ? await sendLicenseCmdMail({ stage: "application", application: doc }) : null;
    return successResponse(
      res,
      action === 1 ? "License application approved" : "License application rejected",
      { ...toApplicationResponse(doc), ...(mail ? { mail } : {}) },
      200,
    );
  } catch (error) {
    return fail(res, error);
  }
};

// ✅ NEW — Rental Manager decision (POST /admin/license-application-approval with userType 2)
const approveLicenseApplicationByManager = async (req, res) => {
  const body = req.body || {};
  if (!isSent(body.licenseApplicationId)) throw badRequest("licenseApplicationId is required");
  if (!isId(body.licenseApplicationId)) throw badRequest("licenseApplicationId is not valid");
  const action = H.readAction(body);
  const remark = H.readText(body, "remark") || "";
  const doc = await LicenseApplication.findById(body.licenseApplicationId);
  if (!doc) throw notFound("License application not found");
  if (!H.hasManagerApproval(doc)) throw badRequest("This application has no Rental Manager approval");
  if (doc.status !== "Pending") throw badRequest("Application is no longer pending — CMD has already decided");
  const mgrStatus = H.managerApprovalStatusOf(doc);
  if (mgrStatus !== "Pending") throw badRequest(`Rental Manager approval is already ${mgrStatus || "closed"}`);
  AS.assertNotCancelled(doc);
  H.applyManagerDecision(doc, action, remark, req.user, nowIST());
  await doc.save();
  notifyLicenseChat("applicationManagerDecision", { application: doc, action }); // ✅ NEW — webhook only
  return successResponse(
    res,
    action === 1 ? "License application approved by Rental Manager — sent to CMD" : "License application rejected by Rental Manager",
    toApplicationResponse(doc),
    200,
  );
};

// ─────────────────────────────────────────────────────────────
// Step 3 — POST /admin/license-application-receipt (form-data)
// ─────────────────────────────────────────────────────────────
const saveLicenseApplicationReceipt = async (req, res) => {
  try {
    requireRole(req, LICENSE_EB_ROLE, "Only Rental Executive can upload the receipt");
    const body = req.body || {};
    if (!isId(body.licenseApplicationId)) throw badRequest("licenseApplicationId is required");
    const doc = await LicenseApplication.findById(body.licenseApplicationId);
    if (!doc) throw notFound("License application not found");
    if ([2, 3].includes(Number(doc.applicationType))) throw badRequest("Receipt is not needed for applicationType 2 / 3");
    AS.assertNotCancelled(doc); // ✅ NEW
    if (!["Approved", "Receipt Uploaded"].includes(doc.status)) throw badRequest("Application not approved by CMD yet");
    if (doc.status === "Receipt Uploaded") {
      const sent = await LicenseAmountRequest.exists({ licenseApplicationId: doc._id });
      if (sent) throw badRequest("Receipt cannot be changed after the amount request is sent");
    }
    // ✅ CHANGED — an update keeps the saved PDFs that are not uploaded again
    const prev = plain(doc.receipt) || {};
    const receiptPDF = H.pdfFromReq(req, "receiptPDF") || H.plainFile(prev.receiptPDF);
    if (!receiptPDF) throw badRequest("receiptPDF is required");
    // ✅ NEW — paymentType Online → onlineReceiptPDF / DD → ddPDF (both required by type)
    const paymentType = String(body.paymentType ?? "").trim();
    if (!["Online", "DD"].includes(paymentType)) throw badRequest("paymentType must be Online or DD");
    const onlineReceiptPDF = paymentType === "Online" ? H.pdfFromReq(req, "onlineReceiptPDF") || H.plainFile(prev.onlineReceiptPDF) : null;
    const ddPDF = paymentType === "DD" ? H.pdfFromReq(req, "ddPDF") || H.plainFile(prev.ddPDF) : null;
    if (paymentType === "DD" && !ddPDF) throw badRequest("ddPDF is required for DD");
    const receiptDate = H.readDate(body, "receiptDate");
    if (!receiptDate) throw badRequest("receiptDate is required");
    const urnNumber = H.readText(body, "urnNumber") || ""; // ✅ NEW
    H.assertNotFutureDate(receiptDate, "receiptDate"); // ✅ NEW — up to today only
    const now = nowIST();
    doc.receipt = {
      paymentType,
      onlineReceiptPDF,
      ddPDF,
      urnNumber, // ✅ NEW
      receiptNumber: H.readText(body, "receiptNumber") || "",
      receiptDate,
      receiptPDF,
      remark: H.readText(body, "remark") || "",
      uploadedBy: req.user?.userName || "",
      uploadedByUserId: userIdOf(req.user),
      uploadedAt: now,
    };
    doc.status = "Receipt Uploaded";
    // ✅ NEW — Application Status starts at "Not Uploaded" (whether Other Amounts are used or not)
    setDefaultApplicationStatus(doc, req.user, now, "Set automatically when the payment receipt was saved");
    doc.updatedBy = req.user?.userName || "";
    doc.updatedAt = now;
    await doc.save();
    return successResponse(res, "Application receipt saved", toApplicationResponse(doc), 200);
  } catch (error) {
    return fail(res, error);
  }
};

// ─────────────────────────────────────────────────────────────
// Step 4 — POST /admin/license-amount-request (form-data)
// ─────────────────────────────────────────────────────────────
const OPEN_REQUEST_STATUSES = ["Pending", "Approved", "Rejected"];

/** ✅ NEW — "Chennai" / "Other" of an amount request (its application's flow, else by city) */
const requestCityFlow = async (r) => {
  if (r?.licenseApplicationId) {
    const app = await LicenseApplication.findById(r.licenseApplicationId, "cityFlow city").lean();
    // applications saved before the city flows stay on the Chennai flow
    if (app) return app.cityFlow === "Other" ? "Other" : "Chennai";
  }
  return H.cityFlowOf(r?.city);
};

const saveLicenseAmountRequest = async (req, res) => {
  try {
    requireRole(req, LICENSE_EB_ROLE, "Only Rental Executive can send an amount request");
    const body = req.body || {};
    const now = nowIST();
    const user = req.user;
    const fya = H.readFinancialYearAmounts(body);
    const otherAmounts = H.readOtherAmounts(body);
    const remark = H.readText(body, "remark");

    // ── edit / resubmit ──
    if (isSent(body.amountRequestId)) {
      if (!isId(body.amountRequestId)) throw badRequest("amountRequestId is not valid");
      const doc = await LicenseAmountRequest.findById(body.amountRequestId);
      if (!doc) throw notFound("Amount request not found");
      if (!["Pending", "Rejected"].includes(doc.status)) throw badRequest("Only Pending / Rejected amount request can be edited");
      const flag = H.readFlag(body, doc);
      const changedFields = [];
      // ✅ NEW — GST / LWF / application fee / payment option / DD beneficiaries / demand
      const cityFlow = await requestCityFlow(doc);
      const extras = H.readAmountExtras(body, plain(doc), { cityFlow, isNew: doc.requestType === "First" });
      Object.entries(extras).forEach(([k, v]) => {
        if (JSON.stringify(plain({ v: doc[k] }).v ?? null) !== JSON.stringify(v)) changedFields.push(k);
      });
      Object.assign(doc, extras);
      const demand = H.pdfFromReq(req, "demandPDF");
      if (demand) {
        doc.demandPDF = demand;
        changedFields.push("demandPDF");
      }
      const demandExtracted = H.readJson(body, "demandExtracted");
      if (demandExtracted !== undefined) doc.demandExtracted = demandExtracted;
      if (fya && JSON.stringify(fya) !== JSON.stringify((doc.financialYearAmounts || []).map((y) => ({ year: y.year, amount: y.amount })))) {
        doc.financialYearAmounts = fya;
        changedFields.push("financialYearAmounts");
      }
      if (otherAmounts && JSON.stringify(otherAmounts) !== JSON.stringify(plain({ o: doc.otherAmounts }).o.map((p) => plain(p)))) {
        doc.otherAmounts = otherAmounts;
        changedFields.push("otherAmounts");
      }
      if (flag.flagAmountEnabled !== doc.flagAmountEnabled) changedFields.push("flagAmountEnabled");
      if (flag.flagAmount !== doc.flagAmount) changedFields.push("flagAmount");
      Object.assign(doc, flag);
      if (remark !== undefined && remark !== doc.remark) {
        doc.remark = remark;
        changedFields.push("remark");
      }
      Object.assign(doc, H.amountTotals(plain(doc)));
      if (!changedFields.length && doc.status === "Pending") {
        return successResponse(res, "No changes to update", { ...toAmountResponse(doc), changedFields: [] }, 200);
      }
      const resubmitted = H.applyResubmit(doc, user, now, remark ?? "", changedFields);
      await doc.save();
      if (changedFields.includes("otherAmounts")) rememberDistributionNames(doc.otherAmounts, user); // ✅ NEW
      if (resubmitted) notifyLicenseChat("amount", { request: doc, resubmitted: true, changedFields });
      return successResponse(
        res,
        resubmitted ? "License amount request resubmitted for CMD approval" : "License amount request updated",
        { ...toAmountResponse(doc), changedFields },
        200,
      );
    }

    // ── create (first / renewal) ──
    let requestType;
    let base;
    if (isSent(body.licenseId)) {
      if (!isId(body.licenseId)) throw badRequest("licenseId is not valid");
      const license = await LicenseMaster.findById(body.licenseId).lean();
      if (!license) throw badRequest("No license found for renewal");
      requestType = "Renewal";
      base = {
        licenseApplicationId: license.licenseApplicationId || null,
        licenseId: license._id,
        mediaId: license.mediaId,
        mediaDetailId: license.mediaDetailId,
        mediaCode: license.mediaCode,
        mediaName: license.mediaName,
        city: license.city,
      };
    } else if (isSent(body.licenseApplicationId)) {
      if (!isId(body.licenseApplicationId)) throw badRequest("licenseApplicationId is not valid");
      const app = await LicenseApplication.findById(body.licenseApplicationId).lean();
      if (!app) throw notFound("License application not found");
      const appType = Number(app.applicationType) || 1;
      if (appType === 3) throw badRequest("Existing license — use renewal (licenseId)");
      // ✅ CHANGED — + type 4; other cities have no receipt step
      if ([1, 4].includes(appType) && app.cityFlow !== "Other" && app.status !== "Receipt Uploaded") throw badRequest("Application receipt not uploaded yet");
      AS.assertApplicationStatusReady(app); // ✅ NEW — Application Status must be Committee (never Cancelled)
      const license = await LicenseMaster.findOne({ mediaDetailId: app.mediaDetailId }, "_id").lean();
      if (appType === 4) {
        // ✅ NEW — Renewal Application: renews the license it was raised for
        if (!license || String(license._id) !== String(app.licenseId)) throw badRequest("No license found for renewal");
        if (await LicenseAmountRequest.exists({ licenseApplicationId: app._id, status: "Licensed" })) {
          throw badRequest("This renewal application is already licensed");
        }
      } else if (license) throw badRequest("License already issued for this face — use renewal (licenseId)");
      requestType = appType === 1 ? "First" : "Renewal"; // type 2: renewal without a license in the system; ✅ type 4: renewal application
      base = {
        licenseApplicationId: app._id,
        licenseId: appType === 4 ? license._id : null,
        mediaId: app.mediaId,
        mediaDetailId: app.mediaDetailId,
        mediaCode: app.mediaCode,
        mediaName: app.mediaName,
        city: app.city,
      };
    } else {
      throw badRequest("licenseApplicationId or licenseId is required");
    }
    const open = await LicenseAmountRequest.findOne({ mediaDetailId: base.mediaDetailId, status: { $in: OPEN_REQUEST_STATUSES } }, "status").lean();
    if (open) throw badRequest(`An amount request is already open for this face (${open.status}) — edit it with amountRequestId`);
    if (!fya) throw badRequest("financialYearAmounts is required");
    // ✅ NEW — Other Amounts of this cycle must be CMD approved first (none sent = switched off)
    const openOtherAmount = await assertOtherAmountsReady(base.mediaDetailId);
    const flag = H.readFlag(body);
    // ✅ NEW — GST / LWF / application fee / payment option; other cities' new license needs the demand
    const cityFlow = await requestCityFlow(base);
    const extras = H.readAmountExtras(body, {}, { cityFlow, isNew: requestType === "First" });
    const demandPDF = H.pdfFromReq(req, "demandPDF") || null;
    // ✅ CHANGED — other cities: the demand comes with every amount request (renewal too; its amounts are typed)
    if (cityFlow === "Other" && !demandPDF) throw badRequest("Demand (demandPDF) is required");
    const parts = { financialYearAmounts: fya, otherAmounts: otherAmounts || [], ...flag, ...extras };
    const doc = await LicenseAmountRequest.create({
      requestType,
      ...base,
      ...parts,
      ...H.amountTotals(parts),
      demandPDF,
      demandExtracted: H.readJson(body, "demandExtracted") ?? null,
      flagAmountPDF: null,
      status: "Pending",
      approvalSteps: H.submittedSteps(user, now),
      approvalHistory: [],
      remark: remark || "",
      requestedBy: user?.userName || "",
      requestedByUserId: userIdOf(user),
      requestedAt: now,
      updatedBy: user?.userName || "",
      updatedAt: now,
    });
    rememberDistributionNames(doc.otherAmounts, user); // ✅ NEW
    await linkOtherAmountToAmountRequest(openOtherAmount, doc, user); // ✅ NEW — other amount status locked from now
    notifyLicenseChat("amount", { request: doc });
    return successResponse(res, "License amount request sent for CMD approval", toAmountResponse(doc), 200);
  } catch (error) {
    return fail(res, error);
  }
};

// ─────────────────────────────────────────────────────────────
// Step 5 — POST /admin/license-amount-approval { amountRequestId, action, remark }
// ─────────────────────────────────────────────────────────────
// ✅ CHANGED — Rental Manager (2) approves first (until the CMD decides); CMD (3) as before
const approveLicenseAmountRequest = async (req, res) => {
  try {
    const role = Number(req.user?.userType);
    if (![CMD_ROLE, H.RENTAL_MANAGER_ROLE].includes(role)) throw forbidden("Only Rental Manager or CMD can approve");
    const body = req.body || {};
    if (!isSent(body.amountRequestId)) throw badRequest("amountRequestId is required");
    if (!isId(body.amountRequestId)) throw badRequest("amountRequestId is not valid");
    const action = H.readAction(body);
    const remark = H.readText(body, "remark") || "";
    const doc = await LicenseAmountRequest.findById(body.amountRequestId);
    if (!doc) throw notFound("Amount request not found");
    if (role === H.RENTAL_MANAGER_ROLE) {
      H.assertManagerPending(doc, "Amount request");
      H.applyManagerDecision(doc, action, remark, req.user, nowIST());
      await doc.save();
      notifyLicenseChat("amountManagerDecision", { request: doc, action }); // ✅ NEW — webhook only
      return successResponse(
        res,
        action === 1 ? "License amount request approved by Rental Manager — sent to CMD" : "License amount request rejected by Rental Manager",
        toAmountResponse(doc),
        200,
      );
    }
    if (doc.status !== "Pending") throw badRequest("Amount request is not pending CMD approval");
    H.applyCmdDecision(doc, action, remark, req.user, nowIST());
    await doc.save();
    notifyLicenseChat("amountDecision", { request: doc, action });
    let mail = null;
    if (action === 1) {
      const [application, license] = await Promise.all([
        doc.licenseApplicationId ? LicenseApplication.findById(doc.licenseApplicationId).lean() : null,
        doc.licenseId ? LicenseMaster.findById(doc.licenseId).lean() : null,
      ]);
      mail = await sendLicenseCmdMail({ stage: "amount", request: doc, application, license });
    }
    return successResponse(
      res,
      action === 1 ? "License amount request approved" : "License amount request rejected",
      { ...toAmountResponse(doc), ...(mail ? { mail } : {}) },
      200,
    );
  } catch (error) {
    return fail(res, error);
  }
};

// ─────────────────────────────────────────────────────────────
// Step 6a — POST /admin/license-issue-docs (form-data), before the license PDF
//   stage "dd":  ddPDF (financial year + LWF), gstDdPDF, appFeeDdPDF + urns JSON {licenseLwf, gst, applicationFee}
//                or combinedDdPDF + combinedDds JSON ["licenseLwf","gst",…]: one PDF for those DDs
//                (the others still come as their own PDFs)
//   stage "ack": ddAcknowledgementPDF (after the DDs are saved)
// ─────────────────────────────────────────────────────────────
const saveLicenseIssueDocs = async (req, res) => {
  try {
    requireRole(req, LICENSE_EB_ROLE, "Only Rental Executive can save the license documents");
    const body = req.body || {};
    if (!isId(body.amountRequestId)) throw badRequest("amountRequestId is required");
    const request = await LicenseAmountRequest.findById(body.amountRequestId);
    if (!request) throw notFound("Amount request not found");
    if (request.status === "Licensed") throw badRequest("License already issued for this request");
    if (request.status !== "Approved") throw badRequest("Amount request not approved by CMD yet");
    if (request.paymentType !== "DD") throw badRequest("DD documents are only for payment option DD");
    const docs = plain(request.issueDocs) || {};
    const stage = String(body.stage || "").trim();
    const now = nowIST();
    if (stage === "dd") {
      const cityFlow = await requestCityFlow(request);
      const needFee = cityFlow === "Other" && request.requestType === "First";
      const needGst = Number(request.gstEnabled) === 1;
      // DDs in one combined PDF: stored once, and each DD in it points to that file
      const wanted = H.readJson(body, "combinedDds");
      const combinedDds = (Array.isArray(wanted) ? wanted : [])
        .map((k) => String(k).trim())
        .filter((k) => k === "licenseLwf" || (k === "gst" && needGst) || (k === "applicationFee" && needFee));
      const combinedDdPDF = combinedDds.length ? H.pdfFromReq(req, "combinedDdPDF") || docs.combinedDdPDF || null : null;
      if (combinedDds.length && !combinedDdPDF) throw badRequest("combinedDdPDF (combined DD PDF) is required");
      const inCombined = (k) => combinedDds.includes(k);
      const ddPDF = inCombined("licenseLwf") ? combinedDdPDF : H.pdfFromReq(req, "ddPDF") || docs.ddPDF || null;
      const gstDdPDF = !needGst ? null : inCombined("gst") ? combinedDdPDF : H.pdfFromReq(req, "gstDdPDF") || docs.gstDdPDF || null;
      const appFeeDdPDF = !needFee ? null : inCombined("applicationFee") ? combinedDdPDF : H.pdfFromReq(req, "appFeeDdPDF") || docs.appFeeDdPDF || null;
      if (!ddPDF) throw badRequest("ddPDF (Financial Year + LWF DD) is required");
      if (needGst && !gstDdPDF) throw badRequest("gstDdPDF (GST DD) is required");
      if (needFee && !appFeeDdPDF) throw badRequest("appFeeDdPDF (Application fee DD) is required");
      const u = H.readJson(body, "urns") || {};
      const urns = {
        licenseLwf: String(u.licenseLwf || "").trim(),
        gst: needGst ? String(u.gst || "").trim() : "",
        applicationFee: needFee ? String(u.applicationFee || "").trim() : "",
      };
      if (!urns.licenseLwf) throw badRequest("URN of the Financial Year + LWF DD is required");
      if (needGst && !urns.gst) throw badRequest("URN of the GST DD is required");
      if (needFee && !urns.applicationFee) throw badRequest("URN of the Application fee DD is required");
      request.issueDocs = { ...docs, ddPDF, gstDdPDF, appFeeDdPDF, combinedDdPDF, combinedDds, urns, ddSavedAt: now };
    } else if (stage === "ack") {
      if (!docs.ddSavedAt) throw badRequest("Save the DD PDFs first");
      const ack = H.pdfFromReq(req, "ddAcknowledgementPDF");
      if (!ack) throw badRequest("ddAcknowledgementPDF is required");
      request.issueDocs = { ...docs, ddAcknowledgementPDF: ack, ackSavedAt: now };
    } else {
      throw badRequest("stage must be dd or ack");
    }
    request.markModified("issueDocs");
    request.updatedBy = req.user?.userName || "";
    request.updatedAt = now;
    await request.save();
    return successResponse(res, stage === "dd" ? "DD details saved" : "DD acknowledgement saved", toAmountResponse(request), 200);
  } catch (error) {
    return fail(res, error);
  }
};

// ─────────────────────────────────────────────────────────────
// Step 6 — POST /admin/license-issue (form-data)
// ─────────────────────────────────────────────────────────────
const issueLicense = async (req, res) => {
  try {
    requireRole(req, LICENSE_EB_ROLE, "Only Rental Executive can issue a license");
    const body = req.body || {};
    if (!isId(body.amountRequestId)) throw badRequest("amountRequestId is required");
    const request = await LicenseAmountRequest.findById(body.amountRequestId);
    if (!request) throw notFound("Amount request not found");
    if (request.status === "Licensed") throw badRequest("License already issued for this request");
    if (request.status !== "Approved") throw badRequest("Amount request not approved by CMD yet");

    // ✅ CHANGED — payment option comes from the amount request; DD files / URNs from the saved issue docs
    const paymentType = String(request.paymentType || body.paymentType || "").trim();
    if (!["Online", "DD"].includes(paymentType)) throw badRequest("paymentType must be Online or DD");
    const issueDocs = plain(request.issueDocs) || {};
    const ddPDF = H.pdfFromReq(req, "ddPDF") || issueDocs.ddPDF || null;
    if (paymentType === "DD" && !ddPDF) throw badRequest("ddPDF is required for DD");
    const onlineReceiptPDF = H.pdfFromReq(req, "onlineReceiptPDF"); // ✅ NEW
    const licenseNumber = H.readText(body, "licenseNumber");
    if (!licenseNumber) throw badRequest("licenseNumber is required");
    const licenseDate = H.readDate(body, "licenseDate"); // ✅ NEW
    const urnNumber = H.readText(body, "urnNumber") || issueDocs.urns?.licenseLwf || ""; // ✅ NEW
    const beneficiaryName = H.readText(body, "beneficiaryName") || request.ddBeneficiaries?.licenseLwf || ""; // ✅ NEW
    // ✅ CHANGED — validFrom removed from license-issue (validTill only)
    const validTill = H.readDate(body, "validTill");
    if (!validTill) throw badRequest("validTill is required");
    const licensePDF = H.pdfFromReq(req, "licensePDF");
    if (!licensePDF) throw badRequest("licensePDF is required");
    const flagAmountPDF = H.pdfFromReq(req, "flagAmountPDF");
    if (Number(request.flagAmountEnabled) === 1 && !flagAmountPDF) throw badRequest("flagAmountPDF is required (flag amount approved)");
    // ✅ NEW — flag paid by DD → flag DD PDF too
    const flagIsDd = Number(request.flagAmountEnabled) === 1 && request.flagPaymentType === "DD";
    const flagDdPDF = flagIsDd ? H.pdfFromReq(req, "flagDdPDF") : null;
    if (flagIsDd && !flagDdPDF) throw badRequest("flagDdPDF (Flag amount DD) is required");
    // ✅ NEW — other cities, DD: separate DDs (application fee for a new license, financial year + LWF = ddPDF,
    // GST) + the DD acknowledgement. Amount checks are done on the app and stored as warnings only.
    const cityFlow = await requestCityFlow(request);
    const otherCityDd = cityFlow === "Other" && paymentType === "DD";
    const isDd = paymentType === "DD";
    const appFeeDdPDF = otherCityDd ? H.pdfFromReq(req, "appFeeDdPDF") || issueDocs.appFeeDdPDF || null : null;
    const gstDdPDF = isDd ? H.pdfFromReq(req, "gstDdPDF") || issueDocs.gstDdPDF || null : null;
    // ✅ CHANGED — DD acknowledgement for other cities only (Chennai has none)
    const ddAcknowledgementPDF = otherCityDd ? H.pdfFromReq(req, "ddAcknowledgementPDF") || issueDocs.ddAcknowledgementPDF || null : null;
    if (isDd) {
      if (otherCityDd && request.requestType === "First" && !appFeeDdPDF) throw badRequest("appFeeDdPDF (Application fee DD) is required");
      if (Number(request.gstEnabled) === 1 && !gstDdPDF) throw badRequest("gstDdPDF (GST DD) is required");
      if (otherCityDd && !ddAcknowledgementPDF) throw badRequest("ddAcknowledgementPDF (DD acknowledgement) is required");
    }
    const verification = H.readJson(body, "ddVerification");
    const ddVerification = isDd
      ? { ...(verification && typeof verification === "object" ? verification : {}), urns: issueDocs.urns || {}, beneficiaries: plain(request.ddBeneficiaries) || {} }
      : verification ?? null;

    let license = await LicenseMaster.findOne({ mediaDetailId: request.mediaDetailId });
    // renewal of a license in the system (licenseId) needs it; first / type 2 renewal must not have one
    if (!request.licenseId && license) throw badRequest("License already issued for this face — use renewal (licenseId)");
    if (request.licenseId && !license) throw badRequest("No license found for renewal");
    const application = request.licenseApplicationId ? await LicenseApplication.findById(request.licenseApplicationId).lean() : null;

    const now = nowIST();
    const user = req.user;
    let staleKeys = [];
    if (license) {
      // snapshot from the stored record (an old-flow license keeps all its fields in history)
      const raw = (await LicenseMaster.collection.findOne({ _id: license._id })) || plain(license);
      const snapshot = {};
      Object.keys(raw).forEach((k) => {
        if (!LICENSE_IDENTITY_KEYS.has(k)) snapshot[k] = raw[k];
      });
      LICENSE_KEYS.forEach((k) => {
        if (snapshot[k] === undefined) snapshot[k] = null;
      });
      license.licenseHistory.push({
        ...snapshot,
        version: (raw.licenseHistory || []).length + 1,
        licenseStatus: raw.licenseStatus ?? null,
        movedToHistoryAt: now,
        movedToHistoryBy: user?.userName || "",
      });
      license.renewalCount = (Number(raw.renewalCount) || 0) + 1;
      // old-flow top-level fields (yearAmounts, bribeAmount, payment, …) now live in history only
      staleKeys = Object.keys(raw).filter((k) => !LICENSE_IDENTITY_KEYS.has(k) && LicenseMaster.schema.pathType(k) === "adhocOrUndefined");
    } else {
      license = new LicenseMaster({
        mediaId: request.mediaId,
        mediaDetailId: request.mediaDetailId,
        mediaCode: request.mediaCode,
        mediaName: request.mediaName,
        city: request.city,
        renewalCount: 0,
        licenseHistory: [],
        createdAt: now,
      });
    }
    const snap = application || plain(license);
    Object.assign(license, {
      licenseApplicationId: request.licenseApplicationId || null,
      amountRequestId: request._id,
      requestType: request.requestType,
      applicationNumber: snap.applicationNumber || "",
      propertyId: snap.propertyId || "",
      lightingType: snap.lightingType || "",
      length: snap.length || 0,
      breadth: snap.breadth || 0,
      width: snap.width || 0,
      totalSqFt: snap.totalSqFt || 0,
      hoardingBoundary: H.plainHoardingBoundary(snap.hoardingBoundary), // ✅ NEW
      licenseNumber,
      licenseDate: licenseDate || null, // ✅ NEW
      paymentType,
      ddPDF: paymentType === "DD" ? ddPDF : null,
      onlineReceiptPDF: paymentType === "Online" ? onlineReceiptPDF : null, // ✅ NEW
      appFeeDdPDF, // ✅ NEW
      gstDdPDF,
      ddAcknowledgementPDF,
      ddVerification,
      gstEnabled: Number(request.gstEnabled) || 0,
      gstAmount: Number(request.gstAmount) || 0,
      lwfAmount: Number(request.lwfAmount) || 0,
      applicationFeeAmount: Number(request.applicationFeeAmount) || 0,
      urnNumber,
      beneficiaryName,
      validFrom: null, // ✅ CHANGED — not taken at license issue any more
      licenseValidTill: validTill,
      licenseStatus: licenseStatusOf(validTill),
      licenseStatusUpdatedAt: now,
      financialYearAmounts: plain({ x: request.financialYearAmounts }).x.map((y) => plain(y)),
      licenseAmount: request.licenseAmount,
      otherAmounts: plain({ x: request.otherAmounts }).x.map((p) => plain(p)),
      otherAmount: request.otherAmount,
      flagAmountEnabled: request.flagAmountEnabled,
      flagAmount: request.flagAmount,
      flagAmountPDF: Number(request.flagAmountEnabled) === 1 ? flagAmountPDF : null,
      flagPaymentType: Number(request.flagAmountEnabled) === 1 ? request.flagPaymentType || "" : "", // ✅ NEW
      flagDdPDF, // ✅ NEW
      totalAmount: request.totalAmount,
      licensePDF,
      remark: H.readText(body, "remark") || "",
      issuedBy: user?.userName || "",
      issuedByUserId: userIdOf(user),
      issuedAt: now,
      updatedAt: now,
    });
    await license.save();
    if (staleKeys.length) {
      await LicenseMaster.collection.updateOne({ _id: license._id }, { $unset: Object.fromEntries(staleKeys.map((k) => [k, ""])) });
    }

    request.status = "Licensed";
    request.flagAmountPDF = Number(request.flagAmountEnabled) === 1 ? flagAmountPDF : null;
    request.flagDdPDF = flagDdPDF; // ✅ NEW
    request.issuedLicenseId = license._id;
    request.issuedLicenseNumber = licenseNumber;
    request.issuedBy = user?.userName || "";
    request.licensedAt = now;
    request.updatedBy = user?.userName || "";
    request.updatedAt = now;
    await request.save();

    // ✅ NEW — final license saved: the application's status becomes "Licensed" automatically
    if (request.licenseApplicationId) {
      const appDoc = await LicenseApplication.findById(request.licenseApplicationId);
      if (appDoc && !AS.isCancelledApplication(appDoc)) {
        Object.assign(appDoc, licensedStatusFields(appDoc, user, now, `License ${licenseNumber} issued`));
        appDoc.markModified("applicationStatusHistory");
        await appDoc.save();
      }
    }

    notifyLicenseChat("issued", { license });
    return successResponse(res, "License issued successfully", { ...toLicenseResponse(license), requestType: request.requestType }, 200);
  } catch (error) {
    return fail(res, error);
  }
};

module.exports = {
  saveLicenseApplication,
  approveLicenseApplication,
  saveLicenseApplicationReceipt,
  saveLicenseAmountRequest,
  approveLicenseAmountRequest,
  issueLicense,
  saveLicenseIssueDocs,
  toApplicationResponse,
  toAmountResponse,
  toLicenseResponse,
  APPLICATION_NEXT_ACTION,
  AMOUNT_NEXT_ACTION,
};
