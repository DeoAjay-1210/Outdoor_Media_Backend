// ─────────────────────────────────────────────────────────────
// ✅ NEW — EB Master views
//  11  POST /admin/eb-connection-list     EB lines (filters + dashboard + ebStatusTypeCounts)
//  12  POST /admin/eb-connection-detail   one line: everything + approval history + timeline + bill summary
//  13  POST /admin/eb-bill-list           bills of all lines (filters + summary)
// ─────────────────────────────────────────────────────────────
const mongoose = require("mongoose");
const EbMaster = require("../../../models/Admin/EbMasterSchema/EbMasterSchema");
const MediaOnboarding = require("../../../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema"); // ✅ NEW — face size / front view
const { successResponse, errorResponse } = require("../../../utils/response");
const H = require("../../../utils/licenseFlowHelpers");
const E = require("./ebHelpers");
const { toEbResponse, toBillResponse } = require("./EbMasterController");
const { monthKeyOf, readMonth } = require("./EbExcelController");

const { badRequest, notFound, isId, isSent, escapeRegex, round2 } = H;
const fail = (res, error) => errorResponse(res, error.message, null, error.statusCode || 500);
const oid = (v) => new mongoose.Types.ObjectId(String(v));
const rupee = (n) => `₹${(Number(n) || 0).toLocaleString("en-IN")}`;
const fmtIso = (d) => (d ? new Date(d).toISOString().slice(0, 10) : "");
const readPage = (body) => {
  const p = parseInt(body.pageNumber, 10);
  const c = parseInt(body.count, 10);
  return { pageNumber: p > 0 ? p : 1, count: c > 0 ? Math.min(c, 500) : 10 };
};
// list row summary of an advance / balance request (status + who requested / approved)
const requestSummary = (r) => {
  const step = (r.approvalSteps || []).find((s) => Number(s.role) === E.CMD_ROLE) || {};
  return {
    payeeName: r.payeeName || "",
    payeePhone: r.payeePhone || "",
    remark: r.remark || "",
    status: r.status || "",
    requestedBy: r.requestedBy || "",
    requestedAt: r.requestedAt || null,
    approvedBy: r.status === "Approved" ? step.by || "" : "",
    managerApprovalStatus: E.managerStatusOf(r), // ✅ NEW — Rental Manager step
    pendingManagerApproval: r.status === "Pending" && E.managerStatusOf(r) === "Pending",
    approvedAt: r.approvedAt || null,
    rejectReason: r.rejectReason || "",
    lastRejectReason: r.lastRejectReason || "",
    resubmitCount: r.resubmitCount || 0,
  };
};
// ✅ NEW — faces of the given lines for the "Combined Sites Details" popup: the stored face + size / front view
// from the site (MediaOnboarding.mediaDetails). One query for all lines; the site lookup failing → stored face only.
// Returns Map(lineId → [face]).
const facesOfLines = async (lines) => {
  const mediaIds = [...new Set(lines.map((l) => String(l.mediaId || "")).filter((id) => mongoose.isValidObjectId(id)))];
  const byDetail = new Map();
  if (mediaIds.length) {
    try {
      const medias = await MediaOnboarding.find({ _id: { $in: mediaIds } }).select("mediaDetails").lean();
      (medias || []).forEach((m) => (m.mediaDetails || []).forEach((d) => byDetail.set(String(d._id), d)));
    } catch (_) {
      /* stored face only */
    }
  }
  const out = new Map();
  lines.forEach((l) => {
    out.set(String(l._id), (l.faces || []).map((fc) => {
      const d = byDetail.get(String(fc.mediaDetailId)) || {};
      return {
        mediaDetailId: fc.mediaDetailId,
        mediaCode: fc.mediaCode || d.mediaCode || "",
        mediaName: fc.mediaName || d.mediaName || "",
        mediaType: fc.mediaType || d.mediaType || "",
        location: fc.location || d.location || "",
        city: fc.city || d.city || "",
        state: fc.state || d.state || "",
        width: Number(d.width) || 0,
        height: Number(d.height) || 0,
        totalSqFt: Number(d.totalSqFt) || (Number(d.width) || 0) * (Number(d.height) || 0),
        frontView: d.frontView?.filePath || "",
      };
    }));
  });
  return out;
};

