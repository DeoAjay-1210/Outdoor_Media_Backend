// ─────────────────────────────────────────────────────────────
// Landowner EB payment: a fixed amount paid to the landowner of an EB line, monthly or once in 2 months.
//  17  POST /admin/eb-landowner-plan          Rental Executive  setup of a line (create / change / stop); no approval
//  18  POST /admin/eb-landowner-options       landowners of the line's site (name, phone, bank) to fill the setup
//  19  POST /admin/eb-landowner-bill-review   Rental Executive  first approval: 1 approve (amount can change) / 2 skip
// The daily job (utils/ebLandownerBillCron) adds the bill of a period to bills[] on the first day of the period:
//   "Executive Pending" → approve → "Pending" (< 5000 Rental Manager / ≥ 5000 CMD, POST /admin/eb-bill-approval) → "Approved" + mail
//                       → skip    → "Skipped" (nothing is paid for that period)
//   "Rejected" comes back to the Rental Executive (approve again / skip)
// ─────────────────────────────────────────────────────────────
const mongoose = require("mongoose");
const EbMaster = require("../../../models/Admin/EbMasterSchema/EbMasterSchema");
const MediaOnboarding = require("../../../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema");
const LandOwnerMaster = require("../../../models/Admin/LandOwnerMasterSchema/LandOwnerMasterSchema");
const { successResponse, errorResponse } = require("../../../utils/response");
const H = require("../../../utils/licenseFlowHelpers");
const E = require("./ebHelpers");
const { toBillResponse } = require("./EbMasterController");
const { notifyEbChat } = require("./ebChat");

const { nowIST, badRequest, forbidden, notFound, isId, isSent, userIdOf } = H;
const fail = (res, error) => errorResponse(res, error.message, null, error.statusCode || 500);
const plain = (d) => (d && d.toObject ? d.toObject() : d ? { ...d } : null);
const clock = { now: () => new Date() }; // replaceable in tests

// ── months: "YYYY-MM" ↔ running number ───────────────────────
const monthNo = (key) => {
  const [y, m] = String(key).split("-").map(Number);
  return y * 12 + m - 1;
};
const monthNoOfDate = (d) => {
  const x = new Date(d);
  return x.getUTCFullYear() * 12 + x.getUTCMonth();
};
const currentMonthNo = () => monthNoOfDate(clock.now().getTime() + 330 * 60 * 1000); // IST
const firstDay = (n) => new Date(Date.UTC(Math.floor(n / 12), n % 12, 1));
const lastDay = (n) => new Date(Date.UTC(Math.floor(n / 12), (n % 12) + 1, 0));

/** periods from the start month that have started and have no bill yet (a month with a TNPDCL bill gets no landowner bill): past months, and the ones missed while the server was down → [{ from, to }] */
const duePeriods = (plan, bills, current = currentMonthNo()) => {
  const out = [];
  if (!plan?.active) return out;
  const cycle = Number(plan.cycleMonths);
  const billed = new Set();
  for (const b of bills || []) {
    for (let n = monthNoOfDate(b.billFromDate); n <= monthNoOfDate(b.billToDate); n++) billed.add(n);
  }
  for (let n = monthNo(plan.startMonth); n <= current; ) {
    // a 2 month bill needs both months free
    if (billed.has(n) || billed.has(n + cycle - 1)) n += 1;
    else {
      out.push({ from: firstDay(n), to: lastDay(n + cycle - 1) });
      n += cycle;
    }
  }
  return out;
};

const payeeOf = (p) => ({ name: p.landOwnerName, phone: p.phone, bankName: p.bankName, accountNumber: p.accountNumber, ifsc: p.ifsc });
const step = (role) => ({ role, roleName: E.ROLE_NAMES[role], status: "Pending", by: "", byUserId: null, at: null, remark: "" });

const newLandownerBill = (plan, { from, to }) => {
  const approvalRole = E.billApprovalRole(plan.amount);
  return {
    _id: new mongoose.Types.ObjectId(),
    billType: E.LANDOWNER_BILL,
    landowner: payeeOf(plan),
    planAmount: plan.amount,
    billFromDate: from,
    billToDate: to,
    billDays: E.billDaysOf(from, to),
    amount: plan.amount,
    approvalRole,
    status: E.EXECUTIVE_PENDING,
    approvalSteps: [step(E.RENTAL_EXECUTIVE_ROLE), step(approvalRole)],
    createdBy: "Auto",
    createdAt: nowIST(),
  };
};

