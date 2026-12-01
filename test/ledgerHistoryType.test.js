// ✅ NEW — POST /admin/ledger-history ledgerType: 2 → license ledger only, 3 → EB Bill (empty), invalid → 400. No DB.
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const LicenseRequest = require("../models/Admin/MediaOnboardingSchema/LicenseRequestSchema");
const Media = require("../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema");
const Ledger = require("../controllers/Admin/MediaOnboardingController/LedgerNew2Controller");

const MEDIA_ID = "6aa5242ff6a3bd6ffb558400";
const MISSING_ID = "6aa5242ff6a3bd6ffb558499";
const oid = () => new mongoose.Types.ObjectId();
const q = (v) => ({ sort() { return this; }, select() { return this; }, lean: async () => v, then: (ok, ko) => Promise.resolve(v).then(ok, ko) });
const mockRes = () => {
  const r = { status(c) { r.code = c; return r; }, json(j) { r.body = j; return r; } };
  return r;
};
const withStubs = async (stubs, fn) => {
  const saved = stubs.map(([obj, key]) => [obj, key, obj[key]]);
  stubs.forEach(([obj, key, v]) => { obj[key] = v; });
  try { return await fn(); } finally { saved.forEach(([obj, key, v]) => { obj[key] = v; }); }
};
const site = { _id: new mongoose.Types.ObjectId(MEDIA_ID), mediaDetails: [{ _id: oid(), mediaCode: "ADINMDU050", mediaName: "Vaigai Road", status: 1 }] };
const run = async (body, stubs = []) => {
  const res = mockRes();
  await withStubs([[Media, "find", () => q([site])], ...stubs], () => Ledger.getLedgerHistory({ body: { mediaId: [MEDIA_ID, MISSING_ID], ...body }, user: { userName: "T" } }, res));
  return res;
};

test("LH1 ledgerType 2: license ledger only, CMD approval month range, totals", async () => {
  const lic = (month, extra = {}) => ({
    _id: oid(), mediaId: site._id, requestNo: "LICREQ-0001", requestType: "NEW", grandTotal: 85880, gstAmount: 11880,
    adinn_ooh_bills: "ADNOOHBILL0112202640", cmdApprovedAt: new Date(Date.UTC(2026, month, 2)), ...extra,
  });
  const rows = [lic(11), lic(10, { payment: { paymentMode: "Cash", utrNumber: "U1", paidDate: new Date() } }), lic(5)];
  const res = await run({ ledgerType: 2, startMonth: "11-2026", endMonth: "12-2026" }, [[LicenseRequest, "find", () => q(rows)]]);
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  const d = res.body.data;
  assert.strictEqual(res.body.message, "License ledger history fetched successfully");
  assert.strictEqual(d.requestedFilters.ledgerType, 2);
  assert.deepStrictEqual(d.notFoundMediaIds, [MISSING_ID]);
  assert.strictEqual(d.mediaHistoryList.length, 1);
  const b = d.mediaHistoryList[0];
  assert.strictEqual(b.mediaDetails[0].mediaCode, "ADINMDU050");
  assert.deepStrictEqual(b.licenseLedger.map((r) => r.dueMonth), ["December 2026", "November 2026"]); // June out of range
  assert.strictEqual(b.licenseLedger[0].billNo, "ADNOOHBILL0112202640");
  assert.strictEqual(b.ledgerHistory, undefined);
  assert.strictEqual(b.gstBalanceHistory, undefined);
  assert.deepStrictEqual(d.billGroups, []);
  assert.deepStrictEqual(d.summary.licenseLedgerTotals, { count: 2, totalAmount: 171760, gstAmount: 23760, paidCount: 1, paidAmount: 85880, unpaidCount: 1, unpaidAmount: 85880 });
});

test("LH2 ledgerType 3: EB Bill not built yet → empty, 200", async () => {
  let licenseLookup = false;
  const res = await run({ ledgerType: "3" }, [[LicenseRequest, "find", () => { licenseLookup = true; return q([]); }]]);
  assert.strictEqual(res.code, 200);
  assert.strictEqual(res.body.message, "EB Bill ledger not available yet");
  assert.deepStrictEqual(res.body.data.mediaHistoryList, []);
  assert.strictEqual(res.body.data.requestedFilters.ledgerType, 3);
  assert.deepStrictEqual(res.body.data.notFoundMediaIds, [MISSING_ID]);
  assert.strictEqual(licenseLookup, false);
});

test("LH3 ledgerType invalid → 400; mediaId checks still first", async () => {
  for (const v of [0, 4, "abc"]) {
    const res = await run({ ledgerType: v });
    assert.strictEqual(res.code, 400); assert.match(res.body.message, /ledgerType must be 1, 2 or 3/);
  }
  const res = mockRes();
  await Ledger.getLedgerHistory({ body: { mediaId: [], ledgerType: 2 } }, res);
  assert.strictEqual(res.code, 400); assert.match(res.body.message, /mediaId must be a non-empty array/);
});
