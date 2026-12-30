// Landowner EB payment: setup → bill by the daily job → Rental Executive → Rental Manager / CMD → mail payload. No DB.
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
delete process.env.RENTAL_EXECUTIVE_URL;
delete process.env.CMD_URL;
delete process.env.RENTAL_MANAGER_URL;
process.env.MAIL_MODE = "development"; // never a real mail
const EbMaster = require("../models/Admin/EbMasterSchema/EbMasterSchema");
const MediaOnboarding = require("../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema");
const LandOwnerMaster = require("../models/Admin/LandOwnerMasterSchema/LandOwnerMasterSchema");
const L = require("../controllers/Admin/EbMasterController/EbLandownerController");
const C = require("../controllers/Admin/EbMasterController/EbMasterController");
const V = require("../controllers/Admin/EbMasterController/EbMasterViewController");
const X = require("../controllers/Admin/EbMasterController/EbExcelController");
const { ebChatText } = require("../controllers/Admin/EbMasterController/ebChat");
const { buildEbBillMailPayload } = require("../controllers/Admin/EbMasterController/ebBillMail");
const { startEbLandownerBillCron } = require("../utils/ebLandownerBillCron");

const EXEC = { userType: 1, userName: "Ramesh" };
const RM = { userType: 2, userName: "Manager" };
const CMD = { userType: 3, userName: "Boss" };
const oid = () => new mongoose.Types.ObjectId();
const at = (s) => { L.clock.now = () => new Date(s); };
const day = (d) => new Date(d).toISOString().slice(0, 10);
const periods = (bills) => bills.map((b) => `${day(b.billFromDate)}..${day(b.billToDate)}`);

