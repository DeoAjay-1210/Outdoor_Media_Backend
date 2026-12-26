// ✅ NEW — License Renewal Application (applicationType 4): Step 1 with licenseId → CMD → receipt →
// amount request (licenseId linked) → issue renews the same License Master. Models stubbed — no DB.
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
delete process.env.RENTAL_EXECUTIVE_URL;
delete process.env.CMD_URL;
delete process.env.RENTAL_MANAGER_URL;
const LicenseApplication = require("../models/Admin/MediaOnboardingSchema/LicenseApplicationSchema");
const LicenseAmountRequest = require("../models/Admin/MediaOnboardingSchema/LicenseAmountRequestSchema");
const LicenseMaster = require("../models/Admin/MediaOnboardingSchema/LicenseMasterSchema");
const MediaOnboarding = require("../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema");
const C = require("../controllers/Admin/MediaOnboardingController/LicenseMaster/LicenseFlowController");
const V = require("../controllers/Admin/MediaOnboardingController/LicenseMaster/LicenseFlowViewController");
V.lookups.mediaFaces = async (ids) => [{ mediaDetails: ids.map((_id) => ({ _id, mediaType: "Hoarding" })) }]; // ✅ NEW — no DB
const H = require("../utils/licenseFlowHelpers");

const oid = () => new mongoose.Types.ObjectId();
const MEDIA_ID = oid();
const FACE_ID = oid();
const LICENSE_ID = oid();
const EXEC = { _id: oid(), userType: 1, userName: "Ramesh" };

const q = (v) => ({ sort() { return this; }, select() { return this; }, lean: async () => v, then: (ok, ko) => Promise.resolve(v).then(ok, ko) });
const mk = (o) => ({ ...o, saved: 0, async save() { this.saved += 1; return this; }, markModified() {} });
const mockRes = () => {
  const r = { status(c) { r.code = c; return r; }, json(j) { r.body = j; return r; } };
  return r;
};
const pdf = (fieldname) => ({ fieldname, originalname: `${fieldname}.pdf`, mimetype: "application/pdf", size: 1000 });
const processFile = (f) => ({ originalName: f.originalname, fileName: f.originalname, filePath: `https://cdn/${f.originalname}`, mimeType: f.mimetype, size: f.size, fileType: "pdf", uploadedAt: new Date() });
const withStubs = async (stubs, fn) => {
  const saved = stubs.map(([obj, key]) => [obj, key, obj[key]]);
  stubs.forEach(([obj, key, v]) => { obj[key] = v; });
  try { return await fn(); } finally { saved.forEach(([obj, key, v]) => { obj[key] = v; }); }
};
const call = async (fn, { body = {}, files = [], user = EXEC } = {}, stubs = []) => {
  const res = mockRes();
  await withStubs(stubs, () => fn({ body, files, user, processFile }, res));
  return res;
};

const ALL_DOCS = Object.keys(H.APPLICATION_DOCUMENTS).map(pdf);
const license = {
  _id: LICENSE_ID, mediaId: MEDIA_ID, mediaDetailId: FACE_ID, mediaCode: "ADINMDU050", mediaName: "Anna Nagar Junction", city: "Madurai",
  licenseApplicationId: oid(), licenseNumber: "LIC-2023-01", validFrom: null, licenseValidTill: new Date("2026-03-31T00:00:00Z"),
  propertyId: "PID-4455", lightingType: "Front Lit", length: 20, breadth: 10, width: 2, renewalCount: 0, licenseHistory: [],
};
const renewalBody = (extra = {}) => ({
  licenseId: String(LICENSE_ID), applicationNumber: "APP/2026/RN1", applicationAmount: "2500", noOfYears: "3",
  propertyOwners: JSON.stringify([{ name: "KK" }]), remark: "Renewal", ...extra,
});
const renewalApp = (extra = {}) => mk({
  _id: oid(), mediaId: MEDIA_ID, mediaDetailId: FACE_ID, mediaCode: "ADINMDU050", mediaName: "Anna Nagar Junction", city: "Madurai",
  applicationType: 4, licenseId: LICENSE_ID, cycle: 2, applicationNumber: "APP/2026/RN1", applicationAmount: 2500,
  propertyOwners: [{ name: "KK" }], noOfYears: 3, documents: {}, status: "Receipt Uploaded",
  approvalSteps: [], approvalHistory: [], createdBy: "Ramesh", createdAt: new Date("2026-12-09T10:00:00Z"), ...extra,
});
const amountBody = (extra = {}) => ({ financialYearAmounts: JSON.stringify({ "2026-2027": 20000 }), ...extra });

