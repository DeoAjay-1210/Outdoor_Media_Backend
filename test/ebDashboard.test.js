// ✅ NEW — EB Dashboard (Dashboard → EB tab): pure calculation + handler roles (no DB).
const test = require("node:test");
const assert = require("node:assert");
const { computeEbDashboard } = require("../utils/ebDashboard");
const C = require("../controllers/Admin/ReportAnalyticsController/LicenseEbReportController");

const D = (s) => new Date(`${s}T00:00:00Z`);
const today = D("2026-12-21");

const media = [
  { _id: "m1", mediaDetails: [
    { _id: "f1", mediaCode: "C1", mediaName: "Site One", mediaType: "Hoarding", city: "Coimbatore", status: 1 },
    { _id: "f2", mediaCode: "C2", mediaName: "Site One B", mediaType: "Hoarding", city: "Coimbatore", status: 1 },
  ] },
  { _id: "m2", mediaDetails: [
    { _id: "f3", mediaCode: "M1", mediaName: "Site Two", mediaType: "Unipole", city: "Madurai", status: 1 },
    { _id: "f4", mediaCode: "M2", mediaName: "Site Two B", mediaType: "Unipole", city: "Madurai", status: 1 },
  ] },
];

const lines = [
  // combined Active New line (f1 + f2): applied 1 Nov, activated 21 Nov → 20 days; last bill ended 1 Oct → bill due
  { _id: "L1", entryType: 1, mediaId: "m1", mediaDetailIds: ["f1", "f2"], lineStatus: "Active",
    application: { status: "Approved", applicationFee: 1000, applicationDate: D("2026-11-01"), supplyType: "Commercial Supply" },
    receipt: { uploadedAt: D("2026-11-05") },
    advanceRequest: { status: "Approved", amount: 5000 },
    balanceRequest: { status: "Approved", balanceAmount: 3000 },
    connection: { serviceConnectionNumber: "SC-1", activatedAt: D("2026-11-21") },
    bills: [
      { _id: "B1", billFromDate: D("2026-08-01"), billToDate: D("2026-10-01"), units: 100, amount: 800, status: "Approved", approvalRole: 2 },
      { _id: "B2", billFromDate: D("2026-10-02"), billToDate: D("2026-12-01"), units: 900, amount: 7200, status: "Rejected", approvalRole: 3 },
    ] },
  // New line, advance rejected → in progress, stage 4
  { _id: "L2", entryType: 1, mediaId: "m2", mediaDetailIds: ["f3"], lineStatus: "In Progress",
    application: { status: "Approved", applicationFee: 500, applicationDate: D("2026-12-01") },
    receipt: { uploadedAt: D("2026-12-05") },
    advanceRequest: { status: "Rejected", amount: 2000, rejectReason: "Wrong payee" } },
  // Existing line, bill pending with CMD
  { _id: "L3", entryType: 2, mediaId: "m2", mediaDetailIds: ["f4"], lineStatus: "Active",
    application: { status: "Existing", applicationFee: 0 },
    advanceRequest: { status: "Existing", amount: 1500 },
    connection: { serviceConnectionNumber: "SC-3", activatedAt: D("2026-12-01") },
    bills: [{ _id: "B3", billFromDate: D("2026-10-15"), billToDate: D("2026-12-15"), units: 600, amount: 6000, status: "Pending", approvalRole: 3 }] },
];

test("EB1 combined sites counted once, stages and CMD without the reject flow", () => {
  const r = computeEbDashboard({ media, lines }, {}, today);
  // f1 + f2 share line L1 → ONE site; f3 (rejected line, still in progress), f4 → 3 sites from 4 faces
  assert.deepStrictEqual(r.summary, {
    totalSites: 3, totalFaces: 4, combinedSites: 1, connected: 2, inProgress: 1, noEb: 0,
    totalLines: 3, activeLines: 2, inProgressLines: 1, newLines: 2, existingLines: 1, combinedLines: 1, billsDue: 1,
  });
  const combined = r.sites.find((s) => s.combined);
  assert.strictEqual(combined.mediaName, "Combined Sites (2)");
  assert.strictEqual(combined.mediaCode, "C1, C2");
  assert.deepStrictEqual(combined.sites.map((x) => x.mediaDetailId), ["f1", "f2"]);
  assert.strictEqual(combined.ebLineId, "L1");
  assert.deepStrictEqual(r.byCity.map((c) => [c.city, c.sites]), [["Madurai", 2], ["Coimbatore", 1]]);
  // L2 (advance rejected) is left out of stage and CMD
  assert.deepStrictEqual(r.stages.map((s) => [s.type, s.count]), [[1, 0], [2, 0], [3, 0], [4, 0], [5, 0], [6, 0], [7, 0], [8, 2]]);
  assert.deepStrictEqual(r.cmd, {
    application: { approved: 1, pending: 0 },
    advance: { approved: 1, pending: 0 },
    balance: { approved: 1, pending: 0 },
  });
  const l2 = r.lines.find((l) => l.ebLineId === "L2");
  assert.deepStrictEqual([l2.stage, l2.stageLabel, l2.nextAction], [null, "", ""]);
  assert.ok(!("rejectedBlock" in l2) && !("rejectReason" in l2));
});