let line; // a real (validated) mongoose document; nothing is saved
const newLine = () => {
  line = new EbMaster({ entryType: 2, mediaId: oid(), mediaName: "Site A", faces: [{ mediaDetailId: oid(), mediaCode: "A1", mediaName: "Site A" }], lineStatus: "Active", connection: { serviceConnectionNumber: "05057015177" } });
  line.save = async () => { await line.validate(); return line; };
};
const q = (v) => ({ select() { return this; }, lean: async () => (v && v.toObject ? v.toObject() : v) });
const withDb = async (fn, extra = []) => {
  const stubs = [
    [EbMaster, "findById", async () => line],
    [EbMaster, "findOne", async (f) => (line.bills.some((b) => String(b._id) === String(f["bills._id"])) ? line : null)],
    [EbMaster, "find", () => q([line.toObject()])],
    // the atomic write of the job: refuses a period that already has a bill
    [EbMaster, "updateOne", async (f, u) => {
      const e = f.bills.$not.$elemMatch;
      if (line.bills.some((b) => b.billFromDate <= e.billFromDate.$lte && b.billToDate >= e.billToDate.$gte)) return { modifiedCount: 0 };
      line.bills.push(u.$push.bills);
      await line.validate();
      return { modifiedCount: 1 };
    }],
    [MediaOnboarding, "find", () => q([])],
    ...extra,
  ];
  const saved = stubs.map(([o, k]) => [o, k, o[k]]);
  stubs.forEach(([o, k, v]) => { o[k] = v; });
  try { return await fn(); } finally { saved.forEach(([o, k, v]) => { o[k] = v; }); }
};
const call = async (fn, body, user = EXEC, extra) => {
  const res = { status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await withDb(() => fn({ body, user, files: [] }, res), extra);
  return res;
};
const ok = (r) => { assert.strictEqual(r.code, 200, JSON.stringify(r.body)); return r.body.data; };
const bad = (r, code, rx) => { assert.strictEqual(r.code, code, JSON.stringify(r.body)); assert.match(r.body.message, rx); };
// last bill = the day before the start month, unless given (then the start month comes from it)
const setup = ({ startMonth = "2026-12", ...o } = {}) => ({
  ...(o.lastBillDate === undefined ? { startMonth, lastBillDate: new Date(Date.parse(`${startMonth}-01`) - 864e5).toISOString().slice(0, 10) } : {}),
  ebConnectionId: String(line._id), landOwnerName: "Kumar", phone: "9876543210", bankName: "SBI", accountNumber: "123", ifsc: "sbin0001234", amount: 3000, cycleMonths: 1, ...o,
});

test("L1 setup: the running period's bill is made at once; monthly bill of December is 1–31 Dec", async () => {
  newLine();
  at("2026-12-29T06:00:00Z");
  bad(await call(L.saveLandownerPlan, setup(), RM), 403, /Only Rental Executive/);
  bad(await call(L.saveLandownerPlan, setup({ amount: 0 })), 400, /Amount must be greater than 0/);
  bad(await call(L.saveLandownerPlan, setup({ ifsc: "" })), 400, /bank name, account number and IFSC/);
  bad(await call(L.saveLandownerPlan, setup({ cycleMonths: 3 })), 400, /cycleMonths/);
  bad(await call(L.saveLandownerPlan, setup({ startMonth: "2024-11" })), 400, /more than 24 months ago/);
  const d = ok(await call(L.saveLandownerPlan, setup()));
  assert.strictEqual(d.billsCreated, 1);
  assert.strictEqual(d.landownerPlan.ifsc, "SBIN0001234");
  const b = line.bills[0];
  assert.deepStrictEqual(periods(line.bills), ["2026-12-01..2026-12-31"]);
  assert.deepStrictEqual([b.status, b.approvalRole, b.amount, b.landowner.name, b.billDays], ["Executive Pending", 2, 3000, "Kumar", 31]);
  // nothing changed → nothing written; a changed amount is in the history, and in the bill that waits for the executive
  assert.match((await call(L.saveLandownerPlan, setup())).body.message, /No changes/);
  ok(await call(L.saveLandownerPlan, setup({ amount: 3500 })));
  assert.strictEqual(line.bills[0].amount, 3500);
  assert.deepStrictEqual(line.landownerPlan.history.map((h) => [h.action, [...h.changes]]), [["Created", []], ["Changed", ["amount: 3000 → 3500"]]]);
});

test("L2 daily job: 1st of the month IST, once per period, makes up missed months; stop / 2 months", async () => {
  newLine();
  at("2026-12-29T06:00:00Z");
  ok(await call(L.saveLandownerPlan, setup()));
  const run = () => withDb(L.generateLandownerBills);
  assert.strictEqual((await run()).created, 0);
  at("2026-12-31T18:29:00Z"); // 31 Dec 23:59 IST
  assert.strictEqual((await run()).created, 0);
  at("2026-12-31T18:55:00Z"); // 1 Jan 00:25 IST
  assert.strictEqual((await run()).created, 1);
  assert.strictEqual((await run()).created, 0);
  at("2027-03-10T06:00:00Z"); // server down in February
  assert.strictEqual((await run()).created, 2);
  assert.deepStrictEqual(periods(line.bills), ["2026-12-01..2026-12-31", "2027-01-01..2027-01-31", "2027-02-01..2027-02-28", "2027-03-01..2027-03-31"]);
  bad(await call(L.saveLandownerPlan, { ebConnectionId: String(line._id), active: 0 }), 400, /reason to stop/);
  // stopped: no more bills; restart from June does not bill the gap
  ok(await call(L.saveLandownerPlan, { ebConnectionId: String(line._id), active: 0, reason: "Agreement over" }));
  const stopped = line.landownerPlan.history.at(-1);
  assert.deepStrictEqual([stopped.action, stopped.by, stopped.remark, !!stopped.at], ["Stopped", "Ramesh", "Agreement over", true]);
  bad(await call(L.saveLandownerPlan, { ebConnectionId: String(line._id), active: 0, reason: "x" }), 400, /already stopped/);
  at("2027-06-02T06:00:00Z");
  assert.deepStrictEqual(L.duePeriods(line.landownerPlan.toObject(), line.bills), []);
  ok(await call(L.saveLandownerPlan, setup({ startMonth: "2027-06" })));
  assert.strictEqual(periods(line.bills).at(-1), "2027-06-01..2027-06-30");

  newLine();
  at("2026-12-29T06:00:00Z");
  ok(await call(L.saveLandownerPlan, setup({ cycleMonths: 2, startMonth: "2026-11", amount: 6000 })));
  assert.deepStrictEqual(periods(line.bills), ["2026-11-01..2026-12-31"]);
  at("2027-02-10T06:00:00Z");
  assert.strictEqual((await run()).created, 1); // nothing in the second month
  assert.strictEqual(periods(line.bills).at(-1), "2027-01-01..2027-02-28");
});

test("L7 last bill date: bills start the month after it, past months included; existing bills are never doubled", async () => {
  newLine();
  at("2026-12-29T06:00:00Z");
  for (const [v, rx] of [["", /Last bill date is required/], ["12.09.2026", /YYYY-MM-DD/], ["2026-02-30", /YYYY-MM-DD/], ["2026-12-30", /future/], ["2024-01-05", /24 months/]]) {
    bad(await call(L.saveLandownerPlan, setup({ lastBillDate: v })), 400, rx);
  }
  bad(await call(L.saveLandownerPlan, { ...setup({ lastBillDate: "2026-09-12" }), startMonth: "2026-09" }), 400, /after the month of the last bill/);
  // a later start month can be picked
  ok(await call(L.saveLandownerPlan, { ...setup({ lastBillDate: "2026-09-12" }), startMonth: "2026-12" }));
  assert.deepStrictEqual(periods(line.bills), ["2026-12-01..2026-12-31"]);
  newLine();
  // December is already billed → only the missing months are added
  ok(await call(L.saveLandownerPlan, setup()));
  const r = await call(L.saveLandownerPlan, setup({ lastBillDate: "2026-09-12" }));
  assert.match(r.body.message, /2 bills created/);
  assert.strictEqual(ok(r).landownerPlan.startMonth, "2026-10");
  assert.deepStrictEqual(periods(line.bills).sort(), ["2026-10-01..2026-10-31", "2026-11-01..2026-11-30", "2026-12-01..2026-12-31"]);
  assert.strictEqual((await withDb(L.generateLandownerBills)).created, 0);

  newLine();
  assert.strictEqual(ok(await call(L.saveLandownerPlan, setup({ lastBillDate: "2026-09-12" }))).billsCreated, 3);
  newLine(); // 2 months: Oct–Nov, Dec–Jan
  ok(await call(L.saveLandownerPlan, setup({ lastBillDate: "2026-09-12", cycleMonths: 2 })));
  assert.deepStrictEqual(periods(line.bills), ["2026-10-01..2026-11-30", "2026-12-01..2027-01-31"]);
  newLine(); // paid this month: next bill in January
  assert.strictEqual(ok(await call(L.saveLandownerPlan, setup({ lastBillDate: "2026-12-12" }))).billsCreated, 0);
});

test("L8 a month with a TNPDCL bill gets no landowner bill (setup and daily job)", async () => {
  const tnpdcl = (from, to) => line.bills.push({ billFromDate: new Date(from), billToDate: new Date(to), amount: 900, approvalRole: 2, status: "Approved" });
  at("2026-12-29T06:00:00Z");
  newLine();
  tnpdcl("2026-11-05", "2026-11-28");
  ok(await call(L.saveLandownerPlan, setup({ lastBillDate: "2026-09-12" })));
  assert.deepStrictEqual(periods(line.bills.filter((b) => b.billType === "landowner")), ["2026-10-01..2026-10-31", "2026-12-01..2026-12-31"]);
  tnpdcl("2027-01-01", "2027-01-31");
  at("2027-02-01T06:00:00Z");
  assert.strictEqual((await withDb(L.generateLandownerBills)).created, 1);
  assert.strictEqual(periods(line.bills).at(-1), "2027-02-01..2027-02-28");
  at("2026-12-29T06:00:00Z");
  newLine(); // 2 months: October is billed → Nov–Dec
  tnpdcl("2026-10-01", "2026-10-31");
  ok(await call(L.saveLandownerPlan, setup({ lastBillDate: "2026-09-12", cycleMonths: 2 })));
  assert.deepStrictEqual(periods(line.bills).slice(1), ["2026-11-01..2026-12-31"]);
  // the write itself refuses it too: the TNPDCL bill was added after the job read the line
  newLine();
  const stale = line.toObject();
  stale.landownerPlan = { ...setup(), active: true };
  tnpdcl("2026-12-01", "2026-12-20");
  assert.strictEqual((await withDb(L.generateLandownerBills, [[EbMaster, "find", () => q([stale])]])).created, 0);
});

test("L9 mail: last bill month and current bill month", async () => {
  at("2026-12-29T06:00:00Z");
  const months = (i) => {
    const { lastBillMonth, currentBillMonth } = buildEbBillMailPayload({ line, bill: line.bills[i] }).data;
    return [lastBillMonth, currentBillMonth];
  };
  newLine();
  ok(await call(L.saveLandownerPlan, setup({ lastBillDate: "2026-09-12" })));
  assert.deepStrictEqual([months(0), months(1)], [["Sep 2026", "Oct 2026"], ["Oct 2026", "Nov 2026"]]);
  line.bills[1].status = "Skipped"; // November was not paid
  assert.deepStrictEqual(months(2), ["Oct 2026", "Dec 2026"]);
  newLine();
  ok(await call(L.saveLandownerPlan, setup({ lastBillDate: "2026-09-12", cycleMonths: 2 })));
  assert.deepStrictEqual(months(1), ["Nov 2026", "Dec 2026 - Jan 2027"]);
});

test("L10 amount change in the setup: every bill without the final approval; who / when is kept", async () => {
  newLine();
  at("2026-12-29T06:00:00Z");
  const s = (o) => setup({ lastBillDate: "2026-07-12", ...o }); // Aug (approved), Sep, Oct, Nov, Dec
  ok(await call(L.saveLandownerPlan, s()));
  const august = line.bills[0];
  const review = (i, body) => call(L.reviewLandownerBill, { ebBillId: String(line.bills[i]._id), ...body });
  ok(await review(0, { action: 1 }));
  ok(await call(C.approveEbBill, { ebBillId: String(august._id), action: 1 }, RM));
  line.bills.push(line.bills.shift()); // approved: last, the others keep their places
  ok(await review(0, { action: 1 }));
  ok(await review(1, { action: 2, remark: "vacant" }));
  ok(await review(2, { action: 1 }));
  ok(await call(C.approveEbBill, { ebBillId: String(line.bills[2]._id), action: 2, remark: "wrong amount" }, RM));
  const r = await call(L.saveLandownerPlan, s({ amount: 6000 }));
  assert.strictEqual(ok(r).billsChanged, 3);
  assert.match(r.body.message, /amount changed in 3 bills/);
  assert.deepStrictEqual(line.bills.map((b) => [b.status, b.amount, b.approvalRole]), [["Pending", 6000, 3], ["Skipped", 3000, 2], ["Rejected", 6000, 2], ["Executive Pending", 6000, 3], ["Approved", 3000, 2]]);
  // already sent: the executive's approval stays, the CMD (5000 or more) decides now
  assert.deepStrictEqual(line.bills[0].approvalSteps.map((x) => [x.role, x.status]), [[1, "Approved"], [3, "Pending"]]);
  assert.deepStrictEqual(line.bills[0].amountChanges.map((c) => [c.from, c.to]), [[3000, 6000]]);
  // changed again on the bill itself
  const d = ok(await review(3, { action: 1, amount: 5500, remark: "Extra light" }));
  assert.deepStrictEqual(d.amountChanges.map((c) => [c.from, c.to, c.by, c.remark, !!c.at]), [[3000, 6000, "Ramesh", "Changed in the setup", true], [6000, 5500, "Ramesh", "Extra light", true]]);
  assert.deepStrictEqual(ok(await review(2, { action: 1 })).approvalRole, 3);
  // a bill left on an older setup amount gets it on the next save; an amount changed by hand (5500) stays
  Object.assign(line.bills[0], { amount: 3000, planAmount: 3000, approvalRole: 2 });
  assert.strictEqual(ok(await call(L.saveLandownerPlan, s({ amount: 6000 }))).billsChanged, 1);
  assert.deepStrictEqual([line.bills[0].amount, line.bills[0].approvalRole, line.bills[3].amount], [6000, 3, 5500]);
  assert.match((await call(L.saveLandownerPlan, s({ amount: 6000 }))).body.message, /No changes/);
  bad(await call(C.approveEbBill, { ebBillId: String(line.bills[0]._id), action: 1 }, RM), 403, /approved by CMD/);
  // the amount for 2 months does not go into a waiting bill of 1 month
  newLine();
  ok(await call(L.saveLandownerPlan, setup()));
  assert.strictEqual(ok(await call(L.saveLandownerPlan, setup({ cycleMonths: 2, amount: 6000 }))).billsChanged, 0);
  assert.strictEqual(line.bills[0].amount, 3000);
});

test("L11 bill list: status filter Skipped for the executive; the approvers never get skipped / waiting bills", async () => {
  newLine();
  at("2026-12-29T06:00:00Z");
  ok(await call(L.saveLandownerPlan, setup({ lastBillDate: "2026-10-12" }))); // Nov, Dec
  ok(await call(L.reviewLandownerBill, { ebBillId: String(line.bills[0]._id), action: 2, remark: "vacant" }));
  const list = async (body, user) => ok(await call(V.listEbBills, body, user));
  const d = await list({ status: "Skipped", groupBy: "line" });
  assert.deepStrictEqual([d.list.length, d.list[0].status, d.summary.skipped, d.summary.totalAmount], [1, "Skipped", 1, 0]);
  const all = (await list({})).summary;
  assert.deepStrictEqual([all.totalBills, all.skipped, all.executivePending, all.totalAmount], [2, 1, 1, 3000]);
  assert.strictEqual((await list({ status: "Skipped" }, RM)).list.length, 0);
  assert.strictEqual((await list({}, CMD)).list.length, 0);
});

test("L3 approval: Executive first, then Rental Manager / CMD by the final amount; reject comes back; skip", async () => {
  newLine();
  at("2026-12-29T06:00:00Z");
  ok(await call(L.saveLandownerPlan, setup()));
  const id = String(line.bills[0]._id);
  const list = async (user, body = {}) => ok(await call(V.listEbBills, body, user));
  // the approvers neither see nor approve it before the Rental Executive
  assert.strictEqual((await list(RM)).list.length, 0);
  assert.strictEqual((await list(EXEC)).summary.executivePending, 1);
  bad(await call(C.approveEbBill, { ebBillId: id, action: 1 }, RM), 400, /not pending/);
  bad(await call(C.saveEbBill, { ebBillId: id, amount: 1 }), 400, /Landowner bill/);
  bad(await call(L.reviewLandownerBill, { ebBillId: id, action: 1 }, RM), 403, /Only Rental Executive/);
  bad(await call(L.reviewLandownerBill, { ebBillId: id, action: 1, amount: 5000 }), 400, /reason for the amount change/);
  bad(await call(L.reviewLandownerBill, { ebBillId: id, action: 2 }), 400, /reason to skip/);
  // 5000 → CMD
  let d = ok(await call(L.reviewLandownerBill, { ebBillId: id, action: 1, amount: 5000, remark: "Extra light" }));
  assert.deepStrictEqual([d.status, d.approvalRole, d.planAmount, d.amount], ["Pending", 3, 3000, 5000]);
  bad(await call(L.reviewLandownerBill, { ebBillId: id, action: 1 }), 400, /already sent for approval/);
  bad(await call(C.approveEbBill, { ebBillId: id, action: 1 }, RM), 403, /approved by CMD/);
  ok(await call(C.approveEbBill, { ebBillId: id, action: 2, remark: "Too much" }, CMD));
  // back to 3000 → Rental Manager
  d = ok(await call(L.reviewLandownerBill, { ebBillId: id, action: 1, amount: 3000, remark: "Corrected" }));
  assert.deepStrictEqual([d.status, d.approvalRole, d.resubmitCount], ["Pending", 2, 1]);
  assert.strictEqual((await list(RM, { status: "Pending", billType: "landowner" })).list.length, 1);
  assert.strictEqual((await list(RM, { billType: "tnpdcl" })).list.length, 0);
  assert.match(ebChatText("bill", { line, bill: line.bills[0], resubmitted: true }), /Landowner EB Payment[\s\S]*Paid To: Kumar/);
  const r = await call(C.approveEbBill, { ebBillId: id, action: 1 }, RM);
  d = ok(r);
  assert.strictEqual(r.body.message, "Landowner EB payment approved");
  assert.deepStrictEqual([d.status, d.mailSent, d.mail.mailtype], ["Approved", false, "eblandownerpayment"]);
  const mail = buildEbBillMailPayload({ line, bill: line.bills[0] });
  assert.strictEqual(mail.mailtype, "eblandownerpayment");
  assert.deepStrictEqual(mail.data.landowner, { name: "Kumar", phone: "9876543210", bankName: "SBI", accountNumber: "123", ifsc: "SBIN0001234" });
  assert.deepStrictEqual([mail.data.approvedByName, mail.data.executiveName], ["Manager", "Ramesh"]);
  bad(await call(L.reviewLandownerBill, { ebBillId: id, action: 2, remark: "x" }), 400, /already approved/);

  // skipped: closed, not paid, not made again
  at("2026-12-31T19:00:00Z");
  await withDb(L.generateLandownerBills);
  const jan = String(line.bills[1]._id);
  d = ok(await call(L.reviewLandownerBill, { ebBillId: jan, action: 2, remark: "Site closed" }));
  assert.strictEqual(d.status, "Skipped");
  assert.strictEqual((await withDb(L.generateLandownerBills)).created, 0);
  assert.strictEqual((await list(EXEC)).summary.totalAmount, 3000);
  assert.deepStrictEqual(X.buildEbExcelRows([line.toObject()]).bills.map((x) => [x[1], x[10], x[17], x[18].split("\n")[0]]), [["December 2026", 3000, "Landowner", "Kumar"]]);
});

test("L4 a TNPDCL bill cannot be added for a period the landowner is paid for; 2 month bill counts in its first month", async () => {
  newLine();
  at("2026-12-29T06:00:00Z");
  C.billClock.now = () => new Date("2026-12-29T06:00:00Z");
  ok(await call(L.saveLandownerPlan, setup({ cycleMonths: 2, startMonth: "2026-11" })));
  const typed = { ebConnectionId: String(line._id), billFromDate: "2026-12-01", billToDate: "2026-12-20", units: 1, amount: 1 };
  bad(await call(C.saveEbBill, typed), 400, /cannot be added by hand/);
  assert.match(C.toEbResponse(line).nextAction, /created automatically/);
  // stopped: still no bill by hand
  ok(await call(L.saveLandownerPlan, { ebConnectionId: String(line._id), active: 0, reason: "Agreement over" }));
  bad(await call(C.saveEbBill, typed), 400, /cannot be added by hand/);
  assert.match(C.toEbResponse(line).nextAction, /is stopped/);
  assert.strictEqual(ok(await call(V.listEbBills, { fromMonth: "2026-11", toMonth: "2026-11" })).list.length, 1);
  C.billClock.now = () => new Date();
});

test("L5 landowners of the site: the account picked for the site, else the site's own bank", async () => {
  newLine();
  const m = oid();
  const acc = oid();
  const site = { landOwners: [{ landOwnerMasterId: m, bankAccountId: acc, name: "Kumar", phone: "1", accountNumber: "old" }, { name: "Ravi", bankName: "IOB", accountNumber: "9", ifsc: "I" }] };
  const d = ok(await call(L.listLandownerOptions, { ebConnectionId: String(line._id) }, EXEC, [
    [MediaOnboarding, "findById", () => q(site)],
    [LandOwnerMaster, "find", () => q([{ _id: m, bankAccounts: [{ _id: acc, bankName: "SBI", accountNumber: "77", ifsc: "S" }] }])],
  ]));
  assert.deepStrictEqual(d.list.map((o) => [o.landOwnerName, o.bankName, o.accountNumber]), [["Kumar", "SBI", "77"], ["Ravi", "IOB", "9"]]);
});

test("L6 cron: 00:25 IST daily; off by env or with the startup maintenance; an error does not escape", async () => {
  const jobs = [];
  const cron = { schedule: (expr, fn, opt) => { jobs.push({ expr, fn, opt }); return true; } };
  assert.strictEqual(startEbLandownerBillCron(cron, { skipMaintenance: true, env: {} }), null);
  assert.strictEqual(startEbLandownerBillCron(cron, { env: { EB_LANDOWNER_CRON_ENABLED: "false" } }), null);
  startEbLandownerBillCron(cron, { env: {}, generate: async () => { throw new Error("db down"); } });
  assert.deepStrictEqual([jobs.length, jobs[0].expr, jobs[0].opt.timezone], [1, "25 0 * * *", "Asia/Kolkata"]);
  await jobs[0].fn();
});