// ✅ NEW — bill rows + faces of their line (Combined Sites Details popup)
const withBillFaces = async (pageRows, lines) => {
  const ids = new Set(pageRows.map((b) => String(b.ebConnectionId)));
  const facesById = await facesOfLines(lines.filter((l) => ids.has(String(l._id))));
  return pageRows.map((b) => ({ ...b, faces: facesById.get(String(b.ebConnectionId)) || [] }));
};

// ✅ CHANGED — dashboard spend counts Pending + Approved + Existing (Rejected left out)
const paid = (b) => ["Pending", "Approved", "Existing"].includes(b?.status);
// ✅ NEW — the request block a line waits on (status 1 application / 4 advance / 6 balance), else null
const PENDING_BLOCK = { 1: "application", 4: "advanceRequest", 6: "balanceRequest" };
const pendingBlockOf = (l) => {
  const key = PENDING_BLOCK[E.ebStatusTypeOf(l)];
  const b = key ? l[key] : null;
  return b?.status === "Pending" ? b : null;
};
/** ✅ NEW — "Rental Manager" / "CMD" the current request waits for; "" when nothing waits */
const waitingForOf = (l) => {
  const b = pendingBlockOf(l);
  if (!b) return "";
  return E.managerStatusOf(b) === "Pending" ? "Rental Manager" : "CMD";
};

