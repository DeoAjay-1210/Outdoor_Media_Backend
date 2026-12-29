// ✅ NEW — License "Other Amounts" step: helpers, controller (models stubbed — no DB), amount-request gate, Excel rows
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
delete process.env.RENTAL_EXECUTIVE_URL;
delete process.env.CMD_URL;
delete process.env.RENTAL_MANAGER_URL;
const LicenseOtherAmountRequest = require("../models/Admin/MediaOnboardingSchema/LicenseOtherAmountRequestSchema");
const LicenseApplication = require("../models/Admin/MediaOnboardingSchema/LicenseApplicationSchema");
const LicenseAmountRequest = require("../models/Admin/MediaOnboardingSchema/LicenseAmountRequestSchema");
const LicenseMaster = require("../models/Admin/MediaOnboardingSchema/LicenseMasterSchema");
const OAC = require("../controllers/Admin/MediaOnboardingController/LicenseMaster/LicenseOtherAmountController");
const X = require("../controllers/Admin/MediaOnboardingController/LicenseMaster/LicenseExcelController");
const OA = require("../utils/licenseOtherAmounts");

const oid = () => new mongoose.Types.ObjectId();
const EXEC = { _id: oid(), userType: 1, userName: "Ramesh" };
const CMD = { _id: oid(), userType: 3, userName: "CMD" };
const q = (v) => ({ sort() { return this; }, select() { return this; }, lean: async () => v, then: (ok, ko) => Promise.resolve(v).then(ok, ko) });
const mk = (o) => ({ ...o, saved: 0, async save() { this.saved += 1; return this; }, markModified() {} });
const mockRes = () => {
  const r = { status(c) { r.code = c; return r; }, json(j) { r.body = j; return r; } };
  return r;
};
const withStubs = async (stubs, fn) => {
  const saved = stubs.map(([obj, key]) => [obj, key, obj[key]]);
  stubs.forEach(([obj, key, v]) => { obj[key] = v; });
  try { return await fn(); } finally { saved.forEach(([obj, key, v]) => { obj[key] = v; }); }
};
const call = async (fn, { body = {}, user = EXEC, params = {} } = {}, stubs = []) => {
  const res = mockRes();
  await withStubs(stubs, () => fn({ body, user, params }, res));
  return res;
};
const PERSONS = [
  { name: "AE", amount: 5000 }, { name: "AEE", amount: 10000 }, { name: "EE", amount: 15000 }, { name: "ZO", amount: 0 },
  { name: "RI", amount: 12000 }, { name: "AC", amount: 12000 }, { name: "DC", amount: 12000 }, { name: "ADDITIONAL", amount: 25000 },
];
const FACE = oid();
const app = (extra = {}) => ({ _id: oid(), mediaId: oid(), mediaDetailId: FACE, mediaCode: "ADINMDU050", mediaName: "Anna Nagar", city: "Madurai", applicationType: 1, status: "Receipt Uploaded", ...extra });

test("OA1 persons: defaults removable (0 allowed), added persons need an amount, unique, ordered, total > 0", () => {
  const out = OA.readOtherAmountPersons({ persons: JSON.stringify([{ name: "Kumar", amount: "2000" }, ...PERSONS.map((p) => ({ ...p, name: p.name.toLowerCase() }))]) });
  assert.deepStrictEqual(out.map((p) => p.name), [...OA.DEFAULT_OTHER_AMOUNT_PERSONS, "Kumar"]);
  assert.strictEqual(out.find((p) => p.name === "ZO").amount, 0);
  assert.strictEqual(OA.otherAmountTotal(out), 93000);
  assert.strictEqual(out[0].isDefault, true);
  assert.strictEqual(out[8].isDefault, false);
  assert.strictEqual(OA.readOtherAmountPersons({}), undefined);
  // ✅ a default person removed by the user is simply not sent
  assert.deepStrictEqual(OA.readOtherAmountPersons({ persons: PERSONS.slice(1) }).map((p) => p.name), OA.DEFAULT_OTHER_AMOUNT_PERSONS.slice(1));
  assert.throws(() => OA.readOtherAmountPersons({ persons: [...PERSONS, { name: "Kumar", amount: 0 }] }), /Kumar: amount is required/);
  assert.throws(() => OA.readOtherAmountPersons({ persons: [...PERSONS, { name: "ae", amount: 1 }] }), /more than once/);
  assert.throws(() => OA.readOtherAmountPersons({ persons: PERSONS.map((p) => ({ ...p, amount: 0 })) }), /at least one person/);
  assert.throws(() => OA.readOtherAmountPersons({ persons: [...PERSONS, { name: "X", amount: -1 }] }), /0 or more/);
});

