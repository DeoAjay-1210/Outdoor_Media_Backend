// ✅ NEW — CMD Approved – UTR Pending Report (= Ledger "CMD Approved" filter): Rent / GST split, combined
// sites, Excel sheets, mail payload, cron.
const test = require("node:test");
const assert = require("node:assert/strict");
const XLSX = require("xlsx-js-style");
const R = require("../utils/cmdApprovedUnpaidReport");
const M = require("../utils/cmdApprovedUnpaidReportMail");

const D = (s) => new Date(`${s}T00:00:00.000Z`);
const NOW = D("2026-12-05");
const cmdOk = (at) => ({ approvalStatus: 3, approvalSteps: [{ role: 3, status: 2, approvedAt: D(at) }] });

// stub ledger helpers: settled / paid decided by flags on the test data
const helpers = {
  // settled = rent paid for every owner AND (withGst 1) every GST row of the month paid
  isCmdDueFullySettled: (media, owners, due) => {
    const rentPaid = owners.every((o) => (o.paidMonths || []).includes(due.dueMonth));
    if (!rentPaid) return false;
    if (Number(due.withGst) === 1) return (media.gstBalanceHistory || []).filter((r) => r.dueMonth === due.dueMonth).every((r) => r.isPaid || r.utrNumber);
    return true;
  },
  getRequiredModesShared: (cat) => (cat === 3 ? ["cash", "online"] : cat === 1 ? ["cash"] : ["online"]),
  isOwnerModePaidForCycle: (media, owner, mode, cycle) =>
    (owner.paidMonths || []).some((m) => m === `${["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"][cycle.getUTCMonth()]} ${cycle.getUTCFullYear()}`),
};

const face = (id, code, extra = {}) => ({ _id: id, mediaCode: code, mediaName: `${code} name`, mediaType: "Hoarding", state: "TN", city: "Chennai", district: "Chennai", status: 1, ...extra });

const docs = [
  // A: separate faces — rent pending (Nov), GST hold pending; rent paid for Oct but GST hold unpaid → GST only
  {
    _id: "A",
    mediaDetails: [face("A1", "CHN-A1")],
    landOwners: [{ _id: "OA", landOwnerMasterId: "LA", name: "Owner A", paymentCategory: 2, paidMonths: ["October 2026"] }],
    rentalDue: [
      { _id: "dA-oct", dueMonth: "October 2026", dueDate: D("2026-10-01"), mediaDetailId: "A1", netPayable: 10000, gstAmount: 1800, withGst: 1, adinn_ooh_bills: "B-OCT", ...cmdOk("2026-10-10") },
      { _id: "dA-nov", dueMonth: "November 2026", dueDate: D("2026-11-01"), mediaDetailId: "A1", netPayable: 10000, gstAmount: 1800, withGst: 1, adinn_ooh_bills: "B-NOV", ...cmdOk("2026-11-20") },
      { _id: "dA-nov-dup", dueMonth: "November 2026", dueDate: D("2026-11-01"), mediaDetailId: "A1", netPayable: 10000, gstAmount: 1800, withGst: 1, ...cmdOk("2026-11-20") }, // duplicate stored bill
      { _id: "dA-dec-wait", dueMonth: "December 2026", dueDate: D("2026-12-01"), mediaDetailId: "A1", netPayable: 10000, approvalStatus: 2, approvalSteps: [] }, // not CMD approved
    ],
    gstBalanceHistory: [
      { _id: "gA-oct", rentalDueId: "dA-oct", dueMonth: "October 2026", gstAmount: 1800, isPaid: false },
      { _id: "gA-nov", rentalDueId: "dA-nov", dueMonth: "November 2026", gstAmount: 1800, isPaid: false },
    ],
  },
  // B: combined site (two faces, one bill), Direct GST, cash + online owner → one row in Rent and GST
  {
    _id: "B",
    mediaDetails: [face("B1", "CHN-B1", { siteBillMode: 1 }), face("B2", "CHN-B2", { siteBillMode: 1 })],
    landOwners: [{ _id: "OB", landOwnerMasterId: "LB", name: "Owner B", paymentCategory: 3 }],
    rentalDue: [
      { _id: "dB1", dueMonth: "November 2026", dueDate: D("2026-11-05"), mediaDetailId: "B1", netPayable: 11800, gstAmount: 1800, withGst: 2, adinn_ooh_bills: "B-COMB", ...cmdOk("2026-12-01") },
      { _id: "dB2", dueMonth: "November 2026", dueDate: D("2026-11-05"), mediaDetailId: "B2", netPayable: 5900, gstAmount: 900, withGst: 2, adinn_ooh_bills: "B-COMB", ...cmdOk("2026-12-02") },
      { _id: "dB-old", dueMonth: "November 2026", dueDate: D("2026-11-05"), mediaDetailId: "GONE", netPayable: 99999, ...cmdOk("2026-12-02") }, // removed face
    ],
  },
  // D: New Bill — online rent + GST hold pending; Advance — fully paid (not listed); New Bill direct GST, rent paid (not listed)
  {
    _id: "D",
    mediaDetails: [face("D1", "CHN-D1")],
    landOwners: [{ _id: "OD", landOwnerMasterId: "LD", name: "Owner D", paymentCategory: 2, paidMonths: [] }],
    rentalDue: [],
    arrearsDue: [
      { _id: "nb1", type: "arrears", dueMonth: "September 2026", dueDate: D("2026-09-01"), netPayable: 3000, gstAmount: 540, withGst: 1, rentPaid: 0, gstPaid: 0, approvalStatus: 3, ownerApprovalDate: D("2026-11-10"), adinn_ooh_bills: "NB-1",
        owners: [{ landOwnerId: "OD", landOwnerMasterId: "LD", landOwnerName: "Owner D", onlineAmount: 3000, cashAmount: 0 }] },
      { _id: "adv1", type: "advance", dueMonth: "January 2027", dueDate: D("2027-01-01"), netPayable: 9000, gstAmount: 0, rentPaid: 9000, approvalStatus: 3, ownerApprovalDate: D("2026-11-25"),
        owners: [{ landOwnerId: "OD", landOwnerName: "Owner D", onlineAmount: 9000, paidOnline: true }] },
      { _id: "nb2", type: "arrears", dueMonth: "October 2026", netPayable: 1000, gstAmount: 180, withGst: 2, rentPaid: 1000, gstPaid: 180, approvalStatus: 3, ownerApprovalDate: D("2026-11-10"),
        owners: [{ landOwnerId: "OD", landOwnerName: "Owner D", onlineAmount: 1000, paidOnline: true }] },
      { _id: "adv2", type: "advance", dueMonth: "February 2027", dueDate: D("2027-02-01"), netPayable: 6000, gstAmount: 1080, withGst: 2, rentPaid: 0, gstPaid: 0, approvalStatus: 3, ownerApprovalDate: D("2026-12-01"), adinn_ooh_bills: "ADV-2",
        owners: [{ landOwnerId: "OD", landOwnerName: "Owner D", onlineAmount: 4000, cashAmount: 2000, paidCash: true }] },
    ],
  },
  // C: fully settled → not listed; future month bill → not listed
  {
    _id: "C",
    mediaDetails: [face("C1", "CHN-C1")],
    landOwners: [{ _id: "OC", name: "Owner C", paymentCategory: 2, paidMonths: ["November 2026"] }],
    rentalDue: [
      { _id: "dC", dueMonth: "November 2026", dueDate: D("2026-11-01"), mediaDetailId: "C1", netPayable: 5000, withGst: 0, ...cmdOk("2026-11-02") },
      { _id: "dC-jan", dueMonth: "January 2027", dueDate: D("2027-01-01"), mediaDetailId: "C1", netPayable: 5000, withGst: 0, ...cmdOk("2026-12-02") },
    ],
  },
];
const deps = { helpers, docs, freezeHeaderInXlsxBuffer: (b) => b };

