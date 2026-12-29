// ✅ NEW — License flow applicationType 2 (Renewal: no application approval) / 3 (Existing: no approval,
// license saved at once + edit). Models stubbed — no DB.
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
// ✅ NEW — never post to the real chat spaces from tests
delete process.env.RENTAL_EXECUTIVE_URL;
delete process.env.CMD_URL;
delete process.env.RENTAL_MANAGER_URL;
const LicenseApplication = require("../models/Admin/MediaOnboardingSchema/LicenseApplicationSchema");
const LicenseAmountRequest = require("../models/Admin/MediaOnboardingSchema/LicenseAmountRequestSchema");
const LicenseMaster = require("../models/Admin/MediaOnboardingSchema/LicenseMasterSchema");
const MediaOnboarding = require("../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema");
const C = require("../controllers/Admin/MediaOnboardingController/LicenseMaster/LicenseFlowController");
const V = require("../controllers/Admin/MediaOnboardingController/LicenseMaster/LicenseFlowViewController");
const H = require("../utils/licenseFlowHelpers");
const { buildLicenseCmdMailPayload } = require("../controllers/Admin/MediaOnboardingController/LicenseMaster/licenseCmdMail");

const oid = () => new mongoose.Types.ObjectId();
const MEDIA_ID = oid();
const FACE_ID = oid();
const EXEC = { _id: oid(), userType: 1, userName: "Ramesh" };
const CMD = { _id: oid(), userType: 3, userName: "CMD" };

const q = (v) => ({ sort() { return this; }, select() { return this; }, lean: async () => v, then: (ok, ko) => Promise.resolve(v).then(ok, ko) });
const mk = (o) => ({ ...o, saved: 0, async save() { this.saved += 1; return this; }, markModified() {} });
const mockRes = () => {
  const r = { status(c) { r.code = c; return r; }, json(j) { r.body = j; return r; } };
  return r;
};
const pdf = (fieldname, name = `${fieldname}.pdf`) => ({ fieldname, originalname: name, mimetype: name.endsWith(".pdf") ? "application/pdf" : "image/png", size: 1000 });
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

const media = { _id: MEDIA_ID, mediaDetails: [{ _id: FACE_ID, mediaCode: "ADINMDU050", mediaName: "Anna Nagar Junction", city: "Madurai", mediaType: "Hoarding" }] };
const appBody = {
  mediaId: String(MEDIA_ID), mediaDetailId: String(FACE_ID), applicationNumber: "APP/2026/001", applicationAmount: "5000",
  applicationType: "1", propertyId: "PID-4455", lightingType: "Front Lit", length: "20", breadth: "10", width: "2",
  propertyOwners: JSON.stringify([{ name: "Kumar" }, { name: " Selvi " }, { name: "" }]), noOfYears: "3",
};
const pendingApp = (extra = {}) => mk({
  _id: oid(), mediaId: MEDIA_ID, mediaDetailId: FACE_ID, mediaCode: "ADINMDU050", mediaName: "Anna Nagar Junction", city: "Madurai",
  applicationNumber: "APP/2026/001", applicationAmount: 5000, applicationType: 1, propertyId: "PID-4455", lightingType: "Front Lit",
  length: 20, breadth: 10, width: 2, totalSqFt: 200, propertyOwners: [{ name: "Kumar" }], noOfYears: 3,
  documents: { noObjectionPDF: null, electricalStabilityPDF: null, topoSketchPDF: null, siteStabilityPDF: null, hoardingPlanPDF: null },
  status: "Pending", approvalSteps: H.submittedSteps(EXEC, new Date()), approvalHistory: [], resubmitCount: 0,
  createdBy: "Ramesh", createdAt: new Date(), ...extra,
});
const approvedReq = (extra = {}) => mk({
  _id: oid(), requestType: "First", licenseApplicationId: oid(), licenseId: null, mediaId: MEDIA_ID, mediaDetailId: FACE_ID,
  mediaCode: "ADINMDU050", mediaName: "Anna Nagar Junction", city: "Madurai",
  financialYearAmounts: [{ year: "2026-2027", amount: 20000 }, { year: "2027-2028", amount: 20000 }, { year: "2028-2029", amount: 20000 }],
  licenseAmount: 60000, otherAmounts: [{ name: "Ravi", phoneNumber: "9876543210", amount: 10000, distribution: [] }], otherAmount: 10000,
  flagAmountEnabled: 1, flagAmount: 5000, flagAmountPDF: null, totalAmount: 75000,
  status: "Approved", approvalSteps: [], approvalHistory: [], requestedBy: "Ramesh", requestedAt: new Date(), ...extra,
});