test("OA2 create: receipt needed; open request / sent amount request block; success → Pending + CMD step", async () => {
  const notReady = app({ status: "Approved" });
  let r = await call(OAC.saveLicenseOtherAmountRequest, { body: { licenseApplicationId: String(notReady._id), persons: PERSONS } }, [
    [LicenseApplication, "findById", () => q(notReady)],
  ]);
  assert.strictEqual(r.code, 400);
  assert.match(r.body.message, /receipt/);

  const a = app();
  const stubsWith = (open, amount) => [
    [LicenseApplication, "findById", () => q(a)],
    [LicenseOtherAmountRequest, "findOne", () => q(open)],
    [LicenseAmountRequest, "findOne", () => q(amount)],
    [LicenseMaster, "findOne", () => q(null)],
  ];
  r = await call(OAC.saveLicenseOtherAmountRequest, { body: { licenseApplicationId: String(a._id), persons: PERSONS } }, stubsWith({ status: "Pending" }, null));
  assert.match(r.body.message, /already open/);
  r = await call(OAC.saveLicenseOtherAmountRequest, { body: { licenseApplicationId: String(a._id), persons: PERSONS } }, stubsWith(null, { status: "Pending" }));
  assert.match(r.body.message, /already sent/);

  let created = null;
  r = await call(OAC.saveLicenseOtherAmountRequest, { body: { licenseApplicationId: String(a._id), persons: PERSONS, remark: "ok" } }, [
    ...stubsWith(null, null),
    [LicenseOtherAmountRequest, "create", async (d) => (created = { _id: oid(), ...d })],
  ]);
  assert.strictEqual(r.code, 200, r.body.message);
  assert.strictEqual(created.status, "Pending");
  assert.strictEqual(created.totalAmount, 91000);
  assert.strictEqual(r.body.data.statusOptions.length, 8);
  assert.strictEqual(r.body.data.canChangeStatus, false);

  r = await call(OAC.saveLicenseOtherAmountRequest, { body: { licenseApplicationId: String(a._id), persons: PERSONS }, user: CMD });
  assert.strictEqual(r.code, 403);
});