// ─────────────────────────────────────────────────────────────
// 11 — list   body: pageNumber, count, search, mediaId, mediaDetailId, entryType, ebStatusType (one or "4,6"), withDetails,
//               ✅ NEW managerPending 1 → only lines whose current request waits for the Rental Manager
// ─────────────────────────────────────────────────────────────
const listEbConnections = async (req, res) => {
  try {
    const body = { ...(req.query || {}), ...(req.body || {}) };
    const { pageNumber, count } = readPage(body);
    const filter = {};
    if (isSent(body.mediaId)) {
      if (!isId(body.mediaId)) throw badRequest("mediaId is not valid");
      filter.mediaId = oid(body.mediaId);
    }
    if (isSent(body.mediaDetailId)) {
      if (!isId(body.mediaDetailId)) throw badRequest("mediaDetailId is not valid");
      filter.mediaDetailIds = oid(body.mediaDetailId);
    }
    if (isSent(body.entryType)) {
      const t = Number(body.entryType);
      if (![1, 2].includes(t)) throw badRequest("entryType must be 1 (New) or 2 (Existing)");
      filter.entryType = t;
    }
    // ✅ CHANGED — one status (4) or several: "4,6" / [4, 6]
    let statusTypes = null;
    if (isSent(body.ebStatusType)) {
      statusTypes = String(body.ebStatusType).split(",").map((s) => Number(s.trim()));
      if (statusTypes.some((t) => !E.EB_STATUS_TYPES[t])) throw badRequest("ebStatusType must be 1 to 8");
    }
    const search = String(body.search ?? "").trim();
    if (search) {
      const rx = new RegExp(escapeRegex(search), "i");
      filter.$or = [
        { "application.applicantName": rx },
        { "application.applicationReferenceNo": rx },
        { "connection.serviceConnectionNumber": rx },
        { "connection.meterNumber": rx },
        { "faces.mediaCode": rx },
        { mediaName: rx },
      ];
    }
    const withDetails = isSent(body.withDetails) && Number(body.withDetails) === 1;
    const managerPending = isSent(body.managerPending) && Number(body.managerPending) === 1; // ✅ NEW
    // ✅ NEW — waitingFor "manager" / "cmd" / "any": only pending requests (status 1 / 4 / 6) waiting for that approver
    // ("any" = waiting for the Rental Manager or the CMD — all pending approvals, rejected ones left out)
    let waitingFilter = null;
    if (isSent(body.waitingFor)) {
      waitingFilter = { manager: "Rental Manager", cmd: "CMD", any: "any" }[String(body.waitingFor).trim().toLowerCase()];
      if (!waitingFilter) throw badRequest("waitingFor must be manager, cmd or any");
    }

    const lines = await EbMaster.find(filter).lean();

    // dashboard + counts: scope = search / mediaId / mediaDetailId / entryType (before ebStatusType + paging)
    const dashboard = {
      totalLines: lines.length,
      activeLines: 0,
      inProgressLines: 0,
      pendingCmdApprovals: 0,
      pendingManagerApprovals: 0, // ✅ NEW — lines with an application / advance / balance waiting for the Rental Manager
      pendingBillApprovals: { rentalManager: 0, cmd: 0 },
      totalSpend: 0,
      totalSpendSplit: { applicationFee: 0, advance: 0, balance: 0, bills: 0 },
    };
    const ebStatusTypeCounts = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 7: 0, 8: 0 };
    // ✅ NEW — pending requests by approver: status 1 / 4 / 6 → { manager, cmd }
    const waitingCounts = { 1: { manager: 0, cmd: 0 }, 4: { manager: 0, cmd: 0 }, 6: { manager: 0, cmd: 0 } };
    const split = dashboard.totalSpendSplit;
    lines.forEach((l) => {
      const st = E.ebStatusTypeOf(l);
      ebStatusTypeCounts[st] += 1;
      const wf = waitingForOf(l); // ✅ NEW
      if (wf && waitingCounts[st]) waitingCounts[st][wf === "CMD" ? "cmd" : "manager"] += 1;
      if (l.lineStatus === "Active") dashboard.activeLines += 1;
      else dashboard.inProgressLines += 1;
      if ([l.application, l.advanceRequest, l.balanceRequest].some((b) => b?.status === "Pending")) dashboard.pendingCmdApprovals += 1;
      if ([l.application, l.advanceRequest, l.balanceRequest].some((b) => b?.status === "Pending" && E.managerStatusOf(b) === "Pending")) dashboard.pendingManagerApprovals += 1; // ✅ NEW
      (l.bills || []).forEach((b) => {
        if (b.status === "Pending") dashboard.pendingBillApprovals[Number(b.approvalRole) === E.CMD_ROLE ? "cmd" : "rentalManager"] += 1;
        if (paid(b)) split.bills += Number(b.amount) || 0;
      });
      if (paid(l.application)) split.applicationFee += Number(l.application.applicationFee) || 0;
      if (paid(l.advanceRequest)) split.advance += Number(l.advanceRequest.amount) || 0;
      E.balancesOf(l).filter(paid).forEach((b) => (split.balance += Number(b.balanceAmount) || 0));
    });
    Object.keys(split).forEach((k) => (split[k] = round2(split[k])));
    dashboard.totalSpend = round2(Object.values(split).reduce((a, b) => a + b, 0));

    let rows = statusTypes ? lines.filter((l) => statusTypes.includes(E.ebStatusTypeOf(l))) : lines;
    if (managerPending) rows = rows.filter((l) => waitingForOf(l) === "Rental Manager"); // ✅ NEW — Rental Manager queue
    if (waitingFilter) rows = rows.filter((l) => (waitingFilter === "any" ? !!waitingForOf(l) : waitingForOf(l) === waitingFilter)); // ✅ NEW
    rows = [...rows].sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
    const totalCount = rows.length;
    const pageRows = rows.slice((pageNumber - 1) * count, pageNumber * count);
    const facesById = await facesOfLines(pageRows); // ✅ NEW
    const list = pageRows.map((l) => {
      const st = E.ebStatusTypeOf(l);
      const last = (l.bills || []).filter((b) => ![E.EXECUTIVE_PENDING, E.SKIPPED].includes(b.status)).sort((a, b) => new Date(b.billToDate) - new Date(a.billToDate))[0];
      const row = {
        ebConnectionId: l._id,
        entryType: l.entryType,
        entryTypeName: E.ENTRY_TYPES[l.entryType] || "",
        mediaId: l.mediaId,
        mediaName: l.mediaName || "",
        mediaCodes: (l.faces || []).map((f) => f.mediaCode).filter(Boolean).join(", "),
        faces: facesById.get(String(l._id)) || [], // ✅ CHANGED — + type / location / city / state / size / front view
        applicantName: l.application?.applicantName || "",
        applicationReferenceNo: l.application?.applicationReferenceNo || "",
        applicationManagerApprovalStatus: E.managerStatusOf(l.application), // ✅ NEW — Rental Manager step of the application
        serviceConnectionNumber: l.connection?.serviceConnectionNumber || "",
        meterNumber: l.connection?.meterNumber || "",
        // ✅ NEW — receipt (Step 3) in the list row; null when not uploaded / Existing line
        receipt: l.receipt
          ? {
              receiptNo: l.receipt.receiptNo || "",
              receiptDate: l.receipt.receiptDate || null,
              receiptAmount: E.receiptAmountOf(l), // ✅ CHANGED — approved application fee
              receiptPDF: H.plainFile(l.receipt.receiptPDF),
              remark: l.receipt.remark || "",
              uploadedBy: l.receipt.uploadedBy || "",
              uploadedAt: l.receipt.uploadedAt || null,
            }
          : null,
        // ✅ NEW — advance (Step 4–5) / balance (Step 6–7) in the list row; null when not requested
        advanceRequest: l.advanceRequest ? { ...requestSummary(l.advanceRequest), amount: l.advanceRequest.amount || 0, totalAmount: l.advanceRequest.totalAmount || 0 } : null, // ✅ + totalAmount
        balanceRequest: l.balanceRequest
          ? {
              ...requestSummary(l.balanceRequest),
              items: l.balanceRequest.items || [],
              payeePercent: l.balanceRequest.payeePercent || 0, // ✅ NEW — receiver's share
              payeeAmount: l.balanceRequest.payeeAmount || 0,
              payeeFixed: !!l.balanceRequest.payeeFixed, // ✅ NEW — receiver's share entered as ₹
              totalAmount: l.balanceRequest.totalAmount || 0,
              advancePaid: l.balanceRequest.advancePaid || 0,
              balanceAmount: l.balanceRequest.balanceAmount || 0,
            }
          : null,
        lineStatus: l.lineStatus,
        ebStatusType: st,
        ebStatusTypeName: E.ebStatusNameOf(l), // ✅ CHANGED — waiting for Rental Manager / CMD
        nextAction: E.nextActionOf(l),
        waitingFor: waitingForOf(l), // ✅ NEW — "Rental Manager" / "CMD" / ""
        managerApprovalStatus: E.managerStatusOf(pendingBlockOf(l)), // ✅ NEW — Manager step of the waiting request
        overall: E.overallOf(l),
        lastBill: last ? { ebBillId: last._id, billFromDate: last.billFromDate, billToDate: last.billToDate, amount: last.amount, status: last.status } : null,
        createdAt: l.createdAt || null,
        updatedAt: l.updatedAt || null,
      };
      return withDetails ? { ...row, line: toEbResponse(l) } : row;
    });

    return successResponse(res, "EB lines fetched successfully", {
      pagination: { pageNumber, count, totalCount, totalPages: Math.ceil(totalCount / count) },
      dashboard,
      ebStatusTypeCounts,
      waitingCounts, // ✅ NEW
      list,
    }, 200);
  } catch (error) {
    return fail(res, error);
  }
};

