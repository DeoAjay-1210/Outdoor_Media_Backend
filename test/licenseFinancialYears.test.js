// ✅ NEW — license amounts by financial year: financialYearAmounts { "2025-2026": 20000, … }
// on POST /admin/license-request (create / edit) and /admin/license-master-save. No DB.
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
process.env.GST_PERCENTAGE = "18";
const LicenseRequest = require("../models/Admin/MediaOnboardingSchema/LicenseRequestSchema");
const LicenseMaster = require("../models/Admin/MediaOnboardingSchema/LicenseMasterSchema");
const MediaOnboarding = require("../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema");
const R = require("../controllers/Admin/MediaOnboardingController/LicenseMaster/LicenseRequestController");
const M = require("../controllers/Admin/MediaOnboardingController/LicenseMaster/LicenseMasterController");
const FY = require("../utils/licenseFinancialYears");

const MEDIA_ID = "6aa5242ff6a3bd6ffb558400";
const FACE_ID = "6ad9f4f9a101c50c4ca5a900";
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
const mediaStub = [MediaOnboarding, "findById", () => q({ _id: MEDIA_ID, mediaDetails: [{ _id: new mongoose.Types.ObjectId(FACE_ID), mediaCode: "ADINMDU050", mediaName: "Vaigai Road", city: "Madurai" }] })];
const noReqSave = [LicenseRequest.prototype, "save", async function () { return this; }];
const user = (userType, userName = `U${userType}`) => ({ userType, userName, _id: oid() });
const YEARS = { year1: "2025-2026", year2: "2026-2027", year3: "2027-2028" };
const FYA = { "2026-2027": 22000, "2025-2026": 20000, "2027-2028": 24000 }; // any order → sorted
const SORTED = { "2025-2026": 20000, "2026-2027": 22000, "2027-2028": 24000 };
const baseBody = {
  mediaId: MEDIA_ID, mediaDetailId: FACE_ID, requestType: "NEW", length: 30, width: 20, lightingType: "Front Lit",
  applicationAmount: 5000, gstApplicable: 1, bribeAmount: 3000, requestRemark: "New site license",
};
const pendingRequest = (extra = {}) => new LicenseRequest({
  requestSeq: 1, requestNo: "LICREQ-0001", requestType: "NEW", mediaId: MEDIA_ID, mediaDetailId: FACE_ID, mediaCode: "ADINMDU050",
  length: 30, width: 20, totalSqFt: 600, lightingType: "Front Lit", applicationAmount: 5000, yearAmounts: { year1: 20000, year2: 22000, year3: 24000 },
  totalAmount: 66000, gstApplicable: 1, gstPercentage: 18, gstAmount: 11880, totalAmountWithGst: 77880, bribeAmount: 3000, grandTotal: 85880,
  status: "Pending", currentPendingRole: 7, approvalSteps: [7, 3].map((r) => ({ role: r, roleName: R.ROLE_NAMES[r], status: "Pending" })),
  ...extra,
});

test("FY1 parse: sorted → year1..3 + labels; form-data flat keys / JSON string; errors", () => {
  const r = FY.readFinancialYearAmounts({ financialYearAmounts: FYA });
  assert.deepStrictEqual(r.yearAmounts, { year1: 20000, year2: 22000, year3: 24000 });
  assert.deepStrictEqual(r.financialYears, YEARS);
  const flat = FY.readFinancialYearAmounts({ "financialYearAmounts[2025-2026]": "20000", "financialYearAmounts[2026-2027]": "" });
  assert.deepStrictEqual(flat.yearAmounts, { year1: 20000, year2: 0, year3: 0 });
  assert.deepStrictEqual(flat.financialYears, { year1: "2025-2026", year2: "2026-2027", year3: "" });
  assert.deepStrictEqual(FY.readFinancialYearAmounts({ financialYearAmounts: JSON.stringify(FYA) }).yearAmounts, { year1: 20000, year2: 22000, year3: 24000 });
  assert.strictEqual(FY.readFinancialYearAmounts({}), undefined);
  assert.strictEqual(FY.readFinancialYearAmounts({ financialYearAmounts: "" }), undefined);
  assert.strictEqual(FY.readFinancialYearAmounts({ financialYearAmounts: {} }), undefined);
  assert.throws(() => FY.readFinancialYearAmounts({ financialYearAmounts: { "2025-2027": 1 } }), /must be like 2025-2026/);
  assert.throws(() => FY.readFinancialYearAmounts({ financialYearAmounts: { 2025: 1 } }), /must be like 2025-2026/);
  assert.throws(() => FY.readFinancialYearAmounts({ financialYearAmounts: { ...FYA, "2028-2029": 1 } }), /max 3 years/);
  assert.throws(() => FY.readFinancialYearAmounts({ financialYearAmounts: { "2025-2026": -5 } }), /0 or more/);
  assert.throws(() => FY.readFinancialYearAmounts({ financialYearAmounts: "{bad" }), /must be an object or JSON/);
  assert.throws(() => FY.readFinancialYearAmounts({ financialYearAmounts: [1] }), /must be an object/);
  assert.deepStrictEqual(FY.toFinancialYearAmounts(r.financialYears, r.yearAmounts), SORTED);
  assert.deepStrictEqual(FY.toFinancialYearAmounts(null, r.yearAmounts), {});
});

