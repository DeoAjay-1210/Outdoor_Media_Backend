// ─────────────────────────────────────────────────────────────
// ✅ NEW — EB Master (one collection "ebmasters", one document per EB line)
//   1  POST /admin/eb-application            userType 7  New / Existing — create / edit (+ resubmit)
//   2  POST /admin/eb-application-approval   Rental Manager (2) → CMD (3); CMD can decide directly (✅ NEW Manager step) — CMD approve → mail
//   3  POST /admin/eb-application-receipt    userType 7  receipt PDF
//   4  POST /admin/eb-advance-request        userType 7  payee name / phone / amount
//   5  POST /admin/eb-advance-approval       Rental Manager (2) → CMD (3) (→ mail on CMD approve)
//   6  POST /admin/eb-balance-request        userType 7  dynamic items + one payee
//   7  POST /admin/eb-balance-approval       Rental Manager (2) → CMD (3) (→ mail on CMD approve, overall)
//   8  POST /admin/eb-connection             userType 7  SC No / Meter / Bank → Active
//   9  POST /admin/eb-bill                   userType 7  bill create / edit (period, units, amount, fetched TNPDCL bill)
//  10  POST /admin/eb-bill-approval          < 5000 Rental Manager (2) / ≥ 5000 CMD (3)
// ─────────────────────────────────────────────────────────────
const mongoose = require("mongoose");
const EbMaster = require("../../../models/Admin/EbMasterSchema/EbMasterSchema");
const MediaOnboarding = require("../../../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema");
const { successResponse, errorResponse } = require("../../../utils/response");
const H = require("../../../utils/licenseFlowHelpers");
const E = require("./ebHelpers");
const { EbTnpdclBill } = require("../../../models/Admin/EbMasterSchema/EbTnpdclSchema");
const { sendEbCmdMail } = require("./ebCmdMail");
const { sendEbBillMail } = require("./ebBillMail");
const { notifyEbChat } = require("./ebChat"); // ✅ NEW — Google Chat (EB space)

const { nowIST, badRequest, forbidden, notFound, isId, isSent, userIdOf } = H;

const fail = (res, error) => errorResponse(res, error.message, null, error.statusCode || 500);
const plain = (d) => (d && d.toObject ? d.toObject() : d ? { ...d } : null);
const plainList = (arr) => (arr || []).map((x) => plain(x));
const requireRole = (req, role, message) => {
  if (Number(req.user?.userType) !== role) throw forbidden(message);
};
// ✅ CHANGED — License & EB Executive (7) or Rental Executive (1)
const requireEb = (req) => {
  if (!E.EB_EDITOR_ROLES.includes(Number(req.user?.userType))) throw forbidden("Only License & EB Executive or Rental Executive can do this");
};
const sameText = (a, b) => String(a ?? "") === String(b ?? "");
const fmtIso = (d) => (d ? new Date(d).toISOString().slice(0, 10) : "");
// ✅ NEW — a bill period cannot end in the future (today = IST date); billClock.now is replaceable in tests
const billClock = { now: () => new Date() };
const noFutureBillDate = (to) => {
  const today = new Date(billClock.now().getTime() + 330 * 60 * 1000).toISOString().slice(0, 10);
  if (fmtIso(to) > today) throw badRequest("Bill period cannot be in the future (billToDate is after today)");
};

// ─────────────────────────────────────────────────────────────
// response shapes
// ─────────────────────────────────────────────────────────────
const blockView = (b) => ({
  status: b?.status || "",
  approvalSteps: b?.approvalSteps || [],
  approvalHistory: b?.approvalHistory || [],
  approvedAt: b?.approvedAt || null,
  rejectReason: b?.rejectReason || "",
  rejectedAt: b?.rejectedAt || null,
  lastRejectReason: b?.lastRejectReason || "",
  resubmitCount: b?.resubmitCount || 0,
});
// ✅ NEW — application / advance / balance: + Rental Manager step (virtual for an older Pending block) and its status
const stageView = (b) => {
  const mgr = E.managerStatusOf(b);
  return {
    ...blockView(b),
    approvalSteps: E.presentStageSteps(b),
    managerApprovalStatus: mgr, // Pending / Approved / Rejected / Skipped / ""
    pendingManagerApproval: b?.status === "Pending" && mgr === "Pending",
  };
};
const requestView = (r) =>
  r
    ? {
        payeeName: r.payeeName || "",
        payeePhone: r.payeePhone || "",
        remark: r.remark || "",
        requestedBy: r.requestedBy || "",
        requestedAt: r.requestedAt || null,
        ...stageView(r), // ✅ CHANGED — was blockView
      }
    : null;

const toBillResponse = (bill, line) => {
  const b = plain(bill);
  if (!b) return null;
  const l = line ? plain(line) : {};
  return {
    ebBillId: b._id,
    ebConnectionId: l._id || null,
    mediaId: l.mediaId || null,
    mediaName: l.mediaName || "",
    mediaCodes: (l.faces || []).map((f) => f.mediaCode).filter(Boolean).join(", "),
    serviceConnectionNumber: l.connection?.serviceConnectionNumber || "",
    billFromDate: b.billFromDate || null,
    billToDate: b.billToDate || null,
    billDays: b.billDays || 0,
    units: b.units || 0,
    amount: b.amount || 0,
    tnpdclBillId: b.tnpdclBillId || null, // PDF: GET /admin/eb/tnpdcl/bills/:billId/pdf
    meterPhoto: H.plainFile(b.meterPhoto), // older bills only
    remark: b.remark || "",
    approvalRole: b.approvalRole,
    approvalRoleName: E.ROLE_NAMES[b.approvalRole] || "",
    ...blockView(b),
    createdBy: b.createdBy || "",
    createdAt: b.createdAt || null,
    updatedBy: b.updatedBy || "",
    updatedAt: b.updatedAt || null,
  };
};