// ─────────────────────────────────────────────────────────────
// 12 — detail   body: ebConnectionId
// ─────────────────────────────────────────────────────────────
const HISTORY_TEXT = {
  application: { 1: "Application approved by CMD", 2: "Application rejected by CMD", 3: "Application resubmitted", 4: "Application edited" },
  advance: { 1: "Other Amount approved by CMD", 2: "Other Amount rejected by CMD", 3: "Other Amount resubmitted", 4: "Other Amount edited" },
  balance: { 1: "Balance approved by CMD", 2: "Balance rejected by CMD", 3: "Balance resubmitted", 4: "Balance edited" },
};
const STAGE_KEYS = { application: "application", advance: "advanceRequest", balance: "balanceRequest" };

function buildApprovalHistory(l) {
  const out = [];
  Object.entries(STAGE_KEYS).forEach(([stage, key]) => {
    const blocks = stage === "balance" ? E.balancesOf(l) : [l[key]];
    blocks.flatMap((b) => b?.approvalHistory || []).forEach((h) => out.push({ stage, ...h, actionName: h.actionLabel || E.ACTION_LABELS[h.action] || "" }));
  });
  return out.sort((a, b) => new Date(a.at || 0) - new Date(b.at || 0));
}

// ✅ NEW — Rental Manager decisions (history role 2) read "… by Rental Manager"
const historyText = (stage, h) =>
  Number(h.role) === E.RENTAL_MANAGER_ROLE && [1, 2].includes(Number(h.action))
    ? HISTORY_TEXT[stage][h.action].replace("by CMD", "by Rental Manager")
    : HISTORY_TEXT[stage][h.action] || h.actionLabel;

