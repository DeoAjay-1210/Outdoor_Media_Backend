// ✅ NEW — Report Analytics: License report / EB report (pure calculation + handler roles / filters; no DB).
const test = require("node:test");
const assert = require("node:assert");
const { computeLicenseReport, computeEbReport } = require("../utils/licenseEbReport");
const C = require("../controllers/Admin/ReportAnalyticsController/LicenseEbReportController");

const D = (s) => new Date(`${s}T00:00:00Z`);
const today = D("2026-12-07");
const f = { fy: 2026, start: D("2026-04-01"), end: new Date(Date.UTC(2027, 2, 31, 23, 59, 59, 999)), city: "", mediaType: "", siteStatus: "active" };

const media = [
  { _id: "m1", mediaDetails: [
    { _id: "f1", mediaCode: "C1", mediaName: "Site One", mediaType: "Hoarding", city: "Coimbatore", status: 1, location: "Gandhipuram", state: "TN", width: 40, height: 20, frontView: { filePath: "https://cdn/f1.jpg" } },
    { _id: "f2", mediaCode: "C2", mediaName: "Site One B", mediaType: "Hoarding", city: "Coimbatore", status: 1 },
  ] },
  { _id: "m2", mediaDetails: [
    { _id: "f3", mediaCode: "M1", mediaName: "Site Two", mediaType: "Unipole", city: "Madurai", status: 1 },
    { _id: "f4", mediaCode: "M2", mediaName: "Site Two B", mediaType: "Unipole", city: "Madurai", status: 1 },
    { _id: "f5", mediaCode: "M3", mediaName: "Inactive", mediaType: "Unipole", city: "Madurai", status: 2 },
  ] },
];

test("LR1 license report: coverage, expiry, pipeline (no rejected), cost by validFrom", () => {
  const licenses = [
    { _id: "L1", mediaDetailId: "f1", licenseNumber: "LIC-1", requestType: "Renewal", validFrom: D("2026-05-01"), licenseValidTill: D("2026-12-27"), licenseAmount: 20000, otherAmount: 5000, flagAmountEnabled: 1, flagAmount: 1000, totalAmount: 26000,
      licenseHistory: [{ licenseNumber: "LIC-0", requestType: "First", validFrom: D("2023-05-01"), totalAmount: 15000 }] },
    { _id: "L2", mediaDetailId: "f3", licenseNumber: "LIC-2", requestType: "First", validFrom: D("2026-08-10"), licenseValidTill: D("2026-11-30"), totalAmount: 30000, licenseAmount: 30000 },
  ];
  const applications = [
    { _id: "A1", mediaDetailId: "f2", applicationNumber: "APP-2", applicationAmount: 4000, status: "Pending", createdAt: D("2026-12-01") },
    { _id: "A2", mediaDetailId: "f4", applicationNumber: "APP-4", applicationAmount: 3000, status: "Receipt Uploaded", receipt: { uploadedAt: D("2026-11-20") } },
  ];
  const requests = [
    { _id: "R1", requestType: "Renewal", licenseId: "L1", mediaDetailId: "f1", totalAmount: 28000, status: "Pending", requestedAt: D("2026-12-05") },
    { _id: "R2", requestType: "First", licenseApplicationId: "A9", mediaDetailId: "f4", totalAmount: 9000, status: "Rejected" },
  ];
  const r = computeLicenseReport({ media, licenses, applications, requests: requests.filter((x) => x.status !== "Rejected") }, f, today);

  const { rows: covRows, ...cov } = r.coverage;
  assert.deepStrictEqual(cov, { totalFaces: 4, active: 0, expiringSoon: 1, expired: 1, inProgress: 2, noLicense: 0 });
  assert.deepStrictEqual(covRows.map((x) => [x.mediaCode, x.category, x.licenseNumber, x.mediaId]), [["C1", "expiringSoon", "LIC-1", "m1"], ["C2", "inProgress", "", "m1"], ["M1", "expired", "LIC-2", "m2"], ["M2", "inProgress", "", "m2"]]);
  assert.deepStrictEqual([r.expiry.expired, r.expiry.within30, r.expiry.within60, r.expiry.within90], [1, 1, 0, 0]);
  assert.deepStrictEqual(r.expiry.rows.map((x) => [x.mediaCode, x.daysLeft, x.status, x.renewalInProgress, x.bucket]), [["M1", -7, "Expired", false, "expired"], ["C1", 20, "Expiring Soon", true, "within30"]]);

  const st = Object.fromEntries(r.pipeline.stages.map((s) => [s.key, s.count]));
  assert.deepStrictEqual(st, { applicationCmd: 1, receiptPending: 0, amountRequestPending: 1, renewalAmountPending: 0, amountCmd: 1, toIssue: 0 });
  assert.strictEqual(r.pipeline.rows.find((x) => x.stage === "applicationCmd").daysWaiting, 6);

  assert.deepStrictEqual(r.cost.summary, { licenses: 2, first: 1, renewal: 1, existing: 0, licenseAmount: 50000, otherAmount: 5000, flagAmount: 1000, totalAmount: 56000 });
  assert.deepStrictEqual(r.cost.byCity.map((c) => [c.city, c.licenses, c.amount]), [["Madurai", 1, 30000], ["Coimbatore", 1, 26000]]);
  assert.strictEqual(r.cost.buckets.length, 12);
  assert.strictEqual(r.cost.buckets.find((b) => b.key === "2026-05").amount, 26000);

  // city filter
  const mdu = computeLicenseReport({ media, licenses, applications, requests: [] }, { ...f, city: "Madurai" }, today);
  assert.strictEqual(mdu.coverage.totalFaces, 2);
  assert.strictEqual(mdu.cost.summary.totalAmount, 30000);
});