/** full EB line (withBills: include bills[]) */
const toEbResponse = (doc, { withBills = false } = {}) => {
  const d = plain(doc);
  if (!d) return null;
  const a = d.application || {};
  const documents = {};
  Object.keys(E.EB_DOCUMENTS).forEach((k) => (documents[k] = H.plainFile(a.documents?.[k])));
  const st = E.ebStatusTypeOf(d);
  const out = {
    ebConnectionId: d._id,
    entryType: d.entryType,
    entryTypeName: E.ENTRY_TYPES[d.entryType] || "",
    mediaId: d.mediaId,
    mediaName: d.mediaName || "",
    city: d.city || "",
    mediaDetailIds: d.mediaDetailIds || [],
    faces: d.faces || [],
    mediaCodes: (d.faces || []).map((f) => f.mediaCode).filter(Boolean).join(", "),
    lineStatus: d.lineStatus,
    ebStatusType: st,
    ebStatusTypeName: E.ebStatusNameOf(d), // ✅ CHANGED — waiting for Rental Manager / CMD
    nextAction: E.nextActionOf(d),
    application: {
      applicantName: a.applicantName || "",
      address: a.address || "",
      applicationDate: a.applicationDate || null,
      applicationReferenceNo: a.applicationReferenceNo || "",
      supplyType: a.supplyType || "", // ✅ CHANGED — was categoryOfSupply + tariffApplied
      loadApplied: a.loadApplied || "",
      phase: a.phase ?? null,
      applicationFee: a.applicationFee || 0,
      documents,
      remark: a.remark || "",
      ...stageView(a), // ✅ CHANGED — was blockView
      createdBy: a.createdBy || "",
      createdAt: a.createdAt || null,
    },
    receipt: d.receipt ? { ...d.receipt, receiptAmount: E.receiptAmountOf(d), receiptPDF: H.plainFile(d.receipt.receiptPDF), ddPDF: H.plainFile(d.receipt.ddPDF) /* ✅ NEW */ } : null, // ✅ CHANGED — amount = approved fee
    advanceRequest: d.advanceRequest ? { ...requestView(d.advanceRequest), amount: d.advanceRequest.amount || 0, totalAmount: d.advanceRequest.totalAmount || 0 } : null, // ✅ + totalAmount
    balanceRequest: d.balanceRequest
      ? {
          ...requestView(d.balanceRequest),
          items: d.balanceRequest.items || [],
          payeePercent: d.balanceRequest.payeePercent || 0, // ✅ NEW — receiver's share
          payeeAmount: d.balanceRequest.payeeAmount || 0,
          payeeFixed: !!d.balanceRequest.payeeFixed, // ✅ NEW — receiver's share entered as ₹ (the app reloads it as ₹)
          totalAmount: d.balanceRequest.totalAmount || 0,
          advancePaid: d.balanceRequest.advancePaid || 0,
          balanceAmount: d.balanceRequest.balanceAmount || 0,
        }
      : null,
    connection: d.connection || null,
    overall: E.overallOf(d),
    createdBy: d.createdBy || "",
    createdAt: d.createdAt || null,
    updatedBy: d.updatedBy || "",
    updatedAt: d.updatedAt || null,
  };
  if (withBills) out.bills = (d.bills || []).map((b) => toBillResponse(b, d));
  return out;
};

const stamp = (doc, user, at) => {
  doc.ebStatusType = E.ebStatusTypeOf(doc);
  doc.updatedBy = user?.userName || "";
  doc.updatedAt = at;
};
const findLine = async (body) => {
  if (!isSent(body?.ebConnectionId)) throw badRequest("ebConnectionId is required");
  if (!isId(body.ebConnectionId)) throw badRequest("ebConnectionId is not valid");
  const doc = await EbMaster.findById(body.ebConnectionId);
  if (!doc) throw notFound("EB line not found");
  return doc;
};
/** set a sub-block from a plain object (keeps mongoose change tracking) */
const setBlock = (doc, key, value) => {
  doc[key] = value;
  if (typeof doc.markModified === "function") doc.markModified(key);
};

// ─────────────────────────────────────────────────────────────
// Step 1 — POST /admin/eb-application (form-data)
// ─────────────────────────────────────────────────────────────
const APP_TEXT_KEYS = ["applicantName", "address", "applicationReferenceNo", "loadApplied", "remark"]; // ✅ CHANGED — supplyType read below
const readApplicationFields = (req) => {
  const body = req.body || {};
  const fields = {};
  APP_TEXT_KEYS.forEach((k) => {
    const v = H.readText(body, k);
    if (v !== undefined) fields[k] = v;
  });
  const applicationDate = H.readDate(body, "applicationDate");
  if (applicationDate !== undefined) fields.applicationDate = applicationDate;
  const phase = E.readPhase(body);
  if (phase !== undefined) fields.phase = phase;
  const supplyType = E.readSupplyType(body); // ✅ NEW — dropdown value
  if (supplyType !== undefined) fields.supplyType = supplyType;
  const fee = H.readAmount(body, "applicationFee");
  if (fee !== undefined) fields.applicationFee = fee;
  const documents = {};
  Object.keys(E.EB_DOCUMENTS).forEach((k) => {
    const f = E.fileFromReq(req, k);
    if (f !== undefined) documents[k] = f;
  });
  return { fields, documents };
};