test("EB2 bills (rejected left out), cost, pending days and monthly", () => {
  const r = computeEbDashboard({ media, lines }, {}, today);
  const cat = Object.fromEntries(r.billStatus.map((c) => [c.key, [c.bills, c.amount]]));
  assert.deepStrictEqual(cat, { approved: [1, 800], pendingManager: [0, 0], pendingCmd: [1, 6000], existing: [0, 0] });
  assert.deepStrictEqual(r.bills.map((b) => b.ebBillId).sort(), ["B1", "B3"]);
  // cost: New = L1 only (L2 rejected left out); Existing = 1500
  assert.deepStrictEqual(r.cost.new, { lines: 1, applicationFee: 1000, advanceAmount: 5000, balanceAmount: 3000, grandTotal: 9000 });
  assert.deepStrictEqual(r.cost.existing, { lines: 1, applicationFee: 0, advanceAmount: 1500, balanceAmount: 0, grandTotal: 1500 });
  // pending days: L1 completed in 20 days; L2 rejected left out; Existing not counted
  assert.deepStrictEqual(r.dayWindows.totals, { total: 1, completed: 1, ongoing: 0 });
  assert.strictEqual(r.dayWindows.buckets.find((b) => b.key === "d11_20").total, 1);
  assert.strictEqual(r.dayWindows.avgCompletedDays, 20);
  const dec = r.monthly.find((m) => m.key === "2026-12");
  assert.deepStrictEqual([dec.bills, dec.amount, dec.pendingAmount, dec.activated, dec.newLines], [1, 6000, 6000, 1, 0]);
  assert.strictEqual(r.monthly.length, 12);
});

test("EB3 city filter keeps only lines with a selected face", () => {
  const r = computeEbDashboard({ media, lines }, { city: "Madurai" }, today);
  assert.strictEqual(r.summary.totalSites, 2);
  assert.strictEqual(r.summary.totalLines, 2);
  assert.deepStrictEqual(r.byCity.map((c) => c.city), ["Madurai"]);
});

test("EB4 face without a line is No EB", () => {
  const r = computeEbDashboard({ media, lines: [] }, {}, today);
  assert.strictEqual(r.summary.noEb, 4);
  assert.ok(r.sites.every((s) => s.currentStatus === "No EB" && s.ebLineId === ""));
});

const res = () => ({ code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } });

test("EB5 handler: roles 1-7, echoes filters", async () => {
  const saved = { media: C.db.media, lines: C.db.dashboardEbLines };
  C.db.media = async () => media;
  C.db.dashboardEbLines = async () => lines;
  try {
    const denied = res();
    await C.getEbDashboard({ user: { userType: 9 }, body: {} }, denied);
    assert.strictEqual(denied.code, 403);
    const ok = res();
    await C.getEbDashboard({ user: { userType: 1 }, body: { city: "All Cities" } }, ok);
    assert.strictEqual(ok.code, 200);
    assert.strictEqual(ok.body.data.summary.totalLines, 3);
    assert.strictEqual(ok.body.data.filters.city, null);
    assert.strictEqual(ok.body.data.filters.source, "rentalMaster");
  } finally {
    C.db.media = saved.media;
    C.db.dashboardEbLines = saved.lines;
  }
});

test("EB6 period: sites as on today; lines applied / entered and bills ended in the period", () => {
  const dec = { start: D("2026-12-01"), end: new Date(D("2026-12-31").getTime() + 86400000 - 1) };
  const r = computeEbDashboard({ media, lines: [...lines, { ...lines[2], _id: "L4", mediaDetailIds: ["f4"], createdAt: D("2026-12-10") }] }, dec, today);
  // sites: unchanged by the period (as on today)
  assert.deepStrictEqual([r.summary.totalSites, r.summary.connected, r.summary.inProgress, r.summary.billsDue], [3, 2, 1, 1]);
  // lines: L1 applied 1 Nov (out), L2 applied 1 Dec (in), L3 no entry date (out), L4 entered 10 Dec (in)
  assert.deepStrictEqual(r.lines.map((l) => l.ebLineId).sort(), ["L2", "L4"]);
  assert.deepStrictEqual([r.summary.totalLines, r.summary.newLines, r.summary.existingLines], [2, 1, 1]);
  assert.deepStrictEqual(r.stages.find((s) => s.type === 8).count, 1); // L4 only (L1 out of the period)
  assert.deepStrictEqual(r.cmd.application, { approved: 0, pending: 0 });
  assert.deepStrictEqual([r.cost.new.lines, r.cost.existing.lines, r.cost.existing.grandTotal], [0, 1, 1500]);
  // bills: B1 ended 1 Oct (out); B3 ended 15 Dec (in, on L3 and its copy L4)
  assert.deepStrictEqual(r.bills.map((b) => b.ebBillId), ["B3", "B3"]);
  assert.deepStrictEqual(r.monthly.map((m) => m.key), ["2026-12"]);
  assert.deepStrictEqual(r.period, { startDate: "2026-12-01", endDate: "2026-12-31" });
});