test("OA3 CMD approve → executive status (person only, dated history, not same twice) → locked after amount request", async () => {
  const doc = mk({ _id: oid(), mediaDetailId: FACE, persons: OA.readOtherAmountPersons({ persons: PERSONS }), totalAmount: 91000, status: "Pending",
    approvalSteps: [{ role: 1, status: "Created" }, { role: 3, status: "Pending" }], approvalHistory: [], workStatusHistory: [], amountRequestId: null });
  const stubs = [[LicenseOtherAmountRequest, "findById", () => doc]];
  let r = await call(OAC.updateLicenseOtherAmountStatus, { body: { otherAmountRequestId: String(doc._id), status: "AE" } }, stubs);
  assert.match(r.body.message, /after CMD approval/);
  r = await call(OAC.approveLicenseOtherAmountRequest, { body: { otherAmountRequestId: String(doc._id), action: 1, remark: "ok" } }, stubs);
  assert.strictEqual(r.code, 403);
  r = await call(OAC.approveLicenseOtherAmountRequest, { body: { otherAmountRequestId: String(doc._id), action: 1, remark: "ok" }, user: CMD }, stubs);
  assert.strictEqual(r.code, 200, r.body.message);
  assert.strictEqual(doc.status, "Approved");
  assert.ok(doc.cmdApprovedAt);

  r = await call(OAC.updateLicenseOtherAmountStatus, { body: { otherAmountRequestId: String(doc._id), status: "Nobody" } }, stubs);
  assert.match(r.body.message, /status must be one of/);
  r = await call(OAC.updateLicenseOtherAmountStatus, { body: { otherAmountRequestId: String(doc._id), status: "ae" } }, stubs);
  assert.strictEqual(r.code, 200, r.body.message);
  assert.strictEqual(doc.workStatus, "AE");
  r = await call(OAC.updateLicenseOtherAmountStatus, { body: { otherAmountRequestId: String(doc._id), status: "AE" } }, stubs);
  assert.match(r.body.message, /already AE/);
  r = await call(OAC.updateLicenseOtherAmountStatus, { body: { otherAmountRequestId: String(doc._id), status: "AEE" } }, stubs);
  assert.strictEqual(doc.workStatusHistory.length, 2);
  assert.deepStrictEqual(r.body.data.workStatusHistory.map((h) => h.status), ["AE", "AEE"]);

  // amount request gate + link
  const linked = await withStubs([[OAC.store, "openOfFace", async () => doc]], () => OAC.assertOtherAmountsReady(FACE));
  assert.strictEqual(linked, doc);
  await OAC.linkOtherAmountToAmountRequest(doc, { _id: oid() }, EXEC);
  assert.ok(doc.amountRequestId);
  r = await call(OAC.updateLicenseOtherAmountStatus, { body: { otherAmountRequestId: String(doc._id), status: "EE" } }, stubs);
  assert.match(r.body.message, /cannot be changed/);
  assert.strictEqual(OA.toOtherAmountResponse(doc).canChangeStatus, false);
});

test("OA4 amount request gate: Pending / Rejected other amounts block; none → allowed; withdraw only Pending / Rejected", async () => {
  await assert.rejects(withStubs([[OAC.store, "openOfFace", async () => ({ status: "Pending" })]], () => OAC.assertOtherAmountsReady(FACE)), /waiting for CMD/);
  await assert.rejects(withStubs([[OAC.store, "openOfFace", async () => ({ status: "Rejected" })]], () => OAC.assertOtherAmountsReady(FACE)), /rejected/);
  assert.strictEqual(await OAC.assertOtherAmountsReady(FACE), null); // no DB → none

  const doc = mk({ _id: oid(), status: "Approved", persons: [] });
  let r = await call(OAC.withdrawLicenseOtherAmountRequest, { body: { otherAmountRequestId: String(doc._id) } }, [[LicenseOtherAmountRequest, "findById", () => doc]]);
  assert.strictEqual(r.code, 400);
  doc.status = "Rejected";
  r = await call(OAC.withdrawLicenseOtherAmountRequest, { body: { otherAmountRequestId: String(doc._id) } }, [[LicenseOtherAmountRequest, "findById", () => doc]]);
  assert.strictEqual(r.code, 200);
  assert.strictEqual(doc.status, "Withdrawn");
});