test("RA1 Step 1 renewal: licenseId → type 4, Pending to CMD, cycle, renewalOf, license defaults, new documents", async () => {
  let created = null;
  const stubs = [
    [LicenseMaster, "findById", () => q(license)],
    [LicenseApplication, "find", () => q([])],
    [LicenseAmountRequest, "findOne", () => q(null)],
    [LicenseApplication, "create", async (o) => (created = mk({ _id: oid(), ...o }))],
  ];
  const res = await call(C.saveLicenseApplication, { body: renewalBody(), files: ALL_DOCS }, stubs);
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  assert.strictEqual(res.body.message, "Renewal application sent for CMD approval");
  const d = res.body.data;
  assert.strictEqual(d.applicationType, 4);
  assert.strictEqual(d.applicationTypeName, "Renewal Application");
  assert.strictEqual(String(d.licenseId), String(LICENSE_ID));
  assert.strictEqual(d.cycle, 2);
  assert.strictEqual(d.status, "Pending");
  assert.strictEqual(d.nextAction, "Waiting for CMD approval (application)");
  assert.strictEqual(String(d.mediaDetailId), String(FACE_ID));
  assert.strictEqual(d.renewalOf.licenseNumber, "LIC-2023-01");
  assert.strictEqual(d.renewalOf.renewalCount, 0);
  // not sent → taken from the current license
  assert.strictEqual(created.propertyId, "PID-4455");
  assert.strictEqual(created.totalSqFt, 200);
  assert.strictEqual(created.approvalSteps.length, 2);
  for (const k of Object.keys(H.APPLICATION_DOCUMENTS)) assert.ok(d.documents[k], k);

  // sent values win over the license defaults
  const res2 = await call(C.saveLicenseApplication, { body: renewalBody({ propertyId: "PID-NEW", length: "10", breadth: "20" }), files: ALL_DOCS }, stubs);
  assert.strictEqual(res2.code, 200, JSON.stringify(res2.body));
  assert.strictEqual(created.propertyId, "PID-NEW");
  assert.strictEqual(created.totalSqFt, 200);
});

test("RA2 Step 1 renewal checks: documents, license, open renewal / amount request, face mismatch, old index", async () => {
  const base = [
    [LicenseMaster, "findById", () => q(license)],
    [LicenseApplication, "find", () => q([])],
    [LicenseAmountRequest, "findOne", () => q(null)],
  ];
  // documents are optional: only 2 uploaded → saved, the rest null
  let res = await call(C.saveLicenseApplication, { body: renewalBody(), files: ALL_DOCS.slice(0, 2) },
    [...base, [LicenseApplication, "create", async (o) => mk({ _id: oid(), ...o })]]);
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  assert.ok(res.body.data.documents.noObjectionPDF);
  assert.strictEqual(res.body.data.documents.topoSketchPDF, null);
  assert.strictEqual(res.body.data.documents.hoardingPlanPDF, null);

  res = await call(C.saveLicenseApplication, { body: renewalBody(), files: ALL_DOCS }, [[LicenseMaster, "findById", () => q(null)]]);
  assert.strictEqual(res.code, 404);
  assert.match(res.body.message, /License not found/);

  res = await call(C.saveLicenseApplication, { body: renewalBody({ licenseId: "abc" }), files: ALL_DOCS }, base);
  assert.match(res.body.message, /licenseId is not valid/);

  res = await call(C.saveLicenseApplication, { body: renewalBody({ licenseId: undefined, applicationType: "4" }), files: ALL_DOCS }, base);
  assert.match(res.body.message, /licenseId is required for a renewal application/);

  res = await call(C.saveLicenseApplication, { body: renewalBody({ mediaDetailId: String(oid()) }), files: ALL_DOCS }, base);
  assert.match(res.body.message, /mediaId \/ mediaDetailId do not match this license/);

  // an earlier renewal application not licensed yet blocks a second one
  const open = renewalApp({ status: "Pending" });
  res = await call(C.saveLicenseApplication, { body: renewalBody(), files: ALL_DOCS }, [
    [LicenseMaster, "findById", () => q(license)],
    [LicenseApplication, "find", () => q([open])],
    [LicenseAmountRequest, "exists", async () => null],
  ]);
  assert.strictEqual(res.code, 400);
  assert.match(res.body.message, /A renewal application is already open for this face \(Pending\)/);

  // a licensed earlier renewal does not block
  let created = null;
  res = await call(C.saveLicenseApplication, { body: renewalBody(), files: ALL_DOCS }, [
    [LicenseMaster, "findById", () => q({ ...license, renewalCount: 1 })],
    [LicenseApplication, "find", () => q([open])],
    [LicenseAmountRequest, "exists", async () => ({ _id: oid() })],
    [LicenseAmountRequest, "findOne", () => q(null)],
    [LicenseApplication, "create", async (o) => (created = mk({ _id: oid(), ...o }))],
  ]);
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  assert.strictEqual(created.cycle, 3);

  res = await call(C.saveLicenseApplication, { body: renewalBody(), files: ALL_DOCS }, [
    ...base.slice(0, 2),
    [LicenseAmountRequest, "findOne", () => q({ status: "Pending" })],
  ]);
  assert.match(res.body.message, /An amount request is already open for this face \(Pending\)/);

  // the old unique index still in the database → clear message
  res = await call(C.saveLicenseApplication, { body: renewalBody(), files: ALL_DOCS }, [
    ...base,
    [LicenseApplication, "create", async () => { const e = new Error("dup"); e.code = 11000; throw e; }],
  ]);
  assert.match(res.body.message, /database index on mediaDetailId must be updated/);
});

