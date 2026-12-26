// ✅ NEW — Hoarding Boundary Details (zone / ward / area / location / street) on the license
// application: body reader, create / edit (changedFields), response shape, CMD mail block. No DB.
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
delete process.env.RENTAL_EXECUTIVE_URL;
delete process.env.CMD_URL;
delete process.env.RENTAL_MANAGER_URL;
const LicenseApplication = require("../models/Admin/MediaOnboardingSchema/LicenseApplicationSchema");
const LicenseMaster = require("../models/Admin/MediaOnboardingSchema/LicenseMasterSchema");
const MediaOnboarding = require("../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema");
const C = require("../controllers/Admin/MediaOnboardingController/LicenseMaster/LicenseFlowController");
const H = require("../utils/licenseFlowHelpers");

const oid = () => new mongoose.Types.ObjectId();
const MEDIA_ID = oid();
const FACE_ID = oid();
const EXEC = { _id: oid(), userType: 1, userName: "Ramesh" };

const q = (v) => ({ sort() { return this; }, select() { return this; }, lean: async () => v, then: (ok, ko) => Promise.resolve(v).then(ok, ko) });
const mk = (o) => ({ ...o, async save() { return this; }, markModified() {} });
const mockRes = () => {
  const r = { status(c) { r.code = c; return r; }, json(j) { r.body = j; return r; } };
  return r;
};
const pdf = (fieldname) => ({ fieldname, originalname: `${fieldname}.pdf`, mimetype: "application/pdf", size: 1000 });
const processFile = (f) => ({ originalName: f.originalname, fileName: f.originalname, filePath: `https://cdn/${f.originalname}`, mimeType: f.mimetype, size: f.size, fileType: "pdf", uploadedAt: new Date() });
const call = async (fn, { body = {}, files = [] } = {}, stubs = []) => {
  const saved = stubs.map(([obj, key]) => [obj, key, obj[key]]);
  stubs.forEach(([obj, key, v]) => { obj[key] = v; });
  const res = mockRes();
  try { await fn({ body, files, user: EXEC, params: {}, processFile }, res); } finally { saved.forEach(([obj, key, v]) => { obj[key] = v; }); }
  return res;
};

const media = { _id: MEDIA_ID, mediaDetails: [{ _id: FACE_ID, mediaCode: "ADINMDU050", mediaName: "Anna Nagar", city: "Madurai" }] };
const BOUNDARY = { zone: "Zone 5", ward: " Ward 12 ", area: "Anna Nagar", location: "Near bus stand", street: "100 Feet Road" };
const appBody = {
  mediaId: String(MEDIA_ID), mediaDetailId: String(FACE_ID), applicationNumber: "APP/1", applicationAmount: "5000",
  applicationType: "1", propertyId: "PID-1", lightingType: "Front Lit", length: "20", breadth: "10", width: "2",
  propertyOwners: JSON.stringify([{ name: "Kumar" }]), noOfYears: "3",
};

test("HB1 readHoardingBoundary: JSON / object / form-data keys, trimmed; not sent → undefined; bad → 400", () => {
  assert.strictEqual(H.readHoardingBoundary({}), undefined);
  assert.deepStrictEqual(H.readHoardingBoundary({ hoardingBoundary: JSON.stringify(BOUNDARY) }), {
    zone: "Zone 5", ward: "Ward 12", area: "Anna Nagar", location: "Near bus stand", street: "100 Feet Road",
  });
  assert.deepStrictEqual(H.readHoardingBoundary({ hoardingBoundary: { zone: "Z1" } }), { zone: "Z1", ward: "", area: "", location: "", street: "" });
  assert.deepStrictEqual(H.readHoardingBoundary({ "hoardingBoundary[ward]": "W3" }), { zone: "", ward: "W3", area: "", location: "", street: "" });
  assert.throws(() => H.readHoardingBoundary({ hoardingBoundary: "[1]" }), /hoardingBoundary must be an object/);
  assert.throws(() => H.readHoardingBoundary({ hoardingBoundary: "{bad" }), /must be valid JSON/);
  assert.deepStrictEqual(H.plainHoardingBoundary(null), { zone: "", ward: "", area: "", location: "", street: "" });
});

test("HB2 create saves hoardingBoundary and returns it; old records without it read empty", async () => {
  let created = null;
  const stubs = [
    [MediaOnboarding, "findById", () => q(media)],
    [LicenseApplication, "findOne", () => q(null)],
    [LicenseMaster, "findOne", () => q(null)],
    [LicenseApplication, "create", async (o) => (created = mk({ _id: oid(), ...o }))],
  ];
  const files = Object.keys(H.APPLICATION_DOCUMENTS).map(pdf);
  const res = await call(C.saveLicenseApplication, { body: { ...appBody, hoardingBoundary: JSON.stringify(BOUNDARY) }, files }, stubs);
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  assert.strictEqual(created.hoardingBoundary.ward, "Ward 12");
  assert.strictEqual(res.body.data.hoardingBoundary.street, "100 Feet Road");

  const old = C.toApplicationResponse({ _id: oid(), status: "Pending" });
  assert.deepStrictEqual(old.hoardingBoundary, { zone: "", ward: "", area: "", location: "", street: "" });
});

test("HB3 edit: a changed boundary is listed in changedFields; the same boundary is not", async () => {
  const doc = mk({
    _id: oid(), mediaId: MEDIA_ID, mediaDetailId: FACE_ID, applicationType: 1, status: "Pending",
    propertyOwners: [{ name: "Kumar" }], hoardingBoundary: { zone: "Zone 5", ward: "Ward 12", area: "", location: "", street: "" },
    approvalSteps: [], approvalHistory: [],
  });
  const stubs = [[LicenseApplication, "findById", async () => doc]];
  let res = await call(C.saveLicenseApplication, {
    body: { licenseApplicationId: String(doc._id), hoardingBoundary: { zone: "Zone 5", ward: "Ward 12" } },
  }, stubs);
  assert.deepStrictEqual(res.body.data.changedFields, []);

  res = await call(C.saveLicenseApplication, {
    body: { licenseApplicationId: String(doc._id), hoardingBoundary: JSON.stringify({ ...BOUNDARY, ward: "Ward 13" }) },
  }, stubs);
  assert.deepStrictEqual(res.body.data.changedFields, ["hoardingBoundary"]);
  assert.strictEqual(res.body.data.hoardingBoundary.ward, "Ward 13");
});

test("HB-chat application chat: Hoarding Boundary one line per field (Zone -> …), empty fields skipped", async () => {
  const { licenseChatText } = require("../controllers/Admin/MediaOnboardingController/LicenseMaster/licenseChat");
  const text = await licenseChatText("application", { application: { mediaName: "Gemini flyover", mediaCode: "ADINCHN0003", applicationNumber: "APP1",
    propertyOwners: [], hoardingBoundary: { zone: "Chennai", ward: "Anna Nagar", area: "", location: "Madurai", street: "Mela Ponnagaram" } } });
  assert.match(text, /\nHoarding Boundary:\nZone -> Chennai\nWard -> Anna Nagar\nLocation -> Madurai\nStreet -> Mela Ponnagaram\n/);
  assert.doesNotMatch(text, /Area ->/);
});