/** faces of the site → snapshot rows; every face must belong to mediaId */
const loadFaces = async (mediaId, faceIds) => {
  const media = await MediaOnboarding.findById(mediaId, "mediaName mediaDetails").lean();
  if (!media) throw notFound("Media not found");
  const faces = faceIds.map((id) => {
    const f = (media.mediaDetails || []).find((d) => String(d._id) === String(id));
    if (!f) throw badRequest(`Face ${id} does not belong to this media`);
    return {
      mediaDetailId: f._id,
      mediaCode: f.mediaCode || "",
      mediaName: f.mediaName || "",
      mediaType: f.mediaType || "",
      location: f.location || "",
      district: f.district || "",
      city: f.city || "",
      state: f.state || "",
    };
  });
  return { mediaName: media.mediaName || faces[0]?.mediaName || "", city: faces[0]?.city || "", faces };
};

/** apply sent fields / documents to a plain application; returns changed names */
const applyApplicationChanges = (app, fields, documents) => {
  const changed = [];
  Object.entries(fields).forEach(([k, v]) => {
    const before = app[k] instanceof Date || v instanceof Date ? String(app[k] ? new Date(app[k]).getTime() : "") : app[k];
    const after = v instanceof Date ? String(v.getTime()) : v;
    if (!sameText(before, after)) {
      app[k] = v;
      changed.push(k);
    }
  });
  Object.entries(documents).forEach(([k, f]) => {
    app.documents = { ...(app.documents || {}), [k]: f };
    changed.push(k);
  });
  return changed;
};
const applyFaces = (doc, site, faceIds) => {
  const before = (doc.mediaDetailIds || []).map(String).sort().join(",");
  const after = [...faceIds].map(String).sort().join(",");
  doc.mediaDetailIds = faceIds.map((id) => new mongoose.Types.ObjectId(String(id)));
  doc.faces = site.faces;
  doc.mediaName = site.mediaName;
  doc.city = site.city;
  if (typeof doc.markModified === "function") doc.markModified("faces");
  return before !== after ? ["mediaDetailIds"] : [];
};

// ✅ CHANGED — supplyType instead of categoryOfSupply + tariffApplied
const NEW_REQUIRED = ["applicantName", "address", "applicationReferenceNo", "supplyType", "loadApplied"];
const EXISTING_REQUIRED = ["applicantName", "address", "supplyType", "loadApplied"];

// ✅ CHANGED — New and Existing: all 5 application documents are mandatory
// ✅ CHANGED — GST Registration Certificate is optional
// ✅ NEW — Application PDF: mandatory for New (entryType 1), optional for Existing
const missingDocuments = (docs, entryType) =>
  Object.keys(E.EB_DOCUMENTS).filter(
    (k) => !E.OPTIONAL_EB_DOCUMENTS.has(k) && !(E.NEW_ONLY_EB_DOCUMENTS.has(k) && entryType !== 1) && !H.plainFile(docs?.[k]),
  );
const requireNewDocuments = (docs, entryType) => {
  const missing = missingDocuments(docs, entryType);
  if (missing.length) throw badRequest(`Upload the mandatory documents: ${missing.map((k) => E.EB_DOCUMENTS[k]).join(", ")}`);
};

/** Existing: optional advance (+ optional totalAmount) / balance records (status Existing) */
const existingRequests = (body, user, now, currentAdvance) => {
  const adv = E.readAdvance(body);
  const advance = adv ? { ...adv, remark: "", requestedBy: user?.userName || "", requestedByUserId: userIdOf(user), requestedAt: now, status: "Existing", approvalSteps: [], approvalHistory: [] } : undefined;
  const advancePaid = Number((advance || currentAdvance)?.amount) || 0;
  // ✅ NEW — advance with a Total Amount → balance = percentage split of (total − advance), same as the New flow
  const advanceTotal = Number((advance || currentAdvance)?.totalAmount) || 0;
  const bal = E.readBalance(body, advancePaid, advanceTotal);
  const balance = bal ? { ...bal, remark: "", requestedBy: user?.userName || "", requestedByUserId: userIdOf(user), requestedAt: now, status: "Existing", approvalSteps: [], approvalHistory: [] } : undefined;
  return { advance, balance };
};