test("OA5 Excel rows: site-wise person columns, month-wise totals, person totals, person filter", () => {
  const appA = app({ applicationNumber: "APP-1" });
  const persons = OA.readOtherAmountPersons({ persons: PERSONS });
  const reqs = [
    { _id: oid(), licenseApplicationId: appA._id, mediaDetailId: FACE, mediaName: "B Site", status: "Approved", cmdApprovedAt: new Date(Date.UTC(2026, 11, 16)), persons, workStatus: "AE" },
    { _id: oid(), licenseApplicationId: appA._id, mediaDetailId: oid(), mediaName: "A Site", status: "Approved", cmdApprovedAt: new Date(Date.UTC(2026, 11, 20)),
      persons: [...persons.map((p) => (p.name === "ZO" ? { ...p, amount: 10000 } : p)), { name: "Kumar", amount: 1000 }], workStatus: "DC" },
    { _id: oid(), licenseApplicationId: appA._id, mediaDetailId: oid(), mediaName: "C Site", status: "Pending", persons },
  ];
  const out = X.buildOtherAmountExcelRows({ otherAmounts: reqs, apps: [appA] });
  assert.deepStrictEqual(out.columns, [...OA.DEFAULT_OTHER_AMOUNT_PERSONS, "Kumar"]);
  assert.strictEqual(out.sites.length, 2); // Pending excluded
  assert.strictEqual(out.sites[0][2], "A Site");
  assert.strictEqual(out.sites[0][out.sites[0].length - 1], 102000);
  assert.strictEqual(out.months.length, 1);
  assert.strictEqual(out.months[0][2], 2);
  assert.strictEqual(out.months[0][out.months[0].length - 1], 193000);
  const zo = out.persons.find((p) => p[1] === "ZO");
  assert.strictEqual(zo[4], 10000);
  assert.strictEqual(zo[3], 1);
  const filtered = X.buildOtherAmountExcelRows({ otherAmounts: reqs, apps: [appA] }, { person: "ae" });
  assert.strictEqual(filtered.sites.length, 1);
  // workbook builds with the extra sheets
  const buf = X.licenseWorkbook({ details: [], years: [], period: "All", otherAmounts: out });
  assert.ok(buf.length > 1000);
});

test("OA6 additional request: only after approval, not locked, one open at a time, no mandatory persons; Excel adds it to the site", async () => {
  const main = mk({ _id: oid(), mediaDetailId: FACE, licenseApplicationId: oid(), persons: OA.readOtherAmountPersons({ persons: PERSONS }), totalAmount: 91000,
    status: "Pending", approvalSteps: [], approvalHistory: [], workStatusHistory: [], amountRequestId: null });
  const stubs = (extras = []) => [[LicenseOtherAmountRequest, "findById", () => main], [OAC.store, "additionalOf", async () => extras]];
  const body = { parentRequestId: String(main._id), persons: [{ name: "AE", amount: 2000 }, { name: "Kumar", amount: 500 }] };
  let r = await call(OAC.saveLicenseOtherAmountRequest, { body }, stubs());
  assert.match(r.body.message, /after CMD approves/);
  main.status = "Approved";
  main.workStatus = "AE";
  r = await call(OAC.saveLicenseOtherAmountRequest, { body }, stubs([{ status: "Pending" }]));
  assert.match(r.body.message, /already open/);
  let created = null;
  r = await call(OAC.saveLicenseOtherAmountRequest, { body }, [...stubs(), [LicenseOtherAmountRequest, "create", async (d) => (created = { _id: oid(), ...d })]]);
  assert.strictEqual(r.code, 200, r.body.message);
  assert.strictEqual(created.totalAmount, 2500);
  assert.deepStrictEqual(created.persons.map((p) => p.name), ["AE", "Kumar"]);
  assert.strictEqual(created.sequence, 1);
  // approved extra → status options + approved total on the main
  const extra = { ...created, status: "Approved", cmdApprovedAt: new Date(Date.UTC(2027, 0, 5)) };
  const resp = OA.toOtherAmountResponse({ ...main, cmdApprovedAt: new Date(Date.UTC(2026, 11, 16)) }, [extra]);
  assert.strictEqual(resp.approvedTotalAmount, 93500);
  assert.ok(resp.statusOptions.includes("Kumar"));
  assert.strictEqual(resp.additionalRequests.length, 1);
  const x = X.buildOtherAmountExcelRows({ otherAmounts: [{ ...main, cmdApprovedAt: new Date(Date.UTC(2026, 11, 16)) }, extra] });
  assert.strictEqual(x.sites.length, 1);
  assert.strictEqual(x.sites[0][12], 1); // extra requests
  assert.strictEqual(x.sites[0][x.sites[0].length - 1], 93500);
  assert.strictEqual(x.months.length, 2); // Dec 2026 main, Jan 2027 extra
  main.amountRequestId = oid();
  r = await call(OAC.saveLicenseOtherAmountRequest, { body }, stubs());
  assert.match(r.body.message, /already sent/);
});
