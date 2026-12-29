// ✅ NEW — License Other Amount CMD approved mail (stage "otherAmount", PHP licenseCmdApproval.php).
// Models stubbed — no DB, no mail sent.
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const MediaOnboarding = require("../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema");
const LicenseApplication = require("../models/Admin/MediaOnboardingSchema/LicenseApplicationSchema");
const LicenseOtherAmountRequest = require("../models/Admin/MediaOnboardingSchema/LicenseOtherAmountRequestSchema");
const { buildLicenseOtherAmountMailPayload, sendLicenseCmdMail } = require("../controllers/Admin/MediaOnboardingController/LicenseMaster/licenseCmdMail");

const oid = () => new mongoose.Types.ObjectId();
const q = (v) => ({ sort() { return this; }, select() { return this; }, lean: async () => v, then: (ok, ko) => Promise.resolve(v).then(ok, ko) });
const withStubs = async (stubs, fn) => {
  const saved = stubs.map(([obj, key]) => [obj, key, obj[key]]);
  stubs.forEach(([obj, key, v]) => { obj[key] = v; });
  try { return await fn(); } finally { saved.forEach(([obj, key, v]) => { obj[key] = v; }); }
};

const MEDIA_ID = oid();
const FACE_ID = oid();
const APP_ID = oid();
const MAIN_ID = oid();
const media = { _id: MEDIA_ID, mediaDetails: [{ _id: FACE_ID, mediaCode: "ADINMDU050", mediaName: "Anna Nagar Junction", city: "Madurai", state: "Tamil Nadu", location: "Vaigai Road", mediaType: "Hoarding" }] };
const app = { _id: APP_ID, applicationNumber: "APP/2026/001", applicationType: 1, length: 20, breadth: 10, totalSqFt: 200, propertyOwners: [], documents: {},
  hoardingBoundary: { zone: "Zone 4", ward: "Ward 52", area: "", location: "", street: "" } };
const request = (extra = {}) => ({
  _id: oid(), mediaId: MEDIA_ID, mediaDetailId: FACE_ID, licenseApplicationId: APP_ID, mediaCode: "ADINMDU050", mediaName: "Anna Nagar Junction",
  persons: [{ name: "AE", amount: 2000, isDefault: true }, { name: "Councillor", amount: 500 }], totalAmount: 2500, status: "Approved",
  approvalSteps: [{ role: 1, status: "Approved", by: "Ramesh" }, { role: 3, status: "Approved", by: "CMD", remark: "ok" }],
  requestedBy: "Ramesh", requestedAt: new Date("2026-12-04T10:00:00Z"), cmdApprovedAt: new Date("2026-12-04T12:30:00Z"), remark: "zone office",
  ...extra,
});
const stubs = (parent = null, siblings = []) => [
  [MediaOnboarding, "findById", () => q(media)],
  [LicenseApplication, "findById", () => q(app)],
  [LicenseOtherAmountRequest, "findById", () => q(parent)],
  [LicenseOtherAmountRequest, "find", () => q(siblings)],
];

test("OAM1 main request → stage otherAmount, persons, total, application + hoarding boundary", async () => {
  const p = await withStubs(stubs(), () => buildLicenseOtherAmountMailPayload({ request: request() }));
  assert.strictEqual(p.mailtype, "licensecmdapproval");
  assert.strictEqual(p.data.stage, "otherAmount");
  assert.strictEqual(p.data.media.mediaCode, "ADINMDU050");
  assert.deepStrictEqual(p.data.otherAmount.persons, [{ name: "AE", amount: 2000 }, { name: "Councillor", amount: 500 }]);
  assert.strictEqual(p.data.otherAmount.totalAmount, 2500);
  assert.strictEqual(p.data.otherAmount.isAdditional, false);
  assert.strictEqual(p.data.otherAmount.previousApprovedTotal, 0);
  assert.strictEqual(p.data.application.applicationNumber, "APP/2026/001");
  assert.strictEqual(p.data.application.hoardingBoundary.zone, "Zone 4");
  assert.strictEqual(p.data.approvedBy, "CMD");
  assert.strictEqual(p.data.cmdRemark, "ok");
});

test("OAM2 additional request → previousApprovedTotal = approved main + earlier approved extras", async () => {
  const r = request({ parentRequestId: MAIN_ID, sequence: 2, persons: [{ name: "RI", amount: 700 }], totalAmount: 700 });
  const p = await withStubs(stubs({ _id: MAIN_ID, totalAmount: 10000, status: "Approved" }, [{ totalAmount: 1500 }]), () => buildLicenseOtherAmountMailPayload({ request: r }));
  assert.strictEqual(p.data.otherAmount.isAdditional, true);
  assert.strictEqual(p.data.otherAmount.sequence, 2);
  assert.strictEqual(p.data.otherAmount.totalAmount, 700);
  assert.strictEqual(p.data.otherAmount.previousApprovedTotal, 11500);
});

test("OAM3 mail switch off → not sent, no DB call", async () => {
  const prev = process.env.CMD_APPROVAL_MAIL;
  delete process.env.CMD_APPROVAL_MAIL;
  try {
    const m = await sendLicenseCmdMail({ stage: "otherAmount", request: request() });
    assert.strictEqual(m.sent, false);
    assert.strictEqual(m.stage, "otherAmount");
  } finally {
    if (prev !== undefined) process.env.CMD_APPROVAL_MAIL = prev;
  }
});