const saveEbApplication = async (req, res) => {
  try {
    requireEb(req);
    const body = req.body || {};
    const user = req.user;
    const now = nowIST();
    const entryType = E.readEntryType(body);
    const { fields, documents } = readApplicationFields(req);
    const faceIds = E.readFaceIds(body);

    // ── edit ──
    if (isSent(body.ebConnectionId)) {
      const doc = await findLine(body);
      if (entryType !== undefined && entryType !== doc.entryType) throw badRequest("entryType cannot be changed");
      if (isSent(body.mediaId) && String(body.mediaId) !== String(doc.mediaId)) throw badRequest("mediaId cannot be changed");
      const app = plain(doc.application) || {};

      if (doc.entryType === 1 && !["Pending", "Rejected"].includes(app.status)) throw badRequest("Application already approved — cannot edit");
      if (fields.applicationFee !== undefined && doc.entryType === 1 && !(fields.applicationFee > 0)) throw badRequest("applicationFee must be greater than 0");
      const changedFields = applyApplicationChanges(app, fields, documents);
      requireNewDocuments(app.documents, doc.entryType); // saved + newly sent files together — ✅ CHANGED: New and Existing
      if (faceIds) changedFields.push(...applyFaces(doc, await loadFaces(doc.mediaId, faceIds), faceIds));

      // Existing — connection / advance / balance editable too, no approval
      if (doc.entryType === 2) {
        EXISTING_REQUIRED.forEach((k) => {
          if (!app[k]) throw badRequest(`${k} is required`);
        });
        const connIn = E.readConnection(body);
        const conn = { ...(plain(doc.connection) || {}) };
        Object.entries(connIn).forEach(([k, v]) => {
          if (!sameText(conn[k], v)) {
            conn[k] = v;
            changedFields.push(k);
          }
        });
        if (!conn.accountHolderName) conn.accountHolderName = app.applicantName || "";
        E.checkConnection(conn);
        const { advance, balance } = existingRequests(body, user, now, doc.advanceRequest);
        if (advance) {
          setBlock(doc, "advanceRequest", advance);
          changedFields.push("advance");
        }
        if (balance) {
          setBlock(doc, "balanceRequest", balance);
          changedFields.push("balance");
        } else if (advance && doc.balanceRequest) {
          const b = plain(doc.balanceRequest);
          setBlock(doc, "balanceRequest", { ...b, ...E.balanceTotals(b.items, advance.amount) });
        }
        if (!changedFields.length) return successResponse(res, "No changes to update", { ...toEbResponse(doc), changedFields: [] }, 200);
        conn.updatedAt = now;
        setBlock(doc, "connection", conn);
        app.approvalHistory = [...(app.approvalHistory || []), H.historyEntry(4, user, now, fields.remark ?? "", changedFields)];
        app.updatedBy = user?.userName || "";
        app.updatedAt = now;
        setBlock(doc, "application", app);
        stamp(doc, user, now);
        await doc.save();
        return successResponse(res, "Existing EB line updated", { ...toEbResponse(doc), changedFields }, 200);
      }

      // New — Pending / Rejected → (re)submit to CMD
      if (!changedFields.length && app.status === "Pending") {
        return successResponse(res, "No changes to update", { ...toEbResponse(doc), changedFields: [] }, 200);
      }
      const resubmitted = E.resubmit(app, user, now, fields.remark ?? "", changedFields, E.CMD_ROLE, E.STAGE_FLOW); // ✅ + Rental Manager step
      setBlock(doc, "application", app);
      stamp(doc, user, now);
      await doc.save();
      if (resubmitted) notifyEbChat("application", { line: doc, resubmitted: true, changedFields });
      return successResponse(res, resubmitted ? "EB application resubmitted for Rental Manager approval" : "EB application updated", { ...toEbResponse(doc), changedFields }, 200);
    }

    // ── create ──
    if (entryType === undefined) throw badRequest("entryType must be 1 (New) or 2 (Existing)");
    if (!isSent(body.mediaId)) throw badRequest("mediaId is required");
    if (!isId(body.mediaId)) throw badRequest("mediaId is not valid");
    if (!faceIds) throw badRequest("Select at least one face (mediaDetailIds)");
    (entryType === 1 ? NEW_REQUIRED : EXISTING_REQUIRED).forEach((k) => {
      if (!fields[k]) throw badRequest(`${k} is required`);
    });
    if (fields.phase === undefined) throw badRequest("phase must be 1 or 3");
    if (entryType === 1) {
      if (!fields.applicationDate) throw badRequest("applicationDate is required");
      if (!(fields.applicationFee > 0)) throw badRequest("applicationFee must be greater than 0");
    }
    requireNewDocuments(documents, entryType); // ✅ CHANGED — the 5 documents are mandatory for New and Existing
    const documentsFull = {};
    Object.keys(E.EB_DOCUMENTS).forEach((k) => (documentsFull[k] = documents[k] || null));

    // Existing: connection + optional advance / balance — read & checked before any DB call
    let conn = null;
    let existing = { advance: undefined, balance: undefined };
    if (entryType === 2) {
      conn = E.readConnection(body);
      if (!conn.accountHolderName) conn.accountHolderName = fields.applicantName;
      E.checkConnection(conn);
      existing = existingRequests(body, user, now, null);
    }

    const site = await loadFaces(body.mediaId, faceIds);
    const base = {
      entryType,
      mediaId: body.mediaId,
      mediaName: site.mediaName,
      city: site.city,
      mediaDetailIds: faceIds,
      faces: site.faces,
      createdBy: user?.userName || "",
      createdByUserId: userIdOf(user),
      createdAt: now,
      updatedBy: user?.userName || "",
      updatedAt: now,
    };
    const applicationBase = {
      applicantName: "", address: "", applicationDate: null, applicationReferenceNo: "", supplyType: "", loadApplied: "", applicationFee: 0, remark: "",
      ...fields,
      documents: documentsFull,
      createdBy: user?.userName || "",
      createdByUserId: userIdOf(user),
      createdAt: now,
    };

    if (entryType === 1) {
      const doc = await EbMaster.create({
        ...base,
        application: { ...applicationBase, ...E.newBlock(user, now, E.CMD_ROLE, E.STAGE_FLOW) }, // ✅ + Rental Manager step
        lineStatus: "In Progress",
        ebStatusType: 1,
      });
      notifyEbChat("application", { line: doc });
      return successResponse(res, "EB application sent for Rental Manager approval", toEbResponse(doc), 200);
    }

    const doc = await EbMaster.create({
      ...base,
      application: { ...applicationBase, status: "Existing", approvalSteps: [], approvalHistory: [], updatedBy: user?.userName || "", updatedAt: now },
      advanceRequest: existing.advance || null,
      balanceRequest: existing.balance || null,
      connection: { ...conn, savedBy: user?.userName || "", savedByUserId: userIdOf(user), activatedAt: now, updatedAt: now },
      lineStatus: "Active",
      ebStatusType: 8,
    });
    notifyEbChat("existing", { line: doc });
    return successResponse(res, "Existing EB line saved", toEbResponse(doc), 200);
  } catch (error) {
    return fail(res, error);
  }
};