const create = async (body) => {
  const res = mockRes();
  await withStubs([
    mediaStub,
    [LicenseMaster, "findOne", () => q(null)],
    [LicenseRequest, "findOne", (f) => q(f && f.mediaDetailId ? null : { requestSeq: 41 })],
    [LicenseRequest, "create", async (o) => new LicenseRequest(o)],
  ], () => R.createLicenseRequest({ body, user: user(7) }, res));
  return res;
};

test("FY2 create: financialYearAmounts → same totals; response + ledger row carry the years; old key still works", async () => {
  let res = await create({ ...baseBody, financialYearAmounts: FYA, yearAmounts: { year1: 1, year2: 1, year3: 1 } }); // FY key wins
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  let d = res.body.data;
  assert.deepStrictEqual({ ...d.yearAmounts }, { year1: 20000, year2: 22000, year3: 24000 });
  assert.deepStrictEqual(d.financialYearAmounts, SORTED);
  assert.deepStrictEqual(d.financialYears, YEARS);
  assert.deepStrictEqual([d.totalAmount, d.gstAmount, d.grandTotal], [66000, 11880, 85880]);
  assert.deepStrictEqual(R.licenseLedgerRow(d).financialYearAmounts, SORTED);
  res = await create({ ...baseBody, yearAmounts: { year1: 20000, year2: 22000, year3: 24000 } });
  d = res.body.data;
  assert.deepStrictEqual(d.financialYearAmounts, {});
  assert.deepStrictEqual(d.financialYears, { year1: "", year2: "", year3: "" });
  assert.strictEqual(d.grandTotal, 85880);
  res = await create({ ...baseBody, financialYearAmounts: { "2025-2027": 1 } });
  assert.strictEqual(res.code, 400); assert.match(res.body.message, /must be like 2025-2026/);
});

test("FY3 edit: year labels only → no approval reset; amount change → reset; same again → no changes", async () => {
  const doc = pendingRequest({ financialYears: YEARS });
  const run = async (fn) => { const res = mockRes(); await withStubs([[LicenseRequest, "findById", async () => doc], noReqSave], () => fn(res)); return res; };
  await run((res) => R.approveLicenseRequest({ body: { requestId: String(doc._id), remark: "OK" }, user: user(7) }, res));
  const edit = (financialYearAmounts) => run((res) => R.createLicenseRequest({ body: { requestId: String(doc._id), financialYearAmounts }, user: user(7) }, res));

  let res = await edit({ "2026-2027": 20000, "2027-2028": 22000, "2028-2029": 24000 });
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  let d = res.body.data;
  assert.strictEqual(d.approvalsReset, false);
  assert.deepStrictEqual(d.changedFields, ["financialYears.year1", "financialYears.year2", "financialYears.year3"]);
  assert.deepStrictEqual(d.financialYearAmounts, { "2026-2027": 20000, "2027-2028": 22000, "2028-2029": 24000 });
  assert.deepStrictEqual(d.approvalSteps.map((s) => s.status), ["Approved", "Pending"]);

  res = await edit({ "2026-2027": 25000, "2027-2028": 22000, "2028-2029": 24000 });
  d = res.body.data;
  assert.strictEqual(d.approvalsReset, true);
  assert.deepStrictEqual(d.changedFields, ["yearAmounts.year1"]);
  assert.strictEqual(d.totalAmount, 71000);

  res = await edit({ "2026-2027": 25000, "2027-2028": 22000, "2028-2029": 24000 });
  assert.strictEqual(res.body.message, "No changes to update");
});