/** adds the due bills of one line; one atomic write per bill, so two servers / runs can never add a period twice, nor over a TNPDCL bill */
const createDueBills = async (line) => {
  let created = 0;
  for (const p of duePeriods(line.landownerPlan, line.bills)) {
    const r = await EbMaster.updateOne(
      {
        _id: line._id,
        "landownerPlan.active": true,
        bills: { $not: { $elemMatch: { billFromDate: { $lte: p.to }, billToDate: { $gte: p.from } } } },
      },
      { $push: { bills: newLandownerBill(line.landownerPlan, p) } },
    );
    created += r.modifiedCount || 0;
  }
  return created;
};

/** daily job: every active setup */
const generateLandownerBills = async () => {
  const lines = await EbMaster.find({ lineStatus: "Active", "landownerPlan.active": true }).select("landownerPlan bills").lean();
  const result = { checked: lines.length, created: 0, failed: 0 };
  for (const line of lines) {
    try {
      result.created += await createDueBills(line);
    } catch (err) {
      result.failed += 1;
      console.error(`[ebLandownerBills] line ${line._id} failed:`, err?.message || err);
    }
  }
  return result;
};

const requireExecutive = (req) => {
  if (!E.EB_EDITOR_ROLES.includes(Number(req.user?.userType))) throw forbidden("Only Rental Executive can do this");
};
const findLine = async (body) => {
  if (!isId(body?.ebConnectionId)) throw badRequest("ebConnectionId is required");
  const doc = await EbMaster.findById(body.ebConnectionId);
  if (!doc) throw notFound("EB line not found");
  return doc;
};

// ── 17 — setup ───────────────────────────────────────────────
const readMonthKey = (body, key, label) => {
  const v = String(body[key] ?? "").trim();
  if (v && !/^20\d{2}-(0[1-9]|1[0-2])$/.test(v)) throw badRequest(`${label} must be YYYY-MM`);
  return v;
};

/** date of the last bill already paid (required): the new bills start after its month */
const readLastBillDate = (body) => {
  const v = String(body.lastBillDate ?? "").trim();
  if (!v) throw badRequest("Last bill date is required");
  const d = new Date(`${v}T00:00:00Z`);
  if (!/^20\d{2}-\d{2}-\d{2}$/.test(v) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) throw badRequest("Last bill date must be YYYY-MM-DD");
  if (d.getTime() > clock.now().getTime() + 330 * 60 * 1000) throw badRequest("Last bill date cannot be in the future");
  return v;
};

const readPlan = (body) => {
  const landOwnerName = H.readText(body, "landOwnerName") || "";
  if (!landOwnerName) throw badRequest("Landowner name is required");
  const bank = { bankName: H.readText(body, "bankName") || "", accountNumber: H.readText(body, "accountNumber") || "", ifsc: (H.readText(body, "ifsc") || "").toUpperCase() };
  // all bank details, or none (paid in cash)
  if (Object.values(bank).some(Boolean)) {
    if (!bank.bankName || !bank.accountNumber || !bank.ifsc) throw badRequest("Enter the bank name, account number and IFSC");
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(bank.ifsc)) throw badRequest("IFSC is invalid");
  }
  const cycleMonths = Number(body.cycleMonths);
  if (![1, 2].includes(cycleMonths)) throw badRequest("cycleMonths must be 1 (monthly) or 2 (once in 2 months)");
  const lastBillDate = readLastBillDate(body);
  // the month after the last bill, unless a later one is picked
  const startMonth = readMonthKey(body, "startMonth", "Start month") || firstDay(monthNo(lastBillDate) + 1).toISOString().slice(0, 7);
  if (monthNo(startMonth) <= monthNo(lastBillDate)) throw badRequest("Start month must be after the month of the last bill date");
  return {
    landOwnerName,
    phone: E.readPhone(body.phone, "Phone number"),
    ...bank,
    amount: E.readPositive(body.amount, "Amount"),
    cycleMonths,
    lastBillDate,
    startMonth,
  };
};

const changeAmount = (bill, to, by, at, remark) => {
  bill.amountChanges = [...(bill.amountChanges || []), { from: bill.amount, to, by, at, remark }];
  bill.amount = to;
};

/**
 * amount of the setup → every bill without the final (Rental Manager / CMD) approval gets it; approved / skipped bills stay.
 * all false (the setup amount itself was not changed): only bills left on an older setup amount, not one the executive changed by hand.
 * A bill already sent stays sent, to the approver of the new amount. Returns { count, moved: bills that now wait for another approver }
 */