// ─────────────────────────────────────────────────────────────
// CMD approvals — Step 2 / 5 / 7   { ebConnectionId, action, remark }
// ─────────────────────────────────────────────────────────────
const APPROVALS = {
  application: { key: "application", label: "EB application", notPending: "Application is not pending CMD approval" },
  advance: { key: "advanceRequest", label: "Other Amount", notPending: "Other Amount is not pending CMD approval" },
  balance: { key: "balanceRequest", label: "Balance", notPending: "Balance is not pending CMD approval" },
};
// ✅ CHANGED — Rental Manager (2) or CMD (3). The Manager acts only while the block is Pending and its
// Manager step is Pending (approve → stays Pending for the CMD, no mail). The CMD does not wait for the
// Manager: a Manager step still Pending becomes Skipped. Mail is sent only on the CMD approval (unchanged).
const approveStage = (stage) => async (req, res) => {
  try {
    const role = Number(req.user?.userType);
    if (![E.CMD_ROLE, E.RENTAL_MANAGER_ROLE].includes(role)) throw forbidden("Only Rental Manager or CMD can approve");
    if (role === E.RENTAL_MANAGER_ROLE) return await approveStageByManager(stage, req, res);
    const cfg = APPROVALS[stage];
    const body = req.body || {};
    const doc = await findLine(body);
    if (doc.entryType === 2) throw badRequest("Existing EB line — no approval needed");
    const action = H.readAction(body);
    const remark = H.readText(body, "remark") || "";
    const block = plain(doc[cfg.key]);
    if (!block || block.status !== "Pending") throw badRequest(cfg.notPending);
    const now = nowIST();
    E.decide(block, action, remark, req.user, now, E.STAGE_FLOW); // ✅ CHANGED — CMD step; Manager step Pending → Skipped
    setBlock(doc, cfg.key, block);
    stamp(doc, req.user, now);
    await doc.save();
    notifyEbChat(`${stage}Decision`, { line: doc, action });
    const mail = action === 1 ? await sendEbCmdMail({ stage, line: doc }) : null;
    return successResponse(
      res,
      `${cfg.label} ${action === 1 ? "approved" : "rejected"}`,
      { ...toEbResponse(doc), mailSent: !!mail?.sent, ...(mail ? { mail } : {}) },
      200,
    );
  } catch (error) {
    return fail(res, error);
  }
};
// ✅ NEW — Rental Manager decision (same endpoints, userType 2)
const approveStageByManager = async (stage, req, res) => {
  const cfg = APPROVALS[stage];
  const body = req.body || {};
  const doc = await findLine(body);
  if (doc.entryType === 2) throw badRequest("Existing EB line — no approval needed");
  const action = H.readAction(body);
  const remark = H.readText(body, "remark") || "";
  const block = plain(doc[cfg.key]);
  if (!block || block.status !== "Pending") throw badRequest(`${cfg.label} is no longer pending — CMD has already decided`);
  const mgrStatus = E.managerStatusOf(block);
  if (mgrStatus !== "Pending") throw badRequest(`Rental Manager approval is already ${mgrStatus || "closed"}`);
  const now = nowIST();
  E.managerDecide(block, action, remark, req.user, now);
  setBlock(doc, cfg.key, block);
  stamp(doc, req.user, now);
  await doc.save();
  notifyEbChat(`${stage}ManagerDecision`, { line: doc, action });
  return successResponse(
    res,
    action === 1 ? `${cfg.label} approved by Rental Manager — sent to CMD` : `${cfg.label} rejected by Rental Manager`,
    toEbResponse(doc),
    200,
  );
};

const approveEbApplication = approveStage("application");
const approveEbAdvance = approveStage("advance");
const approveEbBalance = approveStage("balance");

// ─────────────────────────────────────────────────────────────
// Step 3 — POST /admin/eb-application-receipt (form-data)
// ─────────────────────────────────────────────────────────────
const saveEbReceipt = async (req, res) => {
  try {
    requireEb(req);
    const body = req.body || {};
    const doc = await findLine(body);
    if (doc.entryType === 2) throw badRequest("Receipt is not needed for an Existing EB line");
    if (doc.application?.status !== "Approved") throw badRequest("Application not approved yet");
    if (doc.advanceRequest) throw badRequest("Other Amount already requested — receipt cannot be changed");
    const old = plain(doc.receipt);
    const receiptPDF = E.fileFromReq(req, "receiptPDF") || old?.receiptPDF || null;
    if (!H.plainFile(receiptPDF)) throw badRequest("receiptPDF is required");
    // ✅ NEW — Payment Type (Online / DD); not sent → the saved one. DD → DD PDF + URN Number + Beneficiary Name required
    const sentType = H.readText(body, "paymentType");
    if (sentType && !["Online", "DD"].includes(sentType)) throw badRequest("paymentType must be Online or DD");
    const paymentType = sentType || old?.paymentType || "";
    let dd = { ddPDF: null, urnNumber: "", beneficiaryName: "" };
    if (paymentType === "DD") {
      dd = {
        ddPDF: E.fileFromReq(req, "ddPDF") || old?.ddPDF || null,
        urnNumber: H.readText(body, "urnNumber") ?? old?.urnNumber ?? "",
        beneficiaryName: H.readText(body, "beneficiaryName") ?? old?.beneficiaryName ?? "",
      };
      if (!H.plainFile(dd.ddPDF)) throw badRequest("ddPDF is required for DD");
      if (!dd.urnNumber) throw badRequest("urnNumber is required for DD");
      if (!dd.beneficiaryName) throw badRequest("beneficiaryName is required for DD");
    }
    const sentReceiptDate = H.readDate(body, "receiptDate");
    // ✅ NEW — receipt date cannot be in the future (today = IST date)
    if (sentReceiptDate) {
      const today = new Date(billClock.now().getTime() + 330 * 60 * 1000).toISOString().slice(0, 10);
      if (fmtIso(sentReceiptDate) > today) throw badRequest("Receipt date cannot be in the future");
    }
    const receiptDate = sentReceiptDate || old?.receiptDate;
    if (!receiptDate) throw badRequest("receiptDate is required");
    const now = nowIST();
    setBlock(doc, "receipt", {
      receiptNo: H.readText(body, "receiptNo") ?? old?.receiptNo ?? "",
      receiptDate,
      // ✅ CHANGED — not sent → the approved application fee
      receiptAmount: H.readAmount(body, "receiptAmount") ?? (Number(old?.receiptAmount) || Number(doc.application?.applicationFee) || 0),
      receiptPDF,
      paymentType, // ✅ NEW
      ...dd, // ✅ NEW — DD details (empty for Online)
      remark: H.readText(body, "remark") ?? old?.remark ?? "",
      uploadedBy: req.user?.userName || "",
      uploadedByUserId: userIdOf(req.user),
      uploadedAt: now,
    });
    stamp(doc, req.user, now);
    await doc.save();
    return successResponse(res, old ? "Receipt updated" : "Receipt uploaded", toEbResponse(doc), 200);
  } catch (error) {
    return fail(res, error);
  }
};