test("RA3 a new (type 1) application on a licensed face is still refused — renewal goes with licenseId", async () => {
  const res = await call(C.saveLicenseApplication, {
    body: { mediaId: String(MEDIA_ID), mediaDetailId: String(FACE_ID), applicationNumber: "A1", applicationAmount: "1", noOfYears: "1", propertyOwners: JSON.stringify([{ name: "KK" }]), length: "20", breadth: "10", width: "2" },
    files: Object.keys(H.APPLICATION_DOCUMENTS).map((k) => pdf(k)), // ✅ type 1 needs every document
  }, [
    [MediaOnboarding, "findById", () => q({ _id: MEDIA_ID, mediaDetails: [{ _id: FACE_ID, mediaCode: "ADINMDU050" }] })],
    [LicenseApplication, "findOne", () => q(null)],
    [LicenseMaster, "findOne", () => q(license)],
  ]);
  assert.strictEqual(res.code, 400);
  assert.match(res.body.message, /Application already exists for this face — use renewal/);
});

test("RA4 Step 3 / Step 4: receipt allowed; amount request links licenseId as a Renewal; checks", async () => {
  // receipt is taken for type 4 like type 1
  const approved = renewalApp({ status: "Approved" });
  let res = await call(C.saveLicenseApplicationReceipt, {
    body: { licenseApplicationId: String(approved._id), paymentType: "Online", receiptDate: "2026-12-10" }, files: [pdf("receiptPDF"), pdf("onlineReceiptPDF")],
  }, [[LicenseApplication, "findById", async () => approved]]);
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  assert.strictEqual(approved.status, "Receipt Uploaded");
  assert.strictEqual(approved.applicationStatus, "Not Uploaded"); // ✅ NEW — set automatically with the receipt

  const app = renewalApp({ applicationStatus: "Committee" }); // ✅ amount request needs Committee
  let created = null;
  const stubs = [
    [LicenseApplication, "findById", () => q(app)],
    [LicenseMaster, "findOne", () => q({ _id: LICENSE_ID })],
    [LicenseAmountRequest, "exists", async () => null],
    [LicenseAmountRequest, "findOne", () => q(null)],
    [LicenseAmountRequest, "create", async (o) => (created = mk({ _id: oid(), ...o }))],
  ];
  res = await call(C.saveLicenseAmountRequest, { body: amountBody({ licenseApplicationId: String(app._id) }) }, stubs);
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  assert.strictEqual(res.body.data.requestType, "Renewal");
  assert.strictEqual(String(res.body.data.licenseId), String(LICENSE_ID));
  assert.strictEqual(String(created.licenseApplicationId), String(app._id));

  // receipt first
  res = await call(C.saveLicenseAmountRequest, { body: amountBody({ licenseApplicationId: String(app._id) }) }, [
    [LicenseApplication, "findById", () => q(renewalApp({ status: "Approved" }))],
  ]);
  assert.match(res.body.message, /Application receipt not uploaded yet/);
  // the license it renews must still be the face's license
  res = await call(C.saveLicenseAmountRequest, { body: amountBody({ licenseApplicationId: String(app._id) }) }, [
    [LicenseApplication, "findById", () => q(app)],
    [LicenseMaster, "findOne", () => q({ _id: oid() })],
  ]);
  assert.match(res.body.message, /No license found for renewal/);
  // already licensed
  res = await call(C.saveLicenseAmountRequest, { body: amountBody({ licenseApplicationId: String(app._id) }) }, [
    [LicenseApplication, "findById", () => q(app)],
    [LicenseMaster, "findOne", () => q({ _id: LICENSE_ID })],
    [LicenseAmountRequest, "exists", async () => ({ _id: oid() })],
  ]);
  assert.match(res.body.message, /This renewal application is already licensed/);
});

