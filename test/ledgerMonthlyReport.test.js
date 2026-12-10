// ✅ NEW — Approved Bills Report (bills CMD-approved in a month = Dashboard "Approved" card, row by row):
// rows from DashboardExtras.computeRental(onApprovedRow), grouping, Excel, mail payload, cron.
const test = require("node:test");
const assert = require("node:assert/strict");
const XLSX = require("xlsx-js-style");
const R = require("../utils/ledgerMonthlyReport");
const M = require("../utils/ledgerMonthlyReportMail");
const X = require("../controllers/Admin/DashboardController/DashboardExtras");

const NOV = R.parseMonthYear("11-2026");
const D = (s) => new Date(`${s}T00:00:00.000Z`);

const media = {
  _id: "S1",
  siteCode: "ADN001",
  mediaDetails: [
    { _id: "F1", mediaCode: "CHN-001-A", mediaName: "Anna Nagar A", mediaType: "Hoarding", state: "TN", city: "Chennai", district: "Chennai", status: 1 },
    { _id: "F2", mediaCode: "CHN-001-B", mediaName: "Anna Nagar B", mediaType: "Hoarding", state: "TN", city: "Chennai", district: "Chennai", status: 1 },
  ],
  landOwners: [{ _id: "O1", name: "Ravi" }],
};
const nov = { dueMonth: "November 2026", adinn_ooh_bills: "BILL-NOV", approvalStatus: 3, approvalSteps: [{ role: 3, status: 2, approvedAt: D("2026-11-20") }] };
const oct = { dueMonth: "October 2026", adinn_ooh_bills: "BILL-OCT", approvalStatus: 3, approvalSteps: [{ role: 3, status: 2, approvedAt: D("2026-11-04") }] };
const adv = { type: "advance", dueMonth: "December 2026", approvalStatus: 3, ownerApprovalDate: D("2026-11-25"), owners: [{ name: "Ravi" }], netPayable: 3000, gstAmount: 540 };

// what computeRental reports through onApprovedRow (face-level Bill rows + an Advance bill)
const dashboardStub = {
  parseFilters: (body) => ({ range: { month: body.month }, filters: { status: "all" } }),
  computeRental: (docs, range, filters, opts) => {
    assert.equal(range.month, "11-2026");
    assert.equal(docs.length, 1); // inactive site left out, as on the Dashboard
    opts.onApprovedRow({ kind: "bill", media, face: media.mediaDetails[1], entry: nov, amount: 5000, gst: 900, billMonth: "November 2026" });
    opts.onApprovedRow({ kind: "bill", media, face: media.mediaDetails[0], entry: nov, amount: 5000, gst: 900, billMonth: "November 2026" });
    opts.onApprovedRow({ kind: "bill", media, face: media.mediaDetails[0], entry: oct, amount: 4000, billMonth: "October 2026" });
    opts.onApprovedRow({ kind: "advance", media, bill: adv, amount: 3540, gst: 540, billMonth: "December 2026" });
  },
};
const deps = { dashboard: dashboardStub, freezeHeaderInXlsxBuffer: (b) => b, docs: [media, { _id: "S2", mediaDetails: [{ _id: "x", status: 0 }] }] };

test("AB1 rows + groups: card-tooltip order (Bill by month, then Advance), face columns, CMD approval date", () => {
  const rows = R.collectApprovedBills(deps.docs, NOV, deps);
  const groups = R.groupRows(rows);
  // ✅ CHANGED — one row per bill: November's bill of both sites → one row, codes comma separated, amounts added
  assert.deepEqual(groups.map((g) => [g.label, g.rows.length]), [["Bill – October 2026", 1], ["Bill – November 2026", 1], ["Advance – December 2026", 1]]);
  const n = groups[1].rows[0];
  assert.deepEqual([n.mediaCode, n.mediaName, n.mediaType, n.state, n.gst, n.amount, n.ownerList.length], ["CHN-001-A, CHN-001-B", "Anna Nagar A, Anna Nagar B", "Hoarding, Hoarding", "TN", 1800, 10000, 1]);
  const a = groups[2].rows[0];
  assert.deepEqual([a.billType, a.mediaCode, a.landowners, a.amount], ["Advance", "CHN-001-A, CHN-001-B", "Ravi", 3540]); // site-level bill → every active face
  assert.equal(groups[0].rows[0].cmdApprovedOn.toISOString().slice(0, 10), "2026-11-04");
  assert.equal(groups[0].rows[0].billNo, "BILL-OCT");
});