function buildEbTimeline(l) {
  const t = [];
  const a = l.application || {};
  const ev = (title, at, by = "", remark = "") => t.push({ title, at: at || null, by: by || "", remark: remark || "" });
  if (l.entryType === 2) {
    ev("Existing EB line entered", a.createdAt || l.createdAt, a.createdBy || l.createdBy);
    (a.approvalHistory || []).forEach((h) => ev(`Existing EB line edited${h.changedFields?.length ? ` (${h.changedFields.join(", ")})` : ""}`, h.at, h.by, h.remark));
    return t.sort((x, y) => new Date(x.at || 0) - new Date(y.at || 0));
  }
  ev("Application submitted", a.createdAt, a.createdBy);
  (a.approvalHistory || []).forEach((h) => ev(historyText("application", h), h.at, h.by, h.remark));
  if (l.receipt?.uploadedAt) ev(`Receipt uploaded (${l.receipt.receiptNo || "-"}, ${rupee(E.receiptAmountOf(l))})`, l.receipt.uploadedAt, l.receipt.uploadedBy, l.receipt.remark);
  const adv = l.advanceRequest;
  if (adv) {
    ev(`Other Amount requested — ${adv.payeeName}, ${rupee(adv.amount)}`, adv.requestedAt, adv.requestedBy, adv.remark);
    (adv.approvalHistory || []).forEach((h) => ev(historyText("advance", h), h.at, h.by, h.remark));
  }
  for (const bal of E.balancesOf(l)) {
    ev(`Balance requested — ${rupee(bal.balanceAmount)}`, bal.requestedAt, bal.requestedBy, bal.remark);
    (bal.approvalHistory || []).forEach((h) => ev(historyText("balance", h), h.at, h.by, h.remark));
  }
  if (l.connection?.activatedAt) ev(`Connection saved — SC No ${l.connection.serviceConnectionNumber}, line Active`, l.connection.activatedAt, l.connection.savedBy);
  return t.sort((x, y) => new Date(x.at || 0) - new Date(y.at || 0));
}

const billSummaryOf = (bills) => {
  const s = { totalBills: 0, approvedAmount: 0, pendingAmount: 0, rejectedCount: 0 };
  (bills || []).forEach((b) => {
    s.totalBills += 1;
    if (b.status === "Approved") s.approvedAmount += Number(b.amount) || 0;
    if (b.status === "Pending") s.pendingAmount += Number(b.amount) || 0;
    if (b.status === "Rejected") s.rejectedCount += 1;
  });
  s.approvedAmount = round2(s.approvedAmount);
  s.pendingAmount = round2(s.pendingAmount);
  return s;
};