const amountBody = (extra = {}) => ({
  financialYearAmounts: JSON.stringify({ "2026-2027": 20000, "2027-2028": 20000, "2028-2029": 20000 }),
  otherAmounts: JSON.stringify([{ name: "Ravi", phoneNumber: "9876543210", amount: 10000, distribution: [{ name: "A", amount: 6000 }, { name: "B", amount: 4000 }] }]),
  flagAmountEnabled: "1", flagAmount: "5000", ...extra,
});
const issueBody = (r, extra = {}) => ({ amountRequestId: String(r._id), paymentType: "DD", licenseNumber: "LIC/CHN/2026/123", validTill: "2029-03-31", ...extra });

test("LT1 type 2 Renewal: saved without approval → amount request (Renewal) → issue creates the license; receipt not needed", async () => {
  let created = null;
  const createStubs = [
    [MediaOnboarding, "findById", () => q(media)],
    [LicenseApplication, "findOne", () => q(null)],
    [LicenseMaster, "findOne", () => q(null)],
    [LicenseApplication, "create", async (o) => (created = mk({ _id: oid(), ...o }))],
  ];
  let res = await call(C.saveLicenseApplication, { body: { ...appBody, applicationType: "2" } }, createStubs);
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  assert.strictEqual(res.body.message, "Renewal application saved");
  assert.strictEqual(res.body.data.status, "Saved");
  assert.strictEqual(res.body.data.applicationTypeName, "Renewal");
  assert.deepStrictEqual(res.body.data.approvalSteps, []);
  assert.strictEqual(res.body.data.nextAction, "Send amount request");

  res = await call(C.saveLicenseApplication, { body: { licenseApplicationId: String(created._id), propertyId: "PID-9" } }, [
    [LicenseApplication, "findById", () => q(created)], [LicenseAmountRequest, "exists", async () => null],
  ]);
  assert.strictEqual(res.body.message, "Renewal application updated");
  assert.strictEqual(res.body.data.status, "Saved");
  assert.deepStrictEqual(res.body.data.approvalHistory.map((h) => h.actionLabel), ["Edited"]);
  res = await call(C.saveLicenseApplication, { body: { licenseApplicationId: String(created._id), propertyId: "PID-8" } }, [
    [LicenseApplication, "findById", () => q(created)], [LicenseAmountRequest, "exists", async () => ({ _id: oid() })],
  ]);
  assert.match(res.body.message, /Renewal application cannot be edited after the amount request is sent/);
  res = await call(C.saveLicenseApplication, { body: { licenseApplicationId: String(created._id), applicationType: 1 } }, [[LicenseApplication, "findById", () => q(created)]]);
  assert.match(res.body.message, /applicationType cannot be changed/);
  res = await call(C.saveLicenseApplicationReceipt, { body: { licenseApplicationId: String(created._id), receiptDate: "2026-12-06" }, files: [pdf("receiptPDF")] }, [[LicenseApplication, "findById", () => q(created)]]);
  assert.match(res.body.message, /Receipt is not needed for applicationType 2 \/ 3/);

  // ✅ NEW — type 2 starts at Application Status "Not Uploaded"; the amount request needs Committee
  assert.strictEqual(created.applicationStatus, "Not Uploaded");
  res = await call(C.saveLicenseAmountRequest, { body: amountBody({ licenseApplicationId: String(created._id), flagAmountEnabled: 0 }) }, [
    [LicenseApplication, "findById", () => q(created)],
  ]);
  assert.match(res.body.message, /change it to Committee/);
  created.applicationStatus = "Committee";

  res = await call(C.saveLicenseAmountRequest, { body: amountBody({ licenseApplicationId: String(created._id), flagAmountEnabled: 0 }) }, [
    [LicenseApplication, "findById", () => q(created)], [LicenseMaster, "findOne", () => q(null)],
    [LicenseAmountRequest, "findOne", () => q(null)], [LicenseAmountRequest, "create", async (o) => mk({ _id: oid(), ...o })],
  ]);
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  assert.strictEqual(res.body.data.requestType, "Renewal");
  assert.strictEqual(res.body.data.licenseId, null);

  const r = approvedReq({ requestType: "Renewal", licenseId: null, licenseApplicationId: created._id, flagAmountEnabled: 0, flagAmount: 0 });
  res = await call(C.issueLicense, { body: issueBody(r, { paymentType: "Online" }), files: [pdf("licensePDF"), pdf("onlineReceiptPDF")] }, [
    [LicenseAmountRequest, "findById", () => q(r)], [LicenseMaster, "findOne", () => q(null)],
    [LicenseApplication, "findById", () => q(created)], [LicenseMaster.prototype, "save", async function () { return this; }],
  ]);
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  assert.strictEqual(res.body.data.requestType, "Renewal");
  assert.strictEqual(res.body.data.renewalCount, 0);
  assert.strictEqual(r.status, "Licensed");
  assert.deepStrictEqual(V.faceStage(created, null, null), { stage: "amount", status: "Saved", nextAction: "Send amount request" });
});