test("FY4 license-master-save from a request copies its years (sent financialYearAmounts ignored)", async () => {
  const request = pendingRequest({ _id: oid(), status: "Approved", currentPendingRole: null, cmdApprovedAt: new Date(), financialYears: YEARS });
  const res = mockRes();
  await withStubs([
    mediaStub,
    [LicenseRequest, "findById", async () => request],
    [LicenseMaster, "findOne", async () => null],
    [LicenseMaster.prototype, "save", async function () { return this; }],
    noReqSave,
  ], () => M.saveLicenseMaster({ body: { licenseRequestId: String(request._id), mediaId: MEDIA_ID, mediaDetailId: FACE_ID, licenseNumber: "L1", licenseValidTill: "2029-10-31", financialYearAmounts: { "2030-2031": 1 } }, user: user(7) }, res));
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  assert.deepStrictEqual(res.body.data.financialYearAmounts, SORTED);
  assert.strictEqual(res.body.data.totalAmount, 66000);
});

test("FY5 license-master-save direct: form-data flat keys → years + totals; normal edit keeps labels; bad key 400", async () => {
  let saved = null;
  await withStubs([mediaStub, [LicenseMaster, "findOne", async () => saved], [LicenseMaster.prototype, "save", async function () { saved = this; return this; }]], async () => {
    let res = mockRes();
    await M.saveLicenseMaster({
      body: { mediaId: MEDIA_ID, mediaDetailId: FACE_ID, licenseValidTill: "2029-10-31", gstApplicable: "1", "financialYearAmounts[2026-2027]": "22000", "financialYearAmounts[2025-2026]": "20000", "financialYearAmounts[2027-2028]": "24000" },
      user: { userName: "T" },
    }, res);
    assert.strictEqual(res.code, 200, JSON.stringify(res.body));
    let d = res.body.data;
    assert.deepStrictEqual({ ...d.yearAmounts }, { year1: 20000, year2: 22000, year3: 24000 });
    assert.deepStrictEqual(d.financialYearAmounts, SORTED);
    assert.strictEqual(d.totalAmount, 66000);
    res = mockRes();
    await M.saveLicenseMaster({ body: { mediaId: MEDIA_ID, mediaDetailId: FACE_ID, remark: "edit" }, user: { userName: "T" } }, res);
    d = res.body.data;
    assert.strictEqual(d.action, "updated");
    assert.deepStrictEqual(d.financialYearAmounts, SORTED);
    res = mockRes();
    await M.saveLicenseMaster({ body: { mediaId: MEDIA_ID, mediaDetailId: FACE_ID, financialYearAmounts: { "2025-26": 1 } }, user: { userName: "T" } }, res);
    assert.strictEqual(res.code, 400); assert.match(res.body.message, /must be like 2025-2026/);
  });
});

test("FY6 renewal: old years go to history; new years from financialYearAmounts; none sent → cleared", async () => {
  const oldLicense = () => new LicenseMaster({
    mediaId: MEDIA_ID, mediaDetailId: FACE_ID, licenseNumber: "LIC-2026", licenseValidTill: new Date(Date.UTC(2026, 2, 31)),
    yearAmounts: { year1: 20000, year2: 22000, year3: 24000 }, financialYears: { year1: "2023-2024", year2: "2024-2025", year3: "2025-2026" },
    gstApplicable: 1, applicationAmount: 5000, bribeAmount: 3000,
  });
  const renew = async (existing, extra) => {
    const res = mockRes();
    await withStubs([mediaStub, [LicenseMaster, "findOne", async () => existing], [LicenseMaster.prototype, "save", async function () { return this; }]], () =>
      M.saveLicenseMaster({ body: { mediaId: MEDIA_ID, mediaDetailId: FACE_ID, isRenewal: 1, licenseValidTill: "2029-03-31", ...extra }, user: { userName: "R" } }, res));
    return res;
  };
  let res = await renew(oldLicense(), { financialYearAmounts: { "2026-2027": 25000, "2027-2028": 26000, "2028-2029": 27000 } });
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  let d = res.body.data;
  assert.deepStrictEqual(d.financialYearAmounts, { "2026-2027": 25000, "2027-2028": 26000, "2028-2029": 27000 });
  assert.strictEqual(d.totalAmount, 78000);
  assert.deepStrictEqual(d.licenseHistory[0].financialYearAmounts, { "2023-2024": 20000, "2024-2025": 22000, "2025-2026": 24000 });
  res = await renew(oldLicense(), { yearAmounts: { year1: 1, year2: 2, year3: 3 } });
  d = res.body.data;
  assert.deepStrictEqual(d.financialYearAmounts, {});
  assert.strictEqual(d.licenseHistory[0].financialYears.year1, "2023-2024");
});