test("CU1 rent / GST split: rent paid → GST only; both pending → both sheets; duplicates, removed faces, settled and future bills left out", () => {
  const { rent, gst, landlords } = R.collectCmdApprovedUnpaid(docs, { now: NOW }, deps);
  assert.deepEqual(rent.map((r) => [r.billType, r.mediaCode, r.billMonth, r.amount]), [
    ["Bill", "CHN-A1", "November 2026", 10000],
    ["Bill", "CHN-B1, CHN-B2", "November 2026", 15000], // combined: 10000 + 5000 rent (withGst 2 → netPayable − GST)
    ["New Bill", "CHN-D1", "September 2026", 3000],
    ["Advance", "CHN-D1", "February 2027", 6000], // advance: any month (cash paid, online left → rent left = 6000 − 0 rentPaid)
  ]);
  assert.deepEqual(gst.map((r) => [r.billType, r.mediaCode, r.billMonth, r.gstType, r.amount]), [
    ["Bill", "CHN-A1", "October 2026", "GST Hold", 1800], // rent paid, GST not
    ["Bill", "CHN-A1", "November 2026", "GST Hold", 1800],
    ["Bill", "CHN-B1, CHN-B2", "November 2026", "Direct GST (with rent)", 2700],
    ["New Bill", "CHN-D1", "September 2026", "GST Hold", 540],
    ["Advance", "CHN-D1", "February 2027", "Direct GST (with rent)", 1080],
  ]);
  assert.equal(rent[3].pendingMode, "Online"); // cash already paid
  assert.equal(rent[2].billNo, "NB-1");
  assert.equal(rent[2].cmdApprovedOn.toISOString().slice(0, 10), "2026-11-10");
  assert.equal(rent[1].pendingMode, "Cash, Online");
  assert.equal(rent[1].billNo, "B-COMB");
  assert.equal(rent[1].cmdApprovedOn.toISOString().slice(0, 10), "2026-12-02"); // latest CMD approval of the bill
  assert.equal(rent[1].daysPending, 3);
  assert.deepEqual([...landlords].sort(), ["LA", "LB", "LD"]);
});

