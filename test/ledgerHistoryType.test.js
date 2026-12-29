// ✅ CHANGED — POST /admin/ledger-history ledgerType: 2 → license ledger removed (empty), 3 → EB Bill (empty), invalid → 400;
// ledger-save entryType "license" → 400. No DB.
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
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

test("LH1 ledgerType 2: license ledger removed → empty, 200", async () => {
  const res = await run({ ledgerType: 2, startMonth: "11-2026", endMonth: "12-2026" });
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  assert.strictEqual(res.body.message, "License ledger not available");
  assert.deepStrictEqual(res.body.data.mediaHistoryList, []);
  assert.deepStrictEqual(res.body.data.billGroups, []);
  assert.strictEqual(res.body.data.requestedFilters.ledgerType, 2);
  assert.deepStrictEqual(res.body.data.notFoundMediaIds, [MISSING_ID]);
  assert.strictEqual(res.body.data.summary.licenseLedgerTotals, undefined);
});

test("LH2 ledgerType 3: EB Bill not built yet → empty, 200", async () => {
  const res = await run({ ledgerType: "3" });
  assert.strictEqual(res.code, 200);
  assert.strictEqual(res.body.message, "EB Bill ledger not available yet");
  assert.deepStrictEqual(res.body.data.mediaHistoryList, []);
  assert.strictEqual(res.body.data.requestedFilters.ledgerType, 3);
  assert.deepStrictEqual(res.body.data.notFoundMediaIds, [MISSING_ID]);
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

test("LH4 ledger-save with entryType license → 400 (license payments are not in the ledger)", async () => {
  for (const body of [{ entryType: "license", licenseRequestId: "x" }, [{ entryType: "license" }], [{ mediaId: MEDIA_ID }, { entryType: "License" }]]) {
    const res = mockRes();
    await Ledger.createLedgerEntry({ body, user: { userName: "T" } }, res);
    assert.strictEqual(res.code, 400);
    assert.match(res.body.message, /License payments are not saved in the ledger/);
  }
});