test("LR2 EB report: bills by to-date (rejected out), manager / CMD pending, new connections", () => {
  const lines = [
    { _id: "E1", entryType: 2, mediaName: "Site One", mediaDetailIds: ["f1", "f2"], faces: [{ mediaCode: "C1" }, { mediaCode: "C2" }], lineStatus: "Active",
      connection: { serviceConnectionNumber: "SC-1", activatedAt: D("2026-01-01") },
      bills: [
        { billFromDate: D("2026-08-01"), billToDate: D("2026-08-31"), units: 100, amount: 2500, status: "Approved", approvalRole: 2 },
        { billFromDate: D("2026-09-01"), billToDate: D("2026-09-30"), units: 300, amount: 6000, status: "Pending", approvalRole: 3 },
        { billFromDate: D("2026-10-01"), billToDate: D("2026-10-31"), units: 90, amount: 2000, status: "Pending", approvalRole: 2 },
        { billFromDate: D("2026-11-01"), billToDate: D("2026-11-30"), units: 999, amount: 99999, status: "Rejected", approvalRole: 3 },
      ] },
    { _id: "E2", entryType: 1, mediaName: "Site Two", mediaDetailIds: ["f3"], faces: [{ mediaCode: "M1" }], lineStatus: "In Progress", createdAt: D("2026-11-01"),
      application: { status: "Approved", applicationFee: 1500, createdAt: D("2026-11-01"), approvedAt: D("2026-11-02") },
      receipt: { uploadedAt: D("2026-11-03") },
      advanceRequest: { status: "Pending", amount: 10000, requestedAt: D("2026-11-27") } },
    { _id: "E3", entryType: 1, mediaName: "Rejected line", mediaDetailIds: ["f4"], faces: [{ mediaCode: "M2" }], lineStatus: "In Progress",
      application: { status: "Rejected", applicationFee: 900, createdAt: D("2026-11-01") } },
  ];
  const r = computeEbReport({ media, lines }, f, today);
  const { rows: covRows, ...cov } = r.coverage;
  assert.deepStrictEqual(cov, { totalFaces: 3, withEb: 1, inProgress: 2, noEb: 0 }); // ✅ CHANGED — f1 + f2 (one EB line) = one combined site
  assert.deepStrictEqual(covRows.map((x) => [x.mediaName, x.mediaCode, x.category, x.serviceConnectionNumbers]), [["Combined Sites (2)", "C1, C2", "withEb", ["SC-1"]], ["Site Two", "M1", "inProgress", []], ["Site Two B", "M2", "inProgress", []]]);
  assert.deepStrictEqual(covRows[0].sites.map((x) => x.mediaCode), ["C1", "C2"]);
  assert.deepStrictEqual(covRows[0].sites[0], { mediaId: "m1", mediaDetailId: "f1", mediaType: "Hoarding", mediaCode: "C1", mediaName: "Site One", city: "Coimbatore", location: "Gandhipuram", state: "TN", width: 40, height: 20, totalSqFt: 800, frontView: "https://cdn/f1.jpg" });
  assert.strictEqual(covRows[1].location, undefined); // single-site rows unchanged
  const { rows: lineRows, ...lineCounts } = r.lines;
  assert.deepStrictEqual(lineCounts, { total: 3, active: 1, inProgress: 2, existing: 1 });
  assert.deepStrictEqual(lineRows.map((x) => [x.mediaName, x.lineStatus, x.entryType, x.bills]), [["Combined Sites (2)", "Active", "Existing", 3], ["Rejected line", "In Progress", "New", 0], ["Site Two", "In Progress", "New", 0]]); // ✅ CHANGED — E1 feeds 2 sites
  assert.deepStrictEqual(lineRows[0].sites.map((x) => [x.mediaCode, x.mediaName, x.location]), [["C1", "Site One", "Gandhipuram"], ["C2", "Site One B", ""]]); // ✅ NEW
  assert.strictEqual(lineRows[2].sites, undefined); // single site: no list
  assert.deepStrictEqual(r.bills.rows.map((x) => [x.billToDate, x.category, x.approver, x.amount]), [["2026-10-31", "pendingManager", "Rental Manager", 2000], ["2026-09-30", "pendingCmd", "CMD", 6000], ["2026-08-31", "approved", "Rental Manager", 2500]]);
  assert.deepStrictEqual(r.bills.cards.total, { bills: 3, amount: 10500, units: 490 });
  assert.deepStrictEqual(r.bills.cards.approved, { bills: 1, amount: 2500, units: 100 });
  assert.deepStrictEqual(r.bills.cards.pendingCmd, { bills: 1, amount: 6000, units: 300 });
  assert.deepStrictEqual(r.bills.cards.pendingManager, { bills: 1, amount: 2000, units: 90 });
  assert.strictEqual(r.bills.perUnit, 21.43);
  assert.deepStrictEqual(r.bills.topSites.map((s) => [s.mediaName, s.amount, s.mediaCodes]), [["Combined Sites (2)", 10500, ["C1", "C2"]]]);
  assert.strictEqual(r.missingBills, undefined); // ✅ CHANGED — Missing EB bills section removed
  assert.deepStrictEqual(r.newConnections.stages.filter((s) => s.lines).map((s) => [s.type, s.lines]), [[4, 1]]); // rejected line left out
  assert.deepStrictEqual(r.newConnections.cost, { lines: 1, applicationFee: 1500, advanceAmount: 0, balanceAmount: 0, grandTotal: 1500 });
  // ✅ NEW — combined EB connections (new + existing)
  assert.deepStrictEqual(r.connections.cost, { totalLines: 1, newLines: 1, existingLines: 0, inProgress: r.newConnections.rows.length, applicationFee: 1500, advanceAmount: 0, balanceAmount: 0, grandTotal: 1500 });
  assert.strictEqual(r.newConnections.rows[0].daysWaiting, 10);
  assert.deepStrictEqual(r.newConnections.costRows.map((x) => [x.mediaName, x.stageLabel, x.grandTotal]), [["Site Two", "Other Amount - Waiting for CMD Approval", 1500]]);
});