const existingBody = (extra = {}) => ({
  ...appBody, applicationType: "3",
  financialYearAmounts: '{"2024-2025":18000,"2025-2026":18000,"2026-2027":18000}',
  otherAmounts: '[{"name":"Ravi","amount":10000}]',
  flagAmountEnabled: "1", flagAmount: "5000", paymentType: "DD",
  licenseNumber: "LIC/CBE/2024/088", validFrom: "2024-04-01", validTill: "2027-03-31",
  receiptNumber: "RCPT-501", receiptDate: "2024-03-20", ...extra,
});
// ✅ New (1) / Existing (3): every application document is mandatory
const APP_DOCS = Object.keys(H.APPLICATION_DOCUMENTS).map((k) => pdf(k));
const existingFiles = [...APP_DOCS, pdf("licensePDF"), pdf("ddPDF"), pdf("flagAmountPDF"), pdf("receiptPDF")];

test("LT2 type 3 Existing create: application + Licensed request + License Master at once, no approval; checks", async () => {
  let app = null;
  let request = null;
  let license = null;
  const stubs = [
    [MediaOnboarding, "findById", () => q(media)],
    [LicenseApplication, "findOne", () => q(null)],
    [LicenseMaster, "findOne", () => q(null)],
    [LicenseApplication, "create", async (o) => (app = mk({ _id: oid(), ...o }))],
    [LicenseAmountRequest, "create", async (o) => (request = mk({ _id: oid(), ...o }))],
    [LicenseMaster.prototype, "save", async function () { license = this; return this; }],
  ];
  let res = await call(C.saveLicenseApplication, { body: existingBody(), files: existingFiles }, stubs);
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  const d = res.body.data;
  assert.strictEqual(res.body.message, "Existing license saved");
  assert.strictEqual(d.application.status, "Existing");
  assert.strictEqual(d.application.applicationTypeName, "Existing");
  assert.deepStrictEqual(d.application.approvalSteps, []);
  assert.strictEqual(d.application.receipt.receiptNumber, "RCPT-501");
  assert.strictEqual(d.amountRequest.requestType, "Existing");
  assert.strictEqual(d.amountRequest.status, "Licensed");
  assert.deepStrictEqual([d.amountRequest.licenseAmount, d.amountRequest.otherAmount, d.amountRequest.flagAmount, d.amountRequest.totalAmount], [54000, 10000, 5000, 69000]);
  assert.strictEqual(d.license.licenseNumber, "LIC/CBE/2024/088");
  assert.strictEqual(d.license.paymentType, "DD");
  assert.strictEqual(d.license.ddPDF.originalName, "ddPDF.pdf");
  assert.strictEqual(d.license.flagAmountPDF.originalName, "flagAmountPDF.pdf");
  assert.strictEqual(d.license.applicationNumber, "APP/2026/001");
  assert.strictEqual(d.license.totalAmount, 69000);
  assert.ok(license && String(request.issuedLicenseId) === String(license._id));
  assert.strictEqual(d.license.licenseStatus, 1);

  // ✅ validFrom is optional — not sent → saved with validFrom null
  res = await call(C.saveLicenseApplication, { body: existingBody({ validFrom: undefined }), files: existingFiles }, stubs);
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  assert.strictEqual(res.body.data.license.validFrom, null);

  const bad = [
    [{ licenseNumber: "" }, existingFiles, /licenseNumber is required \(applicationType 3\)/],
    [{ financialYearAmounts: undefined }, existingFiles, /financialYearAmounts is required \(applicationType 3\)/],
    [{}, [...APP_DOCS, pdf("ddPDF"), pdf("flagAmountPDF")], /licensePDF is required \(applicationType 3\)/],
    [{}, [...APP_DOCS, pdf("licensePDF"), pdf("flagAmountPDF")], /ddPDF is required for DD/],
    [{}, [...APP_DOCS, pdf("licensePDF"), pdf("ddPDF")], /flagAmountPDF is required when flagAmountEnabled is 1/],
    [{ validTill: "2024-01-01" }, existingFiles, /validTill must be after validFrom/],
    [{ paymentType: "Cash" }, existingFiles, /paymentType must be Online or DD/],
    [{ applicationType: "5" }, existingFiles, /applicationType must be 1 \(New\), 2 \(Renewal\), 3 \(Existing\) or 4 \(Renewal Application\)/], // ✅ 4 is now the Renewal Application
  ];
  for (const [extra, files, rx] of bad) {
    res = await call(C.saveLicenseApplication, { body: existingBody(extra), files }, stubs);
    assert.strictEqual(res.code, 400, `${rx}: ${JSON.stringify(res.body)}`);
    assert.match(res.body.message, rx);
  }
  res = await call(C.saveLicenseAmountRequest, { body: amountBody({ licenseApplicationId: String(app._id) }) }, [[LicenseApplication, "findById", () => q(app)]]);
  assert.match(res.body.message, /Existing license — use renewal \(licenseId\)/);
});