test("CU2 workbook: Rent Pending + GST Pending sheets, month groups, grand totals; summary", async () => {
  const rep = await R.generateCmdApprovedUnpaidReport({ now: NOW }, deps);
  const wb = XLSX.read(rep.buffer, { type: "buffer" });
  assert.deepEqual(wb.SheetNames, ["Rent Pending", "GST Pending"]);
  const rows = (sn) => XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, defval: "" });
  assert.equal(rows("Rent Pending")[3][15], "Rent Amount (₹)");
  assert.equal(rows("Rent Pending")[3][9], "Bill Type");
  assert.equal(rows("GST Pending")[3][10], "GST Type");
  const grand = (sn) => rows(sn).find((r) => r[0] === "GRAND TOTAL");
  assert.deepEqual([grand("Rent Pending")[14], grand("Rent Pending")[15]], ["4 bill(s)", 34000]);
  assert.deepEqual([grand("GST Pending")[14], grand("GST Pending")[15]], ["5 bill(s)", 7920]);
  assert.deepEqual(rows("GST Pending").filter((r) => String(r[0]).startsWith("🗓️")).map((r) => r[0]),
    ["🗓️ BILL – OCTOBER 2026", "🗓️ BILL – NOVEMBER 2026", "🗓️ NEW BILL – SEPTEMBER 2026", "🗓️ ADVANCE – FEBRUARY 2027"]);
  assert.equal(rep.fileName, "CMD_Approved_UTR_Pending_05-December-2026.xlsx");
  assert.deepEqual(rep.summary.rent, { bills: 4, sites: 4, landlords: 3, amount: 34000 });
  assert.deepEqual(rep.summary.gst, { bills: 5, sites: 4, landlords: 3, amount: 7920 });
  assert.equal(rep.summary.landlords, 3);
  assert.deepEqual(rep.summary.months, [
    { label: "Bill – October 2026", rentBills: 0, rentAmount: 0, gstBills: 1, gstAmount: 1800 },
    { label: "Bill – November 2026", rentBills: 2, rentAmount: 25000, gstBills: 2, gstAmount: 4500 },
    { label: "New Bill – September 2026", rentBills: 1, rentAmount: 3000, gstBills: 1, gstAmount: 540 },
    { label: "Advance – February 2027", rentBills: 1, rentAmount: 6000, gstBills: 1, gstAmount: 1080 },
  ]);
});

test("CU3 mail: to / cc from .env, summary + Excel as base64; skipped outside production or without TO", async () => {
  const env = { CMD_UNPAID_REPORT_TO_EMAIL: "a@x.com, b@x.com", CMD_UNPAID_REPORT_CC_EMAIL: "c@x.com,a@x.com", MAIL_MODE: "production" };
  const posts = [];
  const r = await M.sendCmdApprovedUnpaidReport({ env, now: NOW, deps: { ...deps, post: async (url, body) => { posts.push([url, body]); return { data: { status: "success" } }; } } });
  assert.equal(r.sent, true);
  const [url, body] = posts[0];
  assert.match(url, /cmdApprovedUnpaidReport\.php$/);
  assert.equal(body.mailtype, "cmdapprovedunpaidreport");
  assert.deepEqual(body.to, ["a@x.com", "b@x.com"]);
  assert.deepEqual(body.cc, ["c@x.com"]);
  assert.equal(body.data.asOn, "05-December-2026");
  assert.equal(body.data.rent.amount, 34000);
  assert.equal(body.data.gst.amount, 7920);
  assert.equal(body.data.landlords, 3);
  assert.ok(XLSX.read(Buffer.from(body.attachment.content, "base64"), { type: "buffer" }).SheetNames.includes("GST Pending"));

  const dev = await M.sendCmdApprovedUnpaidReport({ env: { ...env, MAIL_MODE: "development" }, now: NOW, deps: { ...deps, post: async () => assert.fail("no post") } });
  assert.equal(dev.sent, false);
  const none = await M.sendCmdApprovedUnpaidReport({ env: {}, now: NOW, deps });
  assert.match(none.message, /CMD_UNPAID_REPORT_TO_EMAIL not set/);
});

test("CU4 cron: 5th 09:00 IST by default, can be changed or turned off", () => {
  const calls = [];
  const cron = { schedule: (...a) => calls.push(a) };
  const quiet = { log() {}, error() {} };
  assert.equal(M.startCmdApprovedUnpaidReportCron(cron, { env: {}, logger: quiet }).expr, "0 9 5 * *");
  assert.deepEqual(calls[0][2], { timezone: "Asia/Kolkata" });
  assert.equal(M.startCmdApprovedUnpaidReportCron(cron, { env: { CMD_UNPAID_REPORT_CRON: "0 10 5 * *" }, logger: quiet }).expr, "0 10 5 * *");
  assert.equal(M.startCmdApprovedUnpaidReportCron(cron, { env: { CMD_UNPAID_REPORT_CRON_ENABLED: "false" }, logger: quiet }), null);
});