// ─────────────────────────────────────────────────────────────
// Step 4 / 6 — advance / balance request (create / edit / resubmit)
// ─────────────────────────────────────────────────────────────
const CHAT_EVENT = { advanceRequest: "advance", balanceRequest: "balance" };
const saveRequest = async (req, res, { key, label, ready, readValues }) => {
  requireEb(req);
  const body = req.body || {};
  const doc = await findLine(body);
  if (doc.entryType === 2) throw badRequest("Existing EB line — no request needed");
  ready(doc);
  const values = readValues(body, doc);
  const remark = H.readText(body, "remark");
  const user = req.user;
  const now = nowIST();
  const current = plain(doc[key]);

  if (!current) {
    setBlock(doc, key, { ...values, remark: remark || "", requestedBy: user?.userName || "", requestedByUserId: userIdOf(user), requestedAt: now, ...E.newBlock(user, now, E.CMD_ROLE, E.STAGE_FLOW) }); // ✅ + Rental Manager step
    stamp(doc, user, now);
    await doc.save();
    notifyEbChat(CHAT_EVENT[key], { line: doc });
    return successResponse(res, `${label} request sent for Rental Manager approval`, toEbResponse(doc), 200);
  }
  if (current.status === "Approved") throw badRequest(`${label} already approved — cannot edit`);
  const changedFields = [];
  Object.entries({ ...values, ...(remark !== undefined ? { remark } : {}) }).forEach(([k, v]) => {
    if (JSON.stringify(current[k] ?? null) !== JSON.stringify(v ?? null)) {
      current[k] = v;
      changedFields.push(k);
    }
  });
  if (!changedFields.length && current.status === "Pending") {
    return successResponse(res, "No changes to update", { ...toEbResponse(doc), changedFields: [] }, 200);
  }
  const resubmitted = E.resubmit(current, user, now, remark || "", changedFields, E.CMD_ROLE, E.STAGE_FLOW); // ✅ + Rental Manager step
  setBlock(doc, key, current);
  stamp(doc, user, now);
  await doc.save();
  if (resubmitted) notifyEbChat(CHAT_EVENT[key], { line: doc, resubmitted: true, changedFields });
  return successResponse(res, resubmitted ? `${label} request resubmitted for Rental Manager approval` : `${label} request updated`, { ...toEbResponse(doc), changedFields }, 200);
};

const saveEbAdvanceRequest = async (req, res) => {
  try {
    return await saveRequest(req, res, {
      key: "advanceRequest",
      label: "Other Amount",
      ready: (doc) => {
        if (!doc.receipt?.uploadedAt) throw badRequest("Receipt not uploaded yet");
      },
      readValues: (body) => {
        const adv = E.readAdvance(body);
        if (!adv) throw badRequest("advance is required");
        if (!adv.totalAmount) throw badRequest("totalAmount is required"); // ✅ NEW — total EB amount with the advance request
        return adv;
      },
    });
  } catch (error) {
    return fail(res, error);
  }
};

const saveEbBalanceRequest = async (req, res) => {
  try {
    return await saveRequest(req, res, {
      key: "balanceRequest",
      label: "Balance",
      ready: (doc) => {
        if (doc.advanceRequest?.status !== "Approved") throw badRequest("Other Amount not approved yet");
      },
      readValues: (body, doc) => {
        // ✅ CHANGED — advance with a total amount → the balance (total − advance) is split by percentage
        const bal = E.readBalance(body, Number(doc.advanceRequest?.amount) || 0, Number(doc.advanceRequest?.totalAmount) || 0);
        if (!bal) throw badRequest("Add at least one item");
        return bal;
      },
    });
  } catch (error) {
    return fail(res, error);
  }
};