test("LR3 handler: roles 1-7 allowed, others 403; bad period 400", async () => {
  const orig = { ...C.db };
  Object.assign(C.db, { media: async () => media, licenses: async () => [], applications: async () => [], requests: async () => [], ebLines: async () => [] });
  const call = async (fn, userType, body = {}) => {
    const out = {};
    const res = { status(c) { out.code = c; return this; }, json(b) { out.body = b; return this; } };
    await fn({ user: { userType }, body }, res);
    return out;
  };
  try {
    assert.strictEqual((await call(C.getLicenseReport, 7)).code, 200);
    assert.strictEqual((await call(C.getEbReport, 3)).code, 200);
    assert.strictEqual((await call(C.getEbReport, 8)).code, 403);
    assert.strictEqual((await call(C.getLicenseReport, 1, { startDate: "2026-13-01", endDate: "x" })).code, 400);
    const ok = await call(C.getEbReport, 2, { startDate: "2026-12-01", endDate: "2026-12-31", city: "Madurai", siteStatus: "active" });
    assert.strictEqual(ok.body.data.filters.city, "Madurai");
    assert.strictEqual(ok.body.data.coverage.totalFaces, 2);
    assert.strictEqual(ok.body.data.filters.siteStatus, "active");
    const all = await call(C.getEbReport, 2, { city: "Madurai", siteStatus: "all" });
    assert.strictEqual(all.body.data.coverage.totalFaces, 3); // + the inactive face
  } finally {
    Object.assign(C.db, orig);
  }
});