test("AB2 workbook: one \"Approved Bills\" sheet, group totals, grand total = card total", async () => {
  const rep = await R.generateApprovedBillsReport({ monthKey: NOV }, deps);
  const wb = XLSX.read(rep.buffer, { type: "buffer" });
  assert.deepEqual(wb.SheetNames, ["Approved Bills"]);
  const rows = XLSX.utils.sheet_to_json(wb.Sheets["Approved Bills"], { header: 1, defval: "" });
  assert.match(rows[1][0], /01-Nov-2026 to 30-Nov-2026/); // ✅ CHANGED — short month in words
  // ✅ CHANGED — no Month / Bill No columns; GST Amount before the Approved Amount
  assert.deepEqual(rows[3], ["S.No", "Media Code", "Media Name", "Media Type", "State", "City", "District / Town", "Total Landowners", "Landowner Name", "Bill Type", "Bill Month", "CMD Approved On", "GST Amount (₹)", "Approved Amount (₹)"]);
  const first = rows.find((r) => r[1] === "CHN-001-A" && r[10] === "October 2026");
  assert.deepEqual([first[0], first[7], first[8], first[11], first[12], first[13]], [1, 1, "Ravi", "04-Nov-2026", 0, 4000]);
  const adv1 = rows.find((r) => r[9] === "Advance");
  assert.deepEqual([adv1[1], adv1[3], adv1[12], adv1[13]], ["CHN-001-A, CHN-001-B", "Hoarding, Hoarding", 540, 3540]); // several sites → comma separated
  const novRow = rows.find((r) => r[10] === "November 2026");
  assert.deepEqual([novRow[1], novRow[12], novRow[13]], ["CHN-001-A, CHN-001-B", 1800, 10000]); // one row for the bill of both sites
  const novTotal = rows.find((r) => r[0] === "BILL – NOVEMBER 2026 TOTAL");
  assert.deepEqual([novTotal[11], novTotal[12], novTotal[13]], ["1 bill(s)", 1800, 10000]);
  assert.deepEqual(rows.filter((r) => String(r[0]).startsWith("🗓️")).map((r) => r[0]), ["🗓️ BILL – OCTOBER 2026", "🗓️ BILL – NOVEMBER 2026", "🗓️ ADVANCE – DECEMBER 2026"]);
  const grand = rows.find((r) => String(r[0]).startsWith("GRAND TOTAL"));
  assert.deepEqual([grand[11], grand[12], grand[13]], ["3 bill(s)", 2340, 17540]); // ✅ + GST total; one row per bill
  assert.equal(rep.fileName, "Approved_Bills_November_2026.xlsx");
  assert.deepEqual(rep.summary.total, { bills: 3, sites: 2, amount: 17540 });
  assert.deepEqual(rep.summary.groups.map((g) => [g.label, g.amount]), [["Bill – October 2026", 4000], ["Bill – November 2026", 10000], ["Advance – December 2026", 3540]]);
});

test("AB3 mail: previous month, to / cc from .env, groups + total, Excel as base64; skipped outside production", async () => {
  const env = { LEDGER_REPORT_TO_EMAIL: "a@x.com, b@x.com", LEDGER_REPORT_CC_EMAIL: "c@x.com,a@x.com", MAIL_MODE: "production" };
  const posts = [];
  const r = await M.sendLedgerMonthlyReport({ env, now: D("2026-12-05"), deps: { ...deps, post: async (url, body) => { posts.push(body); return { data: { status: "success" } }; } } });
  assert.equal(r.sent, true);
  assert.equal(r.period, "November 2026");
  const body = posts[0];
  assert.equal(body.mailtype, "ledgermonthlyreport");
  assert.deepEqual(body.to, ["a@x.com", "b@x.com"]);
  assert.deepEqual(body.cc, ["c@x.com"]);
  assert.equal(body.data.reportMonth, "November 2026");
  assert.deepEqual(body.data.total, { bills: 3, sites: 2, amount: 17540 });
  assert.equal(body.data.groups.length, 3);
  assert.ok(XLSX.read(Buffer.from(body.attachment.content, "base64"), { type: "buffer" }).SheetNames.includes("Approved Bills"));

  const dev = await M.sendLedgerMonthlyReport({ env: { ...env, MAIL_MODE: "development" }, now: D("2026-12-05"), deps: { ...deps, post: async () => assert.fail("no post") } });
  assert.equal(dev.sent, false);
  const none = await M.sendLedgerMonthlyReport({ env: {}, now: D("2026-12-05"), deps });
  assert.match(none.message, /LEDGER_REPORT_TO_EMAIL not set/);
});

test("AB4 cron: 1st 09:00 IST by default, can be turned off", () => {
  const calls = [];
  const cron = { schedule: (...a) => calls.push(a) };
  const quiet = { log() {}, error() {} };
  assert.equal(M.startLedgerMonthlyReportCron(cron, { env: {}, logger: quiet }).expr, "0 9 1 * *");
  assert.deepEqual(calls[0][2], { timezone: "Asia/Kolkata" });
  assert.equal(M.startLedgerMonthlyReportCron(cron, { env: { LEDGER_REPORT_CRON_ENABLED: "false" }, logger: quiet }), null);
});

test("AB5 period: month MM-YYYY, previous month by default", () => {
  const { periodOf } = require("../controllers/Admin/MediaOnboardingController/LedgerMonthlyReportController");
  assert.deepEqual(periodOf({ month: "11-2026" }), { monthKey: NOV });
  assert.match(periodOf({ month: "13-2026" }).error, /MM-YYYY/);
  assert.equal(typeof periodOf({}).monthKey, "number");
  assert.equal(R.previousMonthKey(D("2026-12-05")), NOV);
});

test("AB6 Dashboard computeRental: onApprovedRow is opt-in and does not change the card", () => {
  const parsed = X.parseFilters({ month: "11-2026" });
  const without = X.computeRental([], parsed.range, parsed.filters, { pendingRevisions: [] });
  const rows = [];
  const withCb = X.computeRental([], parsed.range, parsed.filters, { pendingRevisions: [], onApprovedRow: (r) => rows.push(r) });
  assert.deepEqual(withCb, without);
  assert.equal(rows.length, 0);
});