// ─────────────────────────────────────────────────────────────
// Step 8 — POST /admin/eb-connection
// ─────────────────────────────────────────────────────────────
const saveEbConnection = async (req, res) => {
  try {
    requireEb(req);
    const body = req.body || {};
    const doc = await findLine(body);
    if (doc.entryType === 2) throw badRequest("Existing EB line — update it with eb-application");
    if (doc.balanceRequest?.status !== "Approved") throw badRequest("Balance not approved yet");
    const old = plain(doc.connection);
    const now = nowIST();
    const conn = { ...(old || {}), ...E.readConnection(body) };
    if (!conn.accountHolderName) conn.accountHolderName = doc.application?.applicantName || "";
    E.checkConnection(conn);
    // ✅ NEW — payment type: "Online" (no file) / "DD" (DD PDF required). Required on the first save;
    // an update that does not send it keeps the saved one (old lines without it stay as they are).
    const sentType = H.readText(body, "paymentType");
    let paymentType = old?.paymentType || "";
    if (sentType !== undefined) {
      const t = { online: "Online", dd: "DD" }[String(sentType).trim().toLowerCase()];
      if (!t) throw badRequest("paymentType must be Online or DD");
      paymentType = t;
    }
    if (!old && !paymentType) throw badRequest("paymentType is required (Online / DD)");
    let ddPDF = null;
    if (paymentType === "DD") {
      ddPDF = E.fileFromReq(req, "ddPDF") || H.plainFile(old?.ddPDF) || null;
      if (!H.plainFile(ddPDF)) throw badRequest("ddPDF is required for payment type DD");
    }
    setBlock(doc, "connection", {
      ...conn,
      paymentType,
      ddPDF, // Online → none
      savedBy: req.user?.userName || "",
      savedByUserId: userIdOf(req.user),
      activatedAt: old?.activatedAt || now,
      updatedAt: now,
    });
    doc.lineStatus = "Active";
    stamp(doc, req.user, now);
    await doc.save();
    if (!old) notifyEbChat("active", { line: doc });
    return successResponse(res, old ? "EB connection updated" : "EB connection saved — line is Active", toEbResponse(doc), 200);
  } catch (error) {
    return fail(res, error);
  }
};

// ─────────────────────────────────────────────────────────────
// Step 9 — POST /admin/eb-bill (form-data) create / edit
// ─────────────────────────────────────────────────────────────
const overlapOf = (bills, from, to, exceptId) =>
  (bills || []).find(
    (b) =>
      b.status !== "Rejected" &&
      String(b._id) !== String(exceptId || "") &&
      new Date(b.billFromDate) <= to &&
      new Date(b.billToDate) >= from,
  );
const billSentMessage = (role, resubmitted) => `EB bill ${resubmitted ? "resubmitted" : "sent"} to ${E.ROLE_NAMES[role]} for approval`;

/** the fetched TNPDCL bill this EB bill was filled from (must be of the same service number); not sent → undefined */
const readTnpdclBillId = async (body, line) => {
  if (!isSent(body.tnpdclBillId)) return undefined;
  if (!isId(body.tnpdclBillId)) throw badRequest("tnpdclBillId is not valid");
  const fetched = await EbTnpdclBill.findById(body.tnpdclBillId).select("serviceConnectionNumber").lean();
  if (!fetched) throw badRequest("The fetched TNPDCL bill was not found — get the bill again");
  const digits = (s) => String(s || "").replace(/\D/g, "");
  if (digits(fetched.serviceConnectionNumber) !== digits(line.connection?.serviceConnectionNumber)) {
    throw badRequest("The fetched TNPDCL bill is of another service connection number");
  }
  return String(fetched._id);
};