const getEbConnectionDetail = async (req, res) => {
  try {
    const body = { ...(req.query || {}), ...(req.body || {}) };
    if (!isSent(body.ebConnectionId)) throw badRequest("ebConnectionId is required");
    if (!isId(body.ebConnectionId)) throw badRequest("ebConnectionId is not valid");
    const l = await EbMaster.findById(body.ebConnectionId).lean();
    if (!l) throw notFound("EB line not found");
    const bills = [...(l.bills || [])].sort((a, b) => new Date(b.billToDate) - new Date(a.billToDate));
    const facesById = await facesOfLines([l]); // ✅ NEW
    return successResponse(res, "EB line detail fetched successfully", {
      ...toEbResponse(l),
      faces: facesById.get(String(l._id)) || [], // ✅ CHANGED — + size / front view
      bills: bills.map((b) => toBillResponse(b, l)),
      billSummary: billSummaryOf(bills),
      approvalHistory: buildApprovalHistory(l),
      timeline: buildEbTimeline(l),
    }, 200);
  } catch (error) {
    return fail(res, error);
  }
};

// ─────────────────────────────────────────────────────────────
// 13 — bill list   body: pageNumber, count, search, ebConnectionId, mediaId, status, approvalRole, fromDate, toDate, fromMonth, toMonth, period, groupBy, billType (tnpdcl / landowner)
//      fromMonth / toMonth "YYYY-MM" (either or both) → bills whose bill month (E.billMonthDate, as in the EB Excel) is in them; the summary too
//      groupBy "line" → one row per EB line (its latest bill) + history[] of all its bills; pagination is over lines
// ─────────────────────────────────────────────────────────────
const BILL_STATUSES = ["Pending", "Approved", "Rejected", E.EXECUTIVE_PENDING, E.SKIPPED];
// ✅ NEW — bill month = month of billToDate; "current" = this month (IST) or later, "past" = earlier months
const BILL_PERIODS = ["all", "current", "past"];
const clock = { now: () => new Date() }; // replaceable in tests
const currentMonthStart = () => {
  const ist = new Date(clock.now().getTime() + 330 * 60 * 1000);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1));
};
const periodOfBill = (b, monthStart) => (new Date(b.billToDate) >= monthStart ? "current" : "past");
const emptyPeriodSummary = () => ({ pending: 0, pendingAmount: 0, approved: 0, approvedAmount: 0 });
// ✅ NEW — month-wise pending / approved (bill month = month of billToDate, IST), newest month first
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const billMonthSummary = (rows) => {
  const byMonth = new Map();
  rows.forEach((b) => {
    if (b.status !== "Pending" && b.status !== "Approved") return;
    const t = new Date(E.billMonthDate(b)).getTime();
    if (!Number.isFinite(t)) return;
    const ist = new Date(t + 330 * 60 * 1000);
    const month = `${ist.getUTCFullYear()}-${String(ist.getUTCMonth() + 1).padStart(2, "0")}`;
    if (!byMonth.has(month)) byMonth.set(month, { month, label: `${MONTHS[ist.getUTCMonth()]} ${ist.getUTCFullYear()}`, ...emptyPeriodSummary() });
    const m = byMonth.get(month);
    if (b.status === "Pending") {
      m.pending += 1;
      m.pendingAmount += Number(b.amount) || 0;
    } else {
      m.approved += 1;
      m.approvedAmount += Number(b.amount) || 0;
    }
  });
  return [...byMonth.values()]
    .sort((a, b) => b.month.localeCompare(a.month))
    .map((m) => ({ ...m, pendingAmount: round2(m.pendingAmount), approvedAmount: round2(m.approvedAmount) }));
};
// ✅ NEW — rows (already sorted newest first) → one row per EB line: latest bill + counts + history[]
const groupBillsByLine = (rows) => {
  const groups = new Map();
  rows.forEach((b) => {
    const key = String(b.ebConnectionId);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(b);
  });
  return [...groups.values()].map((bills) => ({
    ...bills[0],
    billCount: bills.length,
    totalUnits: round2(bills.reduce((t, b) => t + (Number(b.units) || 0), 0)),
    totalAmount: round2(bills.reduce((t, b) => t + (Number(b.amount) || 0), 0)),
    pendingCount: bills.filter((b) => b.status === "Pending").length,
    approvedCount: bills.filter((b) => b.status === "Approved").length,
    history: bills,
  }));
};
const sendBillGroups = async (res, rows, lines, summary, pageNumber, count) => {
  const groups = groupBillsByLine(rows);
  const totalCount = groups.length;
  return successResponse(res, "EB bills fetched successfully", {
    pagination: { pageNumber, count, totalCount, totalPages: Math.ceil(totalCount / count) },
    summary: { ...summary, totalLines: totalCount },
    list: await withBillFaces(groups.slice((pageNumber - 1) * count, pageNumber * count), lines),
  }, 200);
};
const listEbBills = async (req, res) => {
  try {
    const body = { ...(req.query || {}), ...(req.body || {}) };
    const { pageNumber, count } = readPage(body);
    const filter = { "bills.0": { $exists: true } };
    if (isSent(body.ebConnectionId)) {
      if (!isId(body.ebConnectionId)) throw badRequest("ebConnectionId is not valid");
      filter._id = oid(body.ebConnectionId);
    }
    if (isSent(body.mediaId)) {
      if (!isId(body.mediaId)) throw badRequest("mediaId is not valid");
      filter.mediaId = oid(body.mediaId);
    }
    // ✅ NEW — search: site name / media code / SC No. / meter No. / applicant / ref No. of the line
    const search = String(body.search ?? "").trim();
    if (search) {
      const rx = new RegExp(escapeRegex(search), "i");
      filter.$or = [
        { "application.applicantName": rx },
        { "application.applicationReferenceNo": rx },
        { "connection.serviceConnectionNumber": rx },
        { "connection.meterNumber": rx },
        { "faces.mediaCode": rx },
        { mediaName: rx },
      ];
    }
    const status = String(body.status ?? "").trim();
    if (status && !BILL_STATUSES.includes(status)) throw badRequest(`status must be one of ${BILL_STATUSES.join(", ")}`);
    let approvalRole = null;
    if (isSent(body.approvalRole)) {
      approvalRole = Number(body.approvalRole);
      if (![2, 3].includes(approvalRole)) throw badRequest("approvalRole must be 2 (Rental Manager) or 3 (CMD)");
    }
    const fromDate = H.readDate(body, "fromDate");
    const toDate = H.readDate(body, "toDate");
    if (fromDate && toDate && toDate < fromDate) throw badRequest("toDate must be on or after fromDate");
    let fromMonth = readMonth(body, "fromMonth");
    let toMonth = readMonth(body, "toMonth");
    if (fromMonth && toMonth && toMonth < fromMonth) [fromMonth, toMonth] = [toMonth, fromMonth];
    // ✅ NEW — period: all (default) / current (this month's bills) / past (earlier months' bills)
    const period = String(body.period ?? "").trim().toLowerCase() || "all";
    if (!BILL_PERIODS.includes(period)) throw badRequest(`period must be one of ${BILL_PERIODS.join(", ")}`);

    // ✅ NEW — groupBy: "" (one row per bill) / "line" (one row per EB line)
    const groupBy = String(body.groupBy ?? "").trim().toLowerCase();
    if (groupBy && groupBy !== "line") throw badRequest('groupBy must be "line"');

    const lines = await EbMaster.find(filter).lean();
    let rows = [];
    lines.forEach((l) => (l.bills || []).forEach((b) => rows.push(toBillResponse(b, l))));
    // the approvers get a landowner bill only after the Rental Executive has approved it
    if ([E.RENTAL_MANAGER_ROLE, E.CMD_ROLE].includes(Number(req.user?.userType))) rows = rows.filter((b) => ![E.EXECUTIVE_PENDING, E.SKIPPED].includes(b.status));
    const billType = String(body.billType ?? "").trim();
    if (billType) rows = rows.filter((b) => b.billType === billType);
    if (status) rows = rows.filter((b) => b.status === status);
    if (approvalRole) rows = rows.filter((b) => Number(b.approvalRole) === approvalRole);
    // date range → bills whose period overlaps it
    if (fromDate) rows = rows.filter((b) => new Date(b.billToDate) >= fromDate);
    if (toDate) rows = rows.filter((b) => new Date(b.billFromDate) <= toDate);
    if (fromMonth) rows = rows.filter((b) => monthKeyOf(E.billMonthDate(b)) >= fromMonth);
    if (toMonth) rows = rows.filter((b) => monthKeyOf(E.billMonthDate(b)) <= toMonth);

    // ✅ NEW — current / past split of the pending + approved bills (before the period filter, so the cards get both)
    const monthStart = currentMonthStart();
    const byPeriod = { current: emptyPeriodSummary(), past: emptyPeriodSummary() };
    rows.forEach((b) => {
      const p = byPeriod[periodOfBill(b, monthStart)];
      if (b.status === "Pending") {
        p.pending += 1;
        p.pendingAmount += Number(b.amount) || 0;
      }
      if (b.status === "Approved") {
        p.approved += 1;
        p.approvedAmount += Number(b.amount) || 0;
      }
    });
    Object.values(byPeriod).forEach((p) => {
      p.pendingAmount = round2(p.pendingAmount);
      p.approvedAmount = round2(p.approvedAmount);
    });
    if (period !== "all") rows = rows.filter((b) => periodOfBill(b, monthStart) === period);

    // ✅ CHANGED — + pendingAmount / approvedAmount (with approvalRole 2 / 3 = that approver's pending + approved bills)
    const summary = { totalBills: rows.length, totalAmount: 0, pending: 0, approved: 0, rejected: 0, executivePending: 0, skipped: 0, pendingAmount: 0, approvedAmount: 0 };
    rows.forEach((b) => {
      if (b.status === E.SKIPPED) summary.skipped += 1; // nothing is paid
      else summary.totalAmount += Number(b.amount) || 0;
      if (b.status === "Pending") {
        summary.pending += 1;
        summary.pendingAmount += Number(b.amount) || 0;
      }
      if (b.status === "Approved") {
        summary.approved += 1;
        summary.approvedAmount += Number(b.amount) || 0;
      }
      if (b.status === "Rejected") summary.rejected += 1;
      if (b.status === E.EXECUTIVE_PENDING) summary.executivePending += 1;
    });
    summary.totalAmount = round2(summary.totalAmount);
    summary.pendingAmount = round2(summary.pendingAmount);
    summary.approvedAmount = round2(summary.approvedAmount);
    summary.current = byPeriod.current; // ✅ NEW
    summary.past = byPeriod.past; // ✅ NEW
    summary.months = billMonthSummary(rows); // ✅ NEW — tooltip: month-wise pending / approved
    rows.sort((a, b) => new Date(b.billToDate) - new Date(a.billToDate) || new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    if (groupBy === "line") return sendBillGroups(res, rows, lines, summary, pageNumber, count); // ✅ NEW
    const totalCount = rows.length;
    return successResponse(res, "EB bills fetched successfully", {
      pagination: { pageNumber, count, totalCount, totalPages: Math.ceil(totalCount / count) },
      summary,
      list: await withBillFaces(rows.slice((pageNumber - 1) * count, pageNumber * count), lines), // ✅ CHANGED — + faces
    }, 200);
  } catch (error) {
    return fail(res, error);
  }
};

module.exports = { listEbConnections, getEbConnectionDetail, listEbBills, groupBillsByLine, buildEbTimeline, buildApprovalHistory, fmtIso, clock };