test("RA5 Step 6: issuing the renewal request renews the same License Master (history + renewalCount)", async () => {
  const app = renewalApp({ propertyId: "PID-NEW", length: 10, breadth: 20, totalSqFt: 200 });
  const request = mk({
    _id: oid(), requestType: "Renewal", licenseApplicationId: app._id, licenseId: LICENSE_ID, mediaId: MEDIA_ID, mediaDetailId: FACE_ID,
    financialYearAmounts: [{ year: "2026-2027", amount: 20000 }], licenseAmount: 20000, otherAmounts: [], otherAmount: 0,
    flagAmountEnabled: 0, flagAmount: 0, totalAmount: 20000, status: "Approved",
  });
  const lic = mk({ ...license, licenseHistory: [] });
  const res = await call(C.issueLicense, {
    body: { amountRequestId: String(request._id), paymentType: "Online", licenseNumber: "LIC-2026-02", validTill: "2029-03-31" },
    files: [pdf("licensePDF"), pdf("onlineReceiptPDF")],
  }, [
    [LicenseAmountRequest, "findById", async () => request],
    [LicenseMaster, "findOne", async () => lic],
    [LicenseApplication, "findById", () => q(app)],
    [LicenseMaster.collection, "findOne", async () => ({ ...license })],
  ]);
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  assert.strictEqual(String(res.body.data.licenseId), String(LICENSE_ID));
  assert.strictEqual(res.body.data.licenseNumber, "LIC-2026-02");
  assert.strictEqual(res.body.data.renewalCount, 1);
  assert.strictEqual(res.body.data.licenseHistory.length, 1);
  assert.strictEqual(res.body.data.licenseHistory[0].licenseNumber, "LIC-2023-01");
  assert.strictEqual(res.body.data.propertyId, "PID-NEW");
  assert.strictEqual(request.status, "Licensed");
});

test("RA6 list / detail: an open renewal application shows its own stage; once licensed the face is licensed again", async () => {
  const first = renewalApp({ _id: oid(), applicationType: 1, licenseId: null, cycle: 1, status: "Receipt Uploaded", createdAt: new Date("2023-03-01T00:00:00Z") });
  const renewal = renewalApp({ status: "Pending" });
  const lic = { ...license, licenseStatus: 3 };
  const firstReq = { _id: oid(), requestType: "First", licenseApplicationId: first._id, mediaDetailId: FACE_ID, status: "Licensed", requestedAt: new Date("2023-03-10T00:00:00Z") };

  let res = await call(V.listLicenseApplications, { body: {} }, [
    [LicenseApplication, "find", () => q([renewal, first])],
    [LicenseMaster, "find", () => q([lic])],
    [LicenseAmountRequest, "find", () => q([firstReq])],
  ]);
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  let row = res.body.data.list[0];
  assert.strictEqual(String(row.licenseApplicationId), String(renewal._id));
  assert.strictEqual(row.applicationType, 4);
  assert.strictEqual(row.renewalApplicationOpen, true);
  assert.strictEqual(row.stage, "application");
  assert.strictEqual(row.status, "Pending");
  assert.strictEqual(row.nextAction, "Waiting for CMD approval (application)");
  assert.strictEqual(String(row.currentLicense.licenseId), String(LICENSE_ID));

  // renewal licensed → licensed again
  const renewalReq = { _id: oid(), requestType: "Renewal", licenseApplicationId: renewal._id, licenseId: LICENSE_ID, mediaDetailId: FACE_ID, status: "Licensed", requestedAt: new Date("2026-12-12T00:00:00Z") };
  res = await call(V.listLicenseApplications, { body: {} }, [
    [LicenseApplication, "find", () => q([first, renewal])],
    [LicenseMaster, "find", () => q([{ ...license, licenseStatus: 1 }])],
    [LicenseAmountRequest, "find", () => q([renewalReq, firstReq])],
  ]);
  row = res.body.data.list[0];
  assert.strictEqual(row.renewalApplicationOpen, false);
  assert.strictEqual(row.stage, "licensed");

  // detail by face: newest application, every application, both in the timeline
  res = await call(V.getLicenseApplicationDetail, { body: { mediaDetailId: String(FACE_ID) } }, [
    [LicenseApplication, "find", () => q([first, renewal])],
    [LicenseMaster, "findOne", () => q(lic)],
    [LicenseAmountRequest, "find", () => q([firstReq])],
  ]);
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  const d = res.body.data;
  assert.strictEqual(String(d.application.licenseApplicationId), String(renewal._id));
  assert.strictEqual(d.applications.length, 2);
  assert.strictEqual(d.mediaType, "Hoarding"); // ✅ NEW
  assert.strictEqual(d.stage, "application");
  const actions = d.timeline.map((t) => t.action);
  assert.ok(actions.includes("Application created") && actions.includes("Renewal application created"), JSON.stringify(actions));
});