const applyPlanAmount = (plan, bills, user, at, all) => {
  const by = user?.userName || "";
  const moved = [];
  const open = bills.filter(
    (b) =>
      E.isLandownerBill(b) &&
      [E.EXECUTIVE_PENDING, "Rejected", "Pending"].includes(b.status) &&
      b.amount !== plan.amount &&
      (all || (b.amount === b.planAmount && b.status !== "Rejected")) &&
      // the amount is of a whole period: not for a bill of the other cycle
      monthNoOfDate(b.billToDate) - monthNoOfDate(b.billFromDate) + 1 === plan.cycleMonths,
  );
  open.forEach((b) => {
    changeAmount(b, plan.amount, by, at, "Changed in the setup");
    b.planAmount = plan.amount;
    // a rejected bill keeps its approver until it is sent again
    if (b.status === E.EXECUTIVE_PENDING) {
      b.approvalRole = E.billApprovalRole(plan.amount);
      b.approvalSteps = [step(E.RENTAL_EXECUTIVE_ROLE), step(b.approvalRole)];
    } else if (b.status === "Pending") {
      const role = E.billApprovalRole(plan.amount);
      if (role !== Number(b.approvalRole)) moved.push(b);
      b.approvalRole = role;
      E.resubmit(b, user, at, "Changed in the setup", ["amount"], role);
    }
  });
  return { count: open.length, moved };
};

const MAX_PAST_MONTHS = 24;
const checkStartMonth = (next, old) => {
  const start = monthNo(next.startMonth);
  // months that are over get their bills too; a mistyped year must not create years of bills
  if ((!old?.active || old.startMonth !== next.startMonth) && start < currentMonthNo() - MAX_PAST_MONTHS) {
    throw badRequest(`Start month cannot be more than ${MAX_PAST_MONTHS} months ago`);
  }
};

const planView = (p) => {
  if (!p) return null;
  const { createdByUserId, ...rest } = plain(p);
  return rest;
};

const saveLandownerPlan = async (req, res) => {
  try {
    requireExecutive(req);
    const body = req.body || {};
    const now = nowIST();
    const by = req.user?.userName || "";
    const doc = await findLine(body);
    if (doc.lineStatus !== "Active") throw badRequest("EB line is not Active");
    const old = plain(doc.landownerPlan);
    const stop = isSent(body.active) && !["1", "true"].includes(String(body.active));
    if (stop && !old) throw badRequest("Landowner payment is not set for this line");
    if (stop && !old.active) throw badRequest("Landowner payment is already stopped");
    const reason = stop ? H.readText(body, "reason") || "" : "";
    if (stop && !reason) throw badRequest("Enter the reason to stop");

    const bills = (doc.bills || []).map(plain);
    const next = stop ? {} : readPlan(body);
    if (!stop) checkStartMonth(next, old);
    const plan = {
      ...(old || { createdBy: by, createdByUserId: userIdOf(req.user), createdAt: now, history: [] }),
      ...next,
      active: !stop,
      updatedBy: by,
      updatedAt: now,
    };
    const changed = Object.keys(next).filter((k) => String(old?.[k] ?? "") !== String(next[k]));
    const { count: billsChanged, moved } = old && !stop
      ? applyPlanAmount(next, bills, req.user, now, changed.includes("amount"))
      : { count: 0, moved: [] };
    if (old && !stop && old.active && !changed.length && !billsChanged) return successResponse(res, "No changes to update", { landownerPlan: planView(old), billsCreated: 0 }, 200);
    // the setup has no approval, so who changed what (old → new) is kept
    if (!old || stop || !old.active || changed.length) plan.history = [
      ...(old?.history || []),
      {
        action: stop ? "Stopped" : !old ? "Created" : old.active ? "Changed" : "Restarted",
        by,
        at: now,
        remark: reason, // of a stop
        changes: old ? changed.map((k) => `${k}: ${old[k] || "-"} → ${next[k] || "-"}`) : [],
      },
    ];
    doc.landownerPlan = plan;
    if (typeof doc.markModified === "function") doc.markModified("landownerPlan");
    if (billsChanged) {
      doc.bills = bills;
      if (typeof doc.markModified === "function") doc.markModified("bills");
    }
    doc.updatedBy = by;
    doc.updatedAt = now;
    await doc.save();
    moved.forEach((bill) => notifyEbChat("bill", { line: doc, bill })); // its new approver
    // the bills of the periods that have already started are added now, not at night
    const billsCreated = stop ? 0 : await createDueBills({ _id: doc._id, landownerPlan: plan, bills });
    const count = (n) => `${n} bill${n > 1 ? "s" : ""}`;
    const message = stop
      ? "Landowner payment stopped"
      : ["Landowner payment saved", billsCreated && `${count(billsCreated)} created`, billsChanged && `amount changed in ${count(billsChanged)}`].filter(Boolean).join(" — ");
    return successResponse(res, message, { landownerPlan: planView(plan), billsCreated, billsChanged }, 200);
  } catch (error) {
    return fail(res, error);
  }
};