const saveEbBill = async (req, res) => {
  try {
    requireEb(req);
    const body = req.body || {};
    const user = req.user;
    const now = nowIST();
    const editId = isSent(body.ebBillId) ? String(body.ebBillId) : null;
    if (editId && !isId(editId)) throw badRequest("ebBillId is not valid");

    let doc;
    if (editId) {
      doc = await EbMaster.findOne({ "bills._id": editId });
      if (!doc) throw notFound("EB bill not found");
      if (isSent(body.ebConnectionId) && String(body.ebConnectionId) !== String(doc._id)) throw badRequest("ebBillId does not belong to this ebConnectionId");
    } else {
      doc = await findLine(body);
    }
    if (doc.lineStatus !== "Active") throw badRequest("EB line is not Active");

    const from = H.readDate(body, "billFromDate");
    const to = H.readDate(body, "billToDate");
    const units = isSent(body.units) ? E.readPositive(body.units, "units") : undefined;
    const amount = isSent(body.amount) ? E.readPositive(body.amount, "amount") : undefined;
    const meterPhoto = E.fileFromReq(req, "meterPhoto"); // optional: only an older app version still sends it
    const tnpdclBillId = await readTnpdclBillId(body, doc);
    const remark = H.readText(body, "remark");
    const bills = plainList(doc.bills);

    // ── edit ──
    if (editId) {
      const i = bills.findIndex((b) => String(b._id) === editId);
      const bill = bills[i];
      if (bill.status === "Approved") throw badRequest("Bill already approved — cannot edit");
      const next = {
        billFromDate: from || bill.billFromDate,
        billToDate: to || bill.billToDate,
        units: units ?? bill.units,
        amount: amount ?? bill.amount,
        remark: remark ?? bill.remark,
      };
      if (new Date(next.billToDate) < new Date(next.billFromDate)) throw badRequest("billToDate must be on or after billFromDate");
      noFutureBillDate(next.billToDate); // ✅ NEW
      const clash = overlapOf(bills, new Date(next.billFromDate), new Date(next.billToDate), editId);
      if (clash) throw badRequest(`Bill period overlaps an existing bill (${fmtIso(clash.billFromDate)} to ${fmtIso(clash.billToDate)})`);
      const changedFields = [];
      Object.entries(next).forEach(([k, v]) => {
        const a = v instanceof Date || bill[k] instanceof Date ? new Date(v).getTime() : v;
        const b = v instanceof Date || bill[k] instanceof Date ? new Date(bill[k]).getTime() : bill[k];
        if (!sameText(a, b)) {
          bill[k] = v;
          changedFields.push(k);
        }
      });
      if (meterPhoto) {
        bill.meterPhoto = meterPhoto;
        changedFields.push("meterPhoto");
      }
      if (tnpdclBillId && !sameText(tnpdclBillId, bill.tnpdclBillId)) {
        bill.tnpdclBillId = tnpdclBillId;
        changedFields.push("tnpdclBillId");
      }
      if (!changedFields.length && bill.status === "Pending") {
        return successResponse(res, "No changes to update", { ...toBillResponse(bill, doc), changedFields: [] }, 200);
      }
      bill.billDays = E.billDaysOf(bill.billFromDate, bill.billToDate);
      bill.approvalRole = E.billApprovalRole(bill.amount);
      const resubmitted = E.resubmit(bill, user, now, remark || "", changedFields, bill.approvalRole);
      bills[i] = bill;
      setBlock(doc, "bills", bills);
      doc.updatedBy = user?.userName || "";
      doc.updatedAt = now;
      await doc.save();
      if (resubmitted) notifyEbChat("bill", { line: doc, bill, resubmitted: true, changedFields });
      return successResponse(res, resubmitted ? billSentMessage(bill.approvalRole, true) : "EB bill updated", { ...toBillResponse(bill, doc), changedFields }, 200);
    }

    // ── create ──
    if (!from) throw badRequest("billFromDate is required");
    if (!to) throw badRequest("billToDate is required");
    if (to < from) throw badRequest("billToDate must be on or after billFromDate");
    noFutureBillDate(to); // ✅ NEW
    if (units === undefined) throw badRequest("units must be greater than 0");
    if (amount === undefined) throw badRequest("amount must be greater than 0");
    const clash = overlapOf(bills, from, to);
    if (clash) throw badRequest(`Bill period overlaps an existing bill (${fmtIso(clash.billFromDate)} to ${fmtIso(clash.billToDate)})`);
    const approvalRole = E.billApprovalRole(amount);
    const bill = {
      _id: new mongoose.Types.ObjectId(),
      billFromDate: from,
      billToDate: to,
      billDays: E.billDaysOf(from, to),
      units,
      amount,
      tnpdclBillId: tnpdclBillId || null,
      meterPhoto: meterPhoto || null,
      remark: remark || "",
      approvalRole,
      ...E.newBlock(user, now, approvalRole),
      createdBy: user?.userName || "",
      createdByUserId: userIdOf(user),
      createdAt: now,
    };
    setBlock(doc, "bills", [...bills, bill]);
    doc.updatedBy = user?.userName || "";
    doc.updatedAt = now;
    await doc.save();
    notifyEbChat("bill", { line: doc, bill });
    return successResponse(res, billSentMessage(approvalRole, false), toBillResponse(bill, doc), 200);
  } catch (error) {
    return fail(res, error);
  }
};

// ─────────────────────────────────────────────────────────────
// Step 10 — POST /admin/eb-bill-approval { ebBillId, action, remark }
// ─────────────────────────────────────────────────────────────
const approveEbBill = async (req, res) => {
  try {
    const role = Number(req.user?.userType);
    if (![E.RENTAL_MANAGER_ROLE, E.CMD_ROLE].includes(role)) throw forbidden("Only Rental Manager / CMD can approve EB bills");
    const body = req.body || {};
    if (!isSent(body.ebBillId)) throw badRequest("ebBillId is required");
    if (!isId(body.ebBillId)) throw badRequest("ebBillId is not valid");
    const action = H.readAction(body);
    const remark = H.readText(body, "remark") || "";
    const doc = await EbMaster.findOne({ "bills._id": body.ebBillId });
    if (!doc) throw notFound("EB bill not found");
    const bills = plainList(doc.bills);
    const i = bills.findIndex((b) => String(b._id) === String(body.ebBillId));
    const bill = bills[i];
    if (bill.status !== "Pending") throw badRequest("Bill is not pending");
    if (Number(bill.approvalRole) !== role) throw forbidden(`This bill is approved by ${E.ROLE_NAMES[bill.approvalRole]}`);
    const now = nowIST();
    E.decide(bill, action, remark, req.user, now);
    bills[i] = bill;
    setBlock(doc, "bills", bills);
    doc.updatedBy = req.user?.userName || "";
    doc.updatedAt = now;
    await doc.save();
    // ✅ NEW — approved bill mail (Rental Manager < 5000 / CMD ≥ 5000); no mail on reject
    notifyEbChat("billDecision", { line: doc, bill, action });
    const mail = action === 1 ? await sendEbBillMail({ line: doc, bill }) : null;
    return successResponse(
      res,
      action === 1 ? "EB bill approved" : "EB bill rejected",
      { ...toBillResponse(bill, doc), mailSent: !!mail?.sent, ...(mail ? { mail } : {}) },
      200,
    );
  } catch (error) {
    return fail(res, error);
  }
};

module.exports = {
  billClock, // ✅ NEW — tests
  saveEbApplication,
  approveEbApplication,
  saveEbReceipt,
  saveEbAdvanceRequest,
  approveEbAdvance,
  saveEbBalanceRequest,
  approveEbBalance,
  saveEbConnection,
  saveEbBill,
  approveEbBill,
  toEbResponse,
  toBillResponse,
};