test("EB7 handler: period sent → applied; no period → everything; bad dates → 400", async () => {
  const saved = { media: C.db.media, lines: C.db.dashboardEbLines };
  C.db.media = async () => media;
  C.db.dashboardEbLines = async () => lines;
  try {
    const all = res();
    await C.getEbDashboard({ user: { userType: 7 }, body: {} }, all);
    assert.deepStrictEqual([all.body.data.summary.totalLines, all.body.data.period], [3, { startDate: null, endDate: null }]);
    const nov = res();
    await C.getEbDashboard({ user: { userType: 7 }, body: { startDate: "2026-11-01", endDate: "2026-11-30" } }, nov);
    assert.strictEqual(nov.code, 200);
    assert.deepStrictEqual(nov.body.data.lines.map((l) => l.ebLineId), ["L1"]);
    assert.strictEqual(nov.body.data.summary.totalSites, 3);
    const bad = res();
    await C.getEbDashboard({ user: { userType: 7 }, body: { startDate: "2026-12-31", endDate: "2026-12-01" } }, bad);
    assert.strictEqual(bad.code, 400);
  } finally {
    C.db.media = saved.media;
    C.db.dashboardEbLines = saved.lines;
  }
});

// ✅ NEW — person-wise payout: approved / existing balance distribution + receiver share, by paid month
test("EB8 personAmounts: distribution persons + Payment Receiver, approved balances, months and period", () => {
  const pay = (id, status, at, items, payeeAmount) => ({
    _id: id, entryType: 1, mediaId: "m1", mediaDetailIds: ["f1"], lineStatus: "In Progress",
    application: { status: "Approved", applicationDate: D("2026-10-01") },
    balanceRequest: { status, approvedAt: at, payeeName: "Kumar", payeeAmount, items },
  });
  const data = [
    pay("P1", "Approved", D("2026-12-10"), [{ name: "AE", amount: 1000 }, { name: "WireMan", amount: 500 }], 300),
    pay("P2", "Approved", D("2026-11-05"), [{ name: "ae", amount: 2000 }], 0),
    pay("P3", "Pending", D("2026-12-11"), [{ name: "AE", amount: 9999 }], 100),
  ];
  data[0].advanceRequest = { status: "Approved", approvedAt: D("2026-12-02"), payeeName: "Ravi", amount: 700 };
  data[1].advanceRequest = { status: "Pending", amount: 5000 };
  const r = computeEbDashboard({ media, lines: data }, {}, today);
  const p = r.personAmounts;
  assert.strictEqual(p.grandTotal, 4500);
  assert.deepStrictEqual(p.persons.map((x) => [x.name, x.total, x.lines]), [["AE", 3000, 2], ["WireMan", 500, 1], ["Payment Receiver", 300, 1], ["Other Amount", 700, 1]]);
  const oa = p.rows.find((x) => x.person === "Other Amount");
  assert.deepStrictEqual([oa.payeeName, oa.paidOn, oa.source], ["Ravi", "2026-12-02", "otherAmount"]);
  assert.strictEqual(p.months.length, 12);
  assert.deepStrictEqual(p.months.at(-1), { key: "2026-12", total: 2500, persons: { "Other Amount": 700, AE: 1000, WireMan: 500, "Payment Receiver": 300 } });
  assert.deepStrictEqual(p.months.at(-2), { key: "2026-11", total: 2000, persons: { AE: 2000 } });
  assert.strictEqual(p.rows[0].paidOn, "2026-12-10");
  assert.strictEqual(p.rows.find((x) => x.person === "Payment Receiver").payeeName, "Kumar");
  // an approved balance before the current one + the meter amount count too
  const more = computeEbDashboard({ media, lines: [{ ...data[0], earlierBalances: [data[0].balanceRequest], balanceRequest: { status: "Approved", approvedAt: D("2026-12-15"), payeeName: "Kumar", items: [], meterAmount: 250, balanceAmount: 250 } }] }, {}, today);
  assert.deepStrictEqual(more.personAmounts.persons.map((x) => [x.name, x.total]), [["AE", 1000], ["WireMan", 500], ["Payment Receiver", 300], ["Meter", 250], ["Other Amount", 700]]);
  // period = December only → November payout left out
  const dec = computeEbDashboard({ media, lines: data }, { start: D("2026-12-01"), end: D("2026-12-31") }, today);
  assert.strictEqual(dec.personAmounts.grandTotal, 2500);
});