// ── 18 — landowners of the site ──────────────────────────────
const listLandownerOptions = async (req, res) => {
  try {
    requireExecutive(req);
    const doc = await findLine(req.body);
    const media = await MediaOnboarding.findById(doc.mediaId).select("landOwners").lean();
    const owners = media?.landOwners || [];
    const masters = await LandOwnerMaster.find({ _id: { $in: owners.map((o) => o.landOwnerMasterId).filter(Boolean) } })
      .select("name phone bankName ifsc accountNumber bankAccounts")
      .lean();
    const byId = new Map(masters.map((m) => [String(m._id), m]));
    const list = owners.map((o) => {
      const master = byId.get(String(o.landOwnerMasterId)) || {};
      // the account this site pays to, else the bank typed on the site, else the landowner's primary account
      const picked = o.bankAccountId && (master.bankAccounts || []).find((a) => String(a._id) === String(o.bankAccountId));
      const bank = picked || (o.accountNumber ? o : master);
      return {
        landOwnerName: o.name || master.name || "",
        phone: o.phone || master.phone || "",
        bankName: bank.bankName || "",
        accountNumber: bank.accountNumber || "",
        ifsc: bank.ifsc || "",
      };
    });
    return successResponse(res, "Landowners fetched successfully", { list: list.filter((o) => o.landOwnerName) }, 200);
  } catch (error) {
    return fail(res, error);
  }
};

// ── 19 — Rental Executive approval / skip ────────────────────
const reviewLandownerBill = async (req, res) => {
  try {
    requireExecutive(req);
    const body = req.body || {};
    const user = req.user;
    if (!isId(body.ebBillId)) throw badRequest("ebBillId is required");
    if (![1, 2].includes(Number(body.action))) throw badRequest("action must be 1 (approve) or 2 (skip)");
    const doc = await EbMaster.findOne({ "bills._id": body.ebBillId });
    if (!doc) throw notFound("EB bill not found");
    const bills = doc.bills.map(plain);
    const bill = bills.find((b) => String(b._id) === String(body.ebBillId));
    if (!E.isLandownerBill(bill)) throw badRequest("This is not a landowner bill");
    if (![E.EXECUTIVE_PENDING, "Rejected"].includes(bill.status)) throw badRequest(`Bill is already ${bill.status === "Pending" ? "sent for approval" : bill.status.toLowerCase()}`);
    const now = nowIST();
    const remark = H.readText(body, "remark") || "";
    let message;

    if (Number(body.action) === 2) {
      if (!remark) throw badRequest("Enter the reason to skip this bill");
      bill.status = E.SKIPPED;
      bill.remark = remark;
      bill.approvalSteps = [{ ...step(E.RENTAL_EXECUTIVE_ROLE), status: "Skipped", by: user?.userName || "", byUserId: userIdOf(user), at: now, remark }];
      message = "Bill skipped — nothing will be paid for this period";
    } else {
      const amount = isSent(body.amount) ? E.readPositive(body.amount, "Amount") : bill.amount;
      if (amount !== bill.amount && !remark) throw badRequest("Enter the reason for the amount change");
      const changedFields = amount === bill.amount ? [] : ["amount"];
      if (changedFields.length) changeAmount(bill, amount, user?.userName || "", now, remark);
      if (remark) bill.remark = remark;
      if (doc.landownerPlan) bill.landowner = payeeOf(doc.landownerPlan); // bank details corrected after the bill was created
      bill.approvalRole = E.billApprovalRole(amount);
      if (bill.status === "Rejected") {
        E.resubmit(bill, user, now, remark, changedFields, bill.approvalRole);
      } else {
        bill.status = "Pending";
        bill.approvalSteps = E.submitSteps(user, now, bill.approvalRole);
        bill.approvalHistory = [...(bill.approvalHistory || []), H.historyEntry(1, user, now, remark, changedFields)];
      }
      bill.approvalSteps[0].remark = remark;
      message = `Landowner EB payment sent to ${E.ROLE_NAMES[bill.approvalRole]} for approval`;
    }
    bill.updatedBy = user?.userName || "";
    bill.updatedAt = now;
    doc.bills = bills;
    if (typeof doc.markModified === "function") doc.markModified("bills");
    doc.updatedBy = user?.userName || "";
    doc.updatedAt = now;
    await doc.save();
    if (bill.status === "Pending") notifyEbChat("bill", { line: doc, bill, resubmitted: bill.resubmitCount > 0 });
    return successResponse(res, message, toBillResponse(bill, doc), 200);
  } catch (error) {
    return fail(res, error);
  }
};

module.exports = { saveLandownerPlan, listLandownerOptions, reviewLandownerBill, generateLandownerBills, duePeriods, clock };