// ✅ NEW — Existing EB connections: lines entered in the period, cost + Advance / Balance groups
test("LR-EX existing connections: cost of Existing lines entered in the period, grouped by advance / balance", () => {
  const ex = (id, codes, ids, extra) => ({ _id: id, entryType: 2, lineStatus: "Active", mediaName: `Line ${id}`, mediaDetailIds: ids, faces: codes.map((c) => ({ mediaCode: c })), connection: { serviceConnectionNumber: `SC-${id}` }, ...extra });
  const lines = [
    ex("X1", ["C1"], ["f1"], {
      application: { applicationFee: 1000, createdAt: D("2026-11-10") },
      advanceRequest: { status: "Existing", amount: 10000, totalAmount: 50000 },
      balanceRequest: { status: "Existing", balanceAmount: 40000 },
    }),
    ex("X2", ["C2"], ["f2"], { application: { createdAt: D("2026-10-05") }, advanceRequest: { status: "Existing", amount: 5000 } }),
    ex("X3", ["M1"], ["f3"], { application: { createdAt: D("2026-09-01") } }),
    ex("X4", ["M2"], ["f4"], { application: { createdAt: D("2025-01-01") }, advanceRequest: { status: "Existing", amount: 999 } }), // before the period
  ];
  const r = computeEbReport({ media, lines }, f, today);
  const x = r.existingConnections;
  assert.deepStrictEqual(x.cost, { lines: 3, applicationFee: 1000, advanceAmount: 15000, advanceTotal: 50000, balanceAmount: 40000, grandTotal: 56000 });
  assert.deepStrictEqual(x.groups.map((g) => [g.key, g.lines, g.amount]), [["both", 1, 51000], ["advance", 1, 5000], ["balance", 0, 0], ["none", 1, 0]]);
  assert.deepStrictEqual(x.rows.map((row) => [row.serviceConnectionNumber, row.enteredOn, row.groupLabel, row.grandTotal]), [
    ["SC-X1", "2026-11-10", "Other Amount + Balance", 51000],
    ["SC-X2", "2026-10-05", "Other Amount Only", 5000],
    ["SC-X3", "2026-09-01", "No Other Amount / Balance", 0],
  ]);
  // New connections untouched by Existing lines
  assert.strictEqual(r.newConnections.cost.lines, 0);
  assert.deepStrictEqual(r.connections.cost, { totalLines: 3, newLines: 0, existingLines: 3, inProgress: r.newConnections.rows.length, applicationFee: 1000, advanceAmount: 15000, balanceAmount: 40000, grandTotal: 56000 }); // ✅ NEW
  assert.deepStrictEqual(r.connections.stages.at(-1), { type: "existing", label: "Existing Lines", lines: 3, amount: 56000 });
  assert.strictEqual(r.connections.stages.length, 8); // 7 new stages + Existing Lines
});