test("LT3 type 3 Existing edit: application + request + license updated, history Edited; blocked after renewal", async () => {
  const app = pendingApp({ applicationType: 3, status: "Existing", approvalSteps: [], remark: "" });
  const request = mk({
    _id: oid(), requestType: "Existing", licenseApplicationId: app._id, mediaId: MEDIA_ID, mediaDetailId: FACE_ID,
    financialYearAmounts: [{ year: "2024-2025", amount: 18000 }, { year: "2025-2026", amount: 18000 }, { year: "2026-2027", amount: 18000 }],
    licenseAmount: 54000, otherAmounts: [{ name: "Ravi", amount: 10000, distribution: [] }], otherAmount: 10000,
    flagAmountEnabled: 1, flagAmount: 5000, flagAmountPDF: { filePath: "https://cdn/flag.pdf" }, totalAmount: 69000, status: "Licensed",
  });
  const license = mk({
    _id: oid(), mediaId: MEDIA_ID, mediaDetailId: FACE_ID, licenseNumber: "LIC/CBE/2024/088", paymentType: "DD",
    ddPDF: { filePath: "https://cdn/dd.pdf" }, licensePDF: { filePath: "https://cdn/lic.pdf" }, flagAmountPDF: { filePath: "https://cdn/flag.pdf" },
    validFrom: new Date("2024-04-01"), licenseValidTill: new Date("2027-03-31"), licenseStatus: 1, renewalCount: 0, licenseHistory: [],
  });
  const stubs = [
    [LicenseApplication, "findById", () => q(app)],
    [LicenseAmountRequest, "findOne", () => q(request)],
    [LicenseMaster, "findOne", () => q(license)],
    [LicenseAmountRequest, "exists", async () => null],
  ];
  let res = await call(C.saveLicenseApplication, {
    body: { licenseApplicationId: String(app._id), licenseNumber: "LIC/CBE/2024/089", validTill: "2027-06-30", financialYearAmounts: '{"2024-2025":18000,"2025-2026":20000,"2026-2027":20000}', remark: "License number corrected" },
    files: [pdf("licensePDF", "new-lic.pdf")],
  }, stubs);
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  const d = res.body.data;
  assert.strictEqual(res.body.message, "Existing license updated");
  assert.deepStrictEqual([...d.changedFields].sort(), ["financialYearAmounts", "licenseNumber", "licensePDF", "remark", "validTill"]);
  assert.strictEqual(d.license.licenseNumber, "LIC/CBE/2024/089");
  assert.strictEqual(d.license.licensePDF.originalName, "new-lic.pdf");
  assert.strictEqual(new Date(d.license.validTill).toISOString().slice(0, 10), "2027-06-30");
  assert.deepStrictEqual([d.amountRequest.licenseAmount, d.amountRequest.totalAmount, d.license.totalAmount], [58000, 73000, 73000]);
  assert.strictEqual(d.application.status, "Existing");
  assert.deepStrictEqual(d.application.approvalHistory.map((h) => h.actionLabel), ["Edited"]);
  assert.strictEqual(request.issuedLicenseNumber, "LIC/CBE/2024/089");
  assert.strictEqual(license.saved, 1);

  res = await call(C.saveLicenseApplication, { body: { licenseApplicationId: String(app._id) } }, stubs);
  assert.strictEqual(res.body.message, "No changes to update");
  res = await call(C.saveLicenseApplication, { body: { licenseApplicationId: String(app._id), paymentType: "Online", validTill: "2020-01-01" } }, stubs);
  assert.match(res.body.message, /validTill must be after validFrom/);
  res = await call(C.saveLicenseApplication, { body: { licenseApplicationId: String(app._id), licenseNumber: "X" } }, [
    stubs[0], stubs[1], stubs[2], [LicenseAmountRequest, "exists", async () => ({ _id: oid() })],
  ]);
  assert.match(res.body.message, /Existing license already renewed — cannot edit/);
});
