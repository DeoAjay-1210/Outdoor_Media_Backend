// ✅ NEW — License flow (Step 1–8): application → CMD → receipt → amount request → CMD → license issue,
// list / detail. Models stubbed — no DB.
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
// ✅ NEW — face mediaType lookup without a DB: every face is a "Hoarding" unless a test sets lookupFaces
let lookupFaces = null;
V.lookups.mediaFaces = async (ids) => lookupFaces || [{ mediaDetails: ids.map((_id) => ({ _id, mediaType: "Hoarding" })) }];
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
// ✅ New (1) / Existing (3): every application document is mandatory
const APP_DOCS = () => Object.keys(H.APPLICATION_DOCUMENTS).map((k) => pdf(k));
const processFile = (f) => ({ originalName: f.originalname, fileName: f.originalname, filePath: `https://cdn/${f.originalname}`, mimeType: f.mimetype, size: f.size, fileType: "pdf", uploadedAt: new Date() });

const withStubs = async (stubs, fn) => {
  const saved = stubs.map(([obj, key]) => [obj, key, obj[key]]);
  stubs.forEach(([obj, key, v]) => { obj[key] = v; });
  try { return await fn(); } finally { saved.forEach(([obj, key, v]) => { obj[key] = v; }); }
};
const call = async (fn, { body = {}, files = [], user = EXEC, params = {} } = {}, stubs = []) => {
  const res = mockRes();
  await withStubs(stubs, () => fn({ body, files, user, params, processFile }, res));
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

// ── helpers ──────────────────────────────────────────────────
test("LF1 helpers: financialYearAmounts / otherAmounts / flag / totals / action", () => {
  assert.deepStrictEqual(H.readFinancialYearAmounts({ financialYearAmounts: '{"2027-2028":20000,"2026-2027":"20000"}' }), [
    { year: "2026-2027", amount: 20000 }, { year: "2027-2028", amount: 20000 },
  ]);
  assert.deepStrictEqual(H.readFinancialYearAmounts({ "financialYearAmounts[2026-2027]": "15000" }), [{ year: "2026-2027", amount: 15000 }]);
  assert.strictEqual(H.readFinancialYearAmounts({}), undefined);
  assert.throws(() => H.readFinancialYearAmounts({ financialYearAmounts: { "2026-2028": 1 } }), /key must be like 2026-2027/);
  assert.throws(() => H.readFinancialYearAmounts({ financialYearAmounts: { "2026-2027": 0 } }), /must be more than 0/);
  assert.throws(() => H.readFinancialYearAmounts({ financialYearAmounts: { "2026-2027": 1, "2027-2028": 1, "2028-2029": 1, "2029-2030": 1 } }), /max 3 years/);

  const other = H.readOtherAmounts({ otherAmounts: JSON.stringify([{ name: "Ravi", phoneNumber: "9876543210", amount: 10000, distribution: [{ name: "A", amount: 6000 }, { name: "B", amount: 4000 }] }]) });
  assert.strictEqual(other[0].distribution.length, 2);
  // ✅ a distribution may be less than the amount, but never more
  assert.doesNotThrow(() => H.readOtherAmounts({ otherAmounts: [{ name: "Ravi", amount: 10000, distribution: [{ name: "A", amount: 9000 }] }] }));
  assert.throws(() => H.readOtherAmounts({ otherAmounts: [{ name: "Ravi", amount: 10000, distribution: [{ name: "A", amount: 6000 }, { name: "B", amount: 5000 }] }] }), /otherAmounts\[0\]: .*\(11000\) cannot be more than the total amount \(10000\)/);
  assert.throws(() => H.readOtherAmounts({ otherAmounts: [{ amount: 10 }] }), /otherAmounts\[0\]: name and total amount are required/);
  assert.throws(() => H.readOtherAmounts({ otherAmounts: [{ name: "R", amount: 10, phoneNumber: "123" }] }), /phoneNumber must be 10 digits/);

  assert.deepStrictEqual(H.readFlag({ flagAmountEnabled: "1", flagAmount: "5000" }), { flagAmountEnabled: 1, flagAmount: 5000 });
  assert.deepStrictEqual(H.readFlag({ flagAmountEnabled: 0, flagAmount: 5000 }), { flagAmountEnabled: 0, flagAmount: 0 });
  assert.throws(() => H.readFlag({ flagAmountEnabled: 1 }), /flagAmount is required when flagAmountEnabled is 1/);

  assert.deepStrictEqual(H.amountTotals({ financialYearAmounts: [{ amount: 20000 }, { amount: 40000 }], otherAmounts: [{ amount: 10000 }], flagAmountEnabled: 1, flagAmount: 5000 }), { licenseAmount: 60000, otherAmount: 10000, gstAmount: 0, totalAmount: 75000 });
  // ✅ NEW — demand example: 67,500 + LWF 675 + GST 12,150 + application fee 2,000 = 82,325
  assert.deepStrictEqual(H.amountTotals({ financialYearAmounts: [{ amount: 67500 }], gstEnabled: 1, lwfAmount: 675, applicationFeeAmount: 2000 }), { licenseAmount: 67500, otherAmount: 0, gstAmount: 12150, totalAmount: 82325 });
  assert.strictEqual(H.readAction({ action: "2" }), 2);
  for (const a of ["approve", 3, "", undefined]) assert.throws(() => H.readAction({ action: a }), /action must be 1 \(approve\) or 2 \(reject\)/);
});

// ── Step 1 ───────────────────────────────────────────────────
test("LF2 Step 1 create: PDFs required, owners cleaned, sqft, steps; role / duplicate / PDF checks", async () => {
  let created = null;
  const stubs = [
    [MediaOnboarding, "findById", () => q(media)],
    [LicenseApplication, "findOne", () => q(null)],
    [LicenseMaster, "findOne", () => q(null)],
    [LicenseApplication, "create", async (o) => (created = mk({ _id: oid(), ...o }))],
  ];
  let res = await call(C.saveLicenseApplication, { body: appBody, files: APP_DOCS() }, stubs);
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  const d = res.body.data;
  assert.strictEqual(res.body.message, "License application sent for CMD approval");
  assert.strictEqual(d.status, "Pending");
  assert.strictEqual(d.totalSqFt, 200);
  assert.deepStrictEqual(d.propertyOwners, [{ name: "Kumar" }, { name: "Selvi" }]);
  assert.strictEqual(d.documents.topoSketchPDF.originalName, "topoSketchPDF.pdf");
  assert.strictEqual(d.documents.noObjectionPDF.originalName, "noObjectionPDF.pdf");
  // ✅ a missing application document is refused
  let miss = await call(C.saveLicenseApplication, { body: appBody, files: [pdf("topoSketchPDF")] }, stubs);
  assert.strictEqual(miss.code, 400); assert.match(miss.body.message, /\(noObjectionPDF\) is required/);
  assert.deepStrictEqual(d.approvalSteps.map((s) => [s.role, s.status]), [[1, "Created"], [3, "Pending"]]); // ✅ submitter: Created, only CMD approves
  // ✅ old records stored the submitter step as Approved → responses read Created; CMD step untouched
  assert.deepStrictEqual(
    H.presentSteps([{ role: 7, status: "Approved" }, { role: 3, status: "Approved" }]).map((s) => s.status),
    ["Created", "Approved"],
  );
  assert.strictEqual(d.nextAction, "Waiting for CMD approval (application)");
  assert.strictEqual(created.mediaCode, "ADINMDU050");

  res = await call(C.saveLicenseApplication, { body: appBody, files: APP_DOCS() }, [...stubs.slice(0, 1), [LicenseApplication, "findOne", () => q({ _id: oid() })], stubs[2]]);
  assert.strictEqual(res.code, 400); assert.match(res.body.message, /Application already exists for this face — use renewal/);
  res = await call(C.saveLicenseApplication, { body: appBody, files: APP_DOCS() }, [...stubs.slice(0, 2), [LicenseMaster, "findOne", () => q({ _id: oid() })]]);
  assert.match(res.body.message, /use renewal/);
  res = await call(C.saveLicenseApplication, { body: appBody, files: [pdf("noObjectionPDF", "noc.png")] }, stubs);
  assert.strictEqual(res.code, 400); assert.match(res.body.message, /noObjectionPDF must be a PDF file/);
  res = await call(C.saveLicenseApplication, { body: { ...appBody, noOfYears: 4 } }, stubs);
  assert.match(res.body.message, /noOfYears must be 1, 2 or 3/);
  res = await call(C.saveLicenseApplication, { body: { ...appBody, propertyOwners: "[]" } }, stubs);
  assert.match(res.body.message, /propertyOwners: at least one name is required/);
  res = await call(C.saveLicenseApplication, { body: appBody, user: CMD }, stubs);
  assert.strictEqual(res.code, 403); assert.match(res.body.message, /Only Rental Executive/);
});

test("LF3 Step 1 edit: Rejected → resubmit (count, history, changedFields); Approved → 400; face fixed", async () => {
  const app = pendingApp({ status: "Rejected", rejectReason: "Topo sketch not clear", lastRejectReason: "Topo sketch not clear" });
  let res = await call(C.saveLicenseApplication, { body: { licenseApplicationId: String(app._id), remark: "Topo re-uploaded" }, files: [pdf("topoSketchPDF")] }, [[LicenseApplication, "findById", () => q(app)]]);
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  const d = res.body.data;
  assert.strictEqual(res.body.message, "License application resubmitted for CMD approval");
  assert.strictEqual(d.status, "Pending");
  assert.strictEqual(d.resubmitCount, 1);
  assert.strictEqual(d.rejectReason, "");
  assert.strictEqual(d.lastRejectReason, "Topo sketch not clear");
  assert.deepStrictEqual(d.changedFields, ["remark", "topoSketchPDF"]);
  assert.deepStrictEqual(d.approvalHistory.map((h) => [h.action, h.actionLabel]), [[3, "Resubmitted"]]);
  assert.strictEqual(d.approvalSteps[1].status, "Pending");
  assert.strictEqual(app.saved, 1);

  res = await call(C.saveLicenseApplication, { body: { licenseApplicationId: String(app._id) } }, [[LicenseApplication, "findById", () => q(pendingApp())]]);
  assert.strictEqual(res.body.message, "No changes to update");
  res = await call(C.saveLicenseApplication, { body: { licenseApplicationId: String(app._id), applicationAmount: 1 } }, [[LicenseApplication, "findById", () => q(pendingApp({ status: "Approved" }))]]);
  assert.strictEqual(res.code, 400); assert.match(res.body.message, /Only Pending \/ Rejected application can be edited/);
  res = await call(C.saveLicenseApplication, { body: { licenseApplicationId: String(app._id), mediaDetailId: String(oid()) } }, [[LicenseApplication, "findById", () => q(pendingApp())]]);
  assert.match(res.body.message, /mediaDetailId cannot be changed/);
});

// ── Step 2 ───────────────────────────────────────────────────
test("LF4 Step 2 CMD: action 1 approve (+ mail result), 2 reject needs remark; only Pending; only CMD", async () => {
  const app = pendingApp();
  let res = await call(C.approveLicenseApplication, { body: { licenseApplicationId: String(app._id), action: 1 }, user: CMD }, [[LicenseApplication, "findById", () => q(app)]]);
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  assert.strictEqual(res.body.message, "License application approved");
  assert.strictEqual(res.body.data.status, "Approved");
  assert.strictEqual(res.body.data.nextAction, "Upload receipt");
  assert.strictEqual(res.body.data.approvalSteps[1].status, "Approved");
  assert.deepStrictEqual(res.body.data.approvalHistory.map((h) => h.actionLabel), ["Approved"]);
  assert.strictEqual(res.body.data.mail.sent, false); // CMD_APPROVAL_MAIL off in tests

  const app2 = pendingApp();
  res = await call(C.approveLicenseApplication, { body: { licenseApplicationId: String(app2._id), action: 2 }, user: CMD }, [[LicenseApplication, "findById", () => q(app2)]]);
  assert.strictEqual(res.code, 400); assert.match(res.body.message, /remark is required to reject/);
  res = await call(C.approveLicenseApplication, { body: { licenseApplicationId: String(app2._id), action: "2", remark: "Topo sketch not clear" }, user: CMD }, [[LicenseApplication, "findById", () => q(app2)]]);
  assert.strictEqual(res.body.message, "License application rejected");
  assert.strictEqual(res.body.data.status, "Rejected");
  assert.strictEqual(res.body.data.rejectReason, "Topo sketch not clear");
  assert.strictEqual(res.body.data.nextAction, "Edit & resubmit");
  assert.strictEqual(res.body.data.mail, undefined);

  res = await call(C.approveLicenseApplication, { body: { licenseApplicationId: String(app._id), action: 1 }, user: CMD }, [[LicenseApplication, "findById", () => q(app)]]);
  assert.match(res.body.message, /Application is not pending CMD approval/);
  res = await call(C.approveLicenseApplication, { body: { licenseApplicationId: String(app._id), action: "approve" }, user: CMD });
  assert.match(res.body.message, /action must be 1 \(approve\) or 2 \(reject\)/);
  res = await call(C.approveLicenseApplication, { body: { licenseApplicationId: String(app._id), action: 1 }, user: EXEC });
  assert.strictEqual(res.code, 403); assert.match(res.body.message, /Only CMD can approve/);
});

// ── Step 3 ───────────────────────────────────────────────────
test("LF5 Step 3 receipt: only after approval, PDF + date required, locked once an amount request exists", async () => {
  const app = pendingApp({ status: "Approved" });
  const body = { licenseApplicationId: String(app._id), paymentType: "DD", receiptNumber: "RCPT-889", receiptDate: "2026-12-06" };
  let res = await call(C.saveLicenseApplicationReceipt, { body, files: [pdf("receiptPDF"), pdf("ddPDF")] }, [[LicenseApplication, "findById", () => q(app)]]);
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  assert.strictEqual(res.body.data.status, "Receipt Uploaded");
  assert.strictEqual(res.body.data.receipt.receiptNumber, "RCPT-889");
  assert.strictEqual(res.body.data.receipt.receiptPDF.originalName, "receiptPDF.pdf");
  assert.strictEqual(res.body.data.receipt.paymentType, "DD"); // ✅ NEW
  assert.strictEqual(res.body.data.receipt.ddPDF.originalName, "ddPDF.pdf");
  assert.strictEqual(res.body.data.receipt.onlineReceiptPDF, null);
  assert.strictEqual(res.body.data.nextAction, "Send amount request");

  // ✅ NEW — payment type + its PDF
  res = await call(C.saveLicenseApplicationReceipt, { body: { ...body, paymentType: "" }, files: [pdf("receiptPDF"), pdf("ddPDF")] }, [[LicenseApplication, "findById", () => q(pendingApp({ status: "Approved" }))]]);
  assert.match(res.body.message, /paymentType must be Online or DD/);
  res = await call(C.saveLicenseApplicationReceipt, { body, files: [pdf("receiptPDF")] }, [[LicenseApplication, "findById", () => q(pendingApp({ status: "Approved" }))]]);
  assert.match(res.body.message, /ddPDF is required for DD/);
  res = await call(C.saveLicenseApplicationReceipt, { body: { ...body, paymentType: "Online" }, files: [pdf("receiptPDF")] }, [[LicenseApplication, "findById", () => q(pendingApp({ status: "Approved" }))]]);
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));

  res = await call(C.saveLicenseApplicationReceipt, { body, files: [pdf("receiptPDF")] }, [[LicenseApplication, "findById", () => q(pendingApp())]]);
  assert.match(res.body.message, /Application not approved by CMD yet/);
  res = await call(C.saveLicenseApplicationReceipt, { body }, [[LicenseApplication, "findById", () => q(pendingApp({ status: "Approved" }))]]);
  assert.match(res.body.message, /receiptPDF is required/);
  res = await call(C.saveLicenseApplicationReceipt, { body: { ...body, receiptDate: "06-12-2026" }, files: [pdf("receiptPDF"), pdf("ddPDF")] }, [[LicenseApplication, "findById", () => q(pendingApp({ status: "Approved" }))]]);
  assert.match(res.body.message, /receiptDate must be a valid date/);
  res = await call(C.saveLicenseApplicationReceipt, { body, files: [pdf("receiptPDF")] }, [
    [LicenseApplication, "findById", () => q(pendingApp({ status: "Receipt Uploaded" }))],
    [LicenseAmountRequest, "exists", async () => ({ _id: oid() })],
  ]);
  assert.match(res.body.message, /Receipt cannot be changed after the amount request is sent/);
});

// ── Step 4 ───────────────────────────────────────────────────
const amountBody = (extra = {}) => ({
  financialYearAmounts: JSON.stringify({ "2026-2027": 20000, "2027-2028": 20000, "2028-2029": 20000 }),
  otherAmounts: JSON.stringify([{ name: "Ravi", phoneNumber: "9876543210", amount: 10000, distribution: [{ name: "A", amount: 6000 }, { name: "B", amount: 4000 }] }]),
  flagAmountEnabled: "1", flagAmount: "5000", ...extra,
});

test("LF6 Step 4 first + renewal: totals, no GST, flag PDF later; receipt / license / open request checks", async () => {
  const app = pendingApp({ status: "Receipt Uploaded", applicationStatus: "Committee" }); // ✅ Application Status must be Committee
  const stubs = [
    [LicenseApplication, "findById", () => q(app)],
    [LicenseMaster, "findOne", () => q(null)],
    [LicenseAmountRequest, "findOne", () => q(null)],
    [LicenseAmountRequest, "create", async (o) => mk({ _id: oid(), ...o })],
  ];
  let res = await call(C.saveLicenseAmountRequest, { body: amountBody({ licenseApplicationId: String(app._id) }) }, stubs);
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  const d = res.body.data;
  assert.strictEqual(res.body.message, "License amount request sent for CMD approval");
  assert.strictEqual(d.requestType, "First");
  assert.deepStrictEqual(d.financialYearAmounts, { "2026-2027": 20000, "2027-2028": 20000, "2028-2029": 20000 });
  assert.deepStrictEqual(d.years, ["2026-2027", "2027-2028", "2028-2029"]);
  assert.deepStrictEqual([d.licenseAmount, d.otherAmount, d.flagAmount, d.totalAmount], [60000, 10000, 5000, 75000]);
  assert.strictEqual(d.flagAmountPDF, null);
  assert.strictEqual(d.status, "Pending");
  assert.strictEqual(d.gstAmount, undefined);

  // renewal from a license (old or new) — application / receipt not needed
  const lic = { _id: oid(), licenseApplicationId: null, mediaId: MEDIA_ID, mediaDetailId: FACE_ID, mediaCode: "ADINMDU050", mediaName: "X", city: "Madurai" };
  res = await call(C.saveLicenseAmountRequest, { body: amountBody({ licenseId: String(lic._id), flagAmountEnabled: 0, otherAmounts: undefined, financialYearAmounts: '{"2029-2030":25000}' }) }, [
    [LicenseMaster, "findById", () => q(lic)], stubs[2], stubs[3],
  ]);
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  assert.strictEqual(res.body.data.requestType, "Renewal");
  assert.strictEqual(String(res.body.data.licenseId), String(lic._id));
  assert.deepStrictEqual([res.body.data.licenseAmount, res.body.data.otherAmount, res.body.data.flagAmount, res.body.data.totalAmount], [25000, 0, 0, 25000]);

  res = await call(C.saveLicenseAmountRequest, { body: amountBody({ licenseApplicationId: String(app._id) }) }, [[LicenseApplication, "findById", () => q(pendingApp({ status: "Approved" }))]]);
  assert.match(res.body.message, /Application receipt not uploaded yet/);
  // ✅ NEW — Application Status gate: Not Uploaded / Zone / Police → error; Cancelled → error
  res = await call(C.saveLicenseAmountRequest, { body: amountBody({ licenseApplicationId: String(app._id) }) }, [[LicenseApplication, "findById", () => q(pendingApp({ status: "Receipt Uploaded" }))]]);
  assert.match(res.body.message, /Application Status is Not Uploaded — change it to Committee/);
  res = await call(C.saveLicenseAmountRequest, { body: amountBody({ licenseApplicationId: String(app._id) }) }, [[LicenseApplication, "findById", () => q(pendingApp({ status: "Receipt Uploaded", applicationStatus: "Police" }))]]);
  assert.match(res.body.message, /Application Status is Police/);
  res = await call(C.saveLicenseAmountRequest, { body: amountBody({ licenseApplicationId: String(app._id) }) }, [[LicenseApplication, "findById", () => q(pendingApp({ status: "Receipt Uploaded", applicationStatus: "Cancelled" }))]]);
  assert.match(res.body.message, /application is cancelled/);
  res = await call(C.saveLicenseAmountRequest, { body: amountBody({ licenseApplicationId: String(app._id) }) }, [stubs[0], [LicenseMaster, "findOne", () => q({ _id: oid() })]]);
  assert.match(res.body.message, /License already issued for this face — use renewal/);
  res = await call(C.saveLicenseAmountRequest, { body: amountBody({ licenseApplicationId: String(app._id) }) }, [stubs[0], stubs[1], [LicenseAmountRequest, "findOne", () => q({ status: "Pending" })]]);
  assert.match(res.body.message, /An amount request is already open for this face \(Pending\)/);
  res = await call(C.saveLicenseAmountRequest, { body: amountBody({ licenseId: String(oid()) }) }, [[LicenseMaster, "findById", () => q(null)]]);
  assert.match(res.body.message, /No license found for renewal/);
  res = await call(C.saveLicenseAmountRequest, { body: amountBody() });
  assert.match(res.body.message, /licenseApplicationId or licenseId is required/);
  res = await call(C.saveLicenseAmountRequest, { body: amountBody({ licenseApplicationId: String(app._id), financialYearAmounts: undefined }) }, stubs);
  assert.match(res.body.message, /financialYearAmounts is required/);
  res = await call(C.saveLicenseAmountRequest, { body: amountBody({ licenseApplicationId: String(app._id), flagAmount: "" }) }, stubs);
  assert.match(res.body.message, /flagAmount is required when flagAmountEnabled is 1/);
});

test("LF7 Step 4 edit of a Rejected request → resubmit; Step 5 CMD approve / reject", async () => {
  const r = approvedReq({ status: "Rejected", rejectReason: "Flag amount too high", lastRejectReason: "Flag amount too high" });
  let res = await call(C.saveLicenseAmountRequest, { body: { amountRequestId: String(r._id), flagAmount: "3000" } }, [[LicenseAmountRequest, "findById", () => q(r)]]);
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  assert.strictEqual(res.body.message, "License amount request resubmitted for CMD approval");
  assert.deepStrictEqual(res.body.data.changedFields, ["flagAmount"]);
  assert.strictEqual(res.body.data.totalAmount, 73000);
  assert.strictEqual(res.body.data.resubmitCount, 1);
  assert.strictEqual(res.body.data.status, "Pending");

  res = await call(C.saveLicenseAmountRequest, { body: { amountRequestId: String(r._id), flagAmount: "1" } }, [[LicenseAmountRequest, "findById", () => q(approvedReq())]]);
  assert.match(res.body.message, /Only Pending \/ Rejected amount request can be edited/);

  const pending = approvedReq({ status: "Pending" });
  res = await call(C.approveLicenseAmountRequest, { body: { amountRequestId: String(pending._id), action: 1 }, user: CMD }, [
    [LicenseAmountRequest, "findById", () => q(pending)],
    [LicenseApplication, "findById", () => q(null)],
  ]);
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  assert.strictEqual(res.body.message, "License amount request approved");
  assert.strictEqual(res.body.data.status, "Approved");
  assert.strictEqual(res.body.data.nextAction, "Issue license");
  const p2 = approvedReq({ status: "Pending" });
  res = await call(C.approveLicenseAmountRequest, { body: { amountRequestId: String(p2._id), action: 2, remark: "Too high" }, user: CMD }, [[LicenseAmountRequest, "findById", () => q(p2)]]);
  assert.strictEqual(res.body.data.status, "Rejected");
  res = await call(C.approveLicenseAmountRequest, { body: { amountRequestId: String(p2._id), action: 1 }, user: CMD }, [[LicenseAmountRequest, "findById", () => q(p2)]]);
  assert.match(res.body.message, /Amount request is not pending CMD approval/);
});

// ── Step 6 ───────────────────────────────────────────────────
const issueBody = (r, extra = {}) => ({ amountRequestId: String(r._id), paymentType: "DD", licenseNumber: "LIC/CHN/2026/123", validTill: "2029-03-31", ...extra });
const issueFiles = [pdf("ddPDF"), pdf("licensePDF"), pdf("flagAmountPDF")];

test("LF8 Step 6 first issue: License Master created, request Licensed, flag PDF saved", async () => {
  const r = approvedReq();
  let savedLicense = null;
  const res = await call(C.issueLicense, { body: issueBody(r), files: issueFiles }, [
    [LicenseAmountRequest, "findById", () => q(r)],
    [LicenseMaster, "findOne", () => q(null)],
    [LicenseApplication, "findById", () => q(pendingApp({ status: "Receipt Uploaded", applicationNumber: "APP/2026/001" }))],
    [LicenseMaster.prototype, "save", async function () { savedLicense = this; return this; }],
  ]);
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  const d = res.body.data;
  assert.strictEqual(res.body.message, "License issued successfully");
  assert.strictEqual(d.licenseNumber, "LIC/CHN/2026/123");
  assert.strictEqual(d.paymentType, "DD");
  assert.strictEqual(d.ddPDF.originalName, "ddPDF.pdf");
  assert.strictEqual(d.flagAmountPDF.originalName, "flagAmountPDF.pdf");
  assert.strictEqual(d.licensePDF.originalName, "licensePDF.pdf");
  assert.strictEqual(d.applicationNumber, "APP/2026/001");
  assert.strictEqual(d.licenseStatus, 1);
  assert.deepStrictEqual([d.licenseAmount, d.otherAmount, d.flagAmount, d.totalAmount], [60000, 10000, 5000, 75000]);
  assert.strictEqual(d.renewalCount, 0);
  assert.deepStrictEqual(d.licenseHistory, []);
  assert.ok(savedLicense);
  assert.strictEqual(r.status, "Licensed");
  assert.strictEqual(r.issuedLicenseNumber, "LIC/CHN/2026/123");
  assert.strictEqual(r.flagAmountPDF.originalName, "flagAmountPDF.pdf");
});

test("LF9 Step 6 renewal: old license → history, renewalCount +1; Online needs no DD PDF", async () => {
  const LIC_ID = oid();
  const r = approvedReq({ requestType: "Renewal", flagAmountEnabled: 0, flagAmount: 0, licenseApplicationId: null, licenseId: LIC_ID });
  const current = mk({
    _id: LIC_ID, mediaId: MEDIA_ID, mediaDetailId: FACE_ID, mediaCode: "ADINMDU050", licenseNumber: "OLD-1", licenseStatus: 2,
    licenseValidTill: new Date("2026-12-31"), applicationNumber: "APP/OLD", renewalCount: 0, licenseHistory: [],
  });
  // stored record of an old-flow license: its old fields go to history and leave the top level
  const raw = { _id: current._id, mediaId: MEDIA_ID, mediaDetailId: FACE_ID, mediaCode: "ADINMDU050", licenseNumber: "OLD-1", licenseStatus: 2,
    licenseValidTill: new Date("2026-12-31"), applicationNumber: "APP/OLD", yearAmounts: { year1: 20000 }, bribeAmount: 5000, renewalCount: 0, licenseHistory: [] };
  let unset = null;
  const res = await call(C.issueLicense, { body: issueBody(r, { paymentType: "Online", licenseNumber: "LIC-2" }), files: [pdf("licensePDF"), pdf("onlineReceiptPDF")] }, [
    [LicenseAmountRequest, "findById", () => q(r)],
    [LicenseMaster, "findOne", () => q(current)],
    [LicenseMaster.collection, "findOne", async () => raw],
    [LicenseMaster.collection, "updateOne", async (_f, u) => { unset = u.$unset; }],
  ]);
  assert.deepStrictEqual(unset, { yearAmounts: "", bribeAmount: "" });
  assert.strictEqual(current.licenseHistory[0].bribeAmount, 5000);
  assert.deepStrictEqual(current.licenseHistory[0].yearAmounts, { year1: 20000 });
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  const d = res.body.data;
  assert.strictEqual(d.licenseNumber, "LIC-2");
  assert.strictEqual(d.paymentType, "Online");
  assert.strictEqual(d.ddPDF, null);
  assert.strictEqual(d.onlineReceiptPDF.originalName, "onlineReceiptPDF.pdf"); // ✅ NEW
  assert.strictEqual(d.flagAmountPDF, null);
  assert.strictEqual(d.renewalCount, 1);
  assert.strictEqual(d.applicationNumber, "APP/OLD"); // kept from the current license
  assert.deepStrictEqual(d.licenseHistory.map((h) => [h.version, h.licenseNumber, h.licenseStatus]), [[1, "OLD-1", 2]]);
  assert.strictEqual(d.requestType, "Renewal");
});

test("LF10 Step 6 checks: approval, paymentType, DD PDF, License No, dates, License PDF, flag PDF", async () => {
  const cases = [
    [approvedReq({ status: "Pending" }), {}, issueFiles, /Amount request not approved by CMD yet/],
    [approvedReq({ status: "Licensed" }), {}, issueFiles, /License already issued for this request/],
    [approvedReq(), { paymentType: "Cash" }, issueFiles, /paymentType must be Online or DD/],
    [approvedReq(), {}, [pdf("licensePDF"), pdf("flagAmountPDF")], /ddPDF is required for DD/],
    [approvedReq(), { licenseNumber: "" }, issueFiles, /licenseNumber is required/],
    [approvedReq(), { validTill: "" }, issueFiles, /validTill is required/],
    [approvedReq(), { validTill: "31-03-2029" }, issueFiles, /validTill must be a valid date/],
    [approvedReq(), {}, [pdf("ddPDF"), pdf("flagAmountPDF")], /licensePDF is required/],
    [approvedReq(), {}, [pdf("ddPDF"), pdf("licensePDF")], /flagAmountPDF is required \(flag amount approved\)/],
  ];
  for (const [r, extra, files, rx] of cases) {
    const res = await call(C.issueLicense, { body: issueBody(r, extra), files }, [[LicenseAmountRequest, "findById", () => q(r)], [LicenseMaster, "findOne", () => q(null)]]);
    assert.strictEqual(res.code, 400, `${rx}: ${JSON.stringify(res.body)}`);
    assert.match(res.body.message, rx);
  }
});

// ── Step 7 / 8 ───────────────────────────────────────────────
test("LF11 faceStage + list summary / filters", async () => {
  assert.deepStrictEqual(V.faceStage({ status: "Pending" }, null, null), { stage: "application", status: "Pending", nextAction: "Waiting for CMD approval (application)" });
  assert.strictEqual(V.faceStage({ status: "Approved" }, null, null).stage, "receipt");
  assert.strictEqual(V.faceStage({ status: "Receipt Uploaded" }, null, null).nextAction, "Send amount request");
  assert.strictEqual(V.faceStage({ status: "Receipt Uploaded" }, { status: "Approved" }, null).stage, "issue");
  assert.strictEqual(V.faceStage(null, { status: "Licensed" }, { licenseStatus: 3 }).nextAction, "Renew");
  assert.strictEqual(V.faceStage(null, { status: "Pending" }, { licenseStatus: 2 }).stage, "amount"); // renewal pending

  const f = () => oid();
  const apps = [
    { _id: oid(), mediaId: MEDIA_ID, mediaDetailId: f(), mediaCode: "A1", status: "Pending", applicationNumber: "APP-1", updatedAt: new Date(1) },
    { _id: oid(), mediaId: MEDIA_ID, mediaDetailId: f(), mediaCode: "A2", status: "Approved", updatedAt: new Date(2) },
  ];
  const licFace = f();
  const licenses = [{ _id: oid(), mediaId: MEDIA_ID, mediaDetailId: licFace, mediaCode: "OLD9", licenseNumber: "LIC-9", licenseStatus: 3, updatedAt: new Date(3) }];
  const stubs = [[LicenseApplication, "find", () => q(apps)], [LicenseMaster, "find", () => q(licenses)], [LicenseAmountRequest, "find", () => q([])]];
  let res = await call(V.listLicenseApplications, { body: { pageNumber: 1, count: 10 } }, stubs);
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  const d = res.body.data;
  assert.strictEqual(d.pagination.totalCount, 3);
  assert.deepStrictEqual(d.list.map((r) => r.mediaCode), ["OLD9", "A2", "A1"]);
  assert.strictEqual(d.summary.applicationPending, 1);
  assert.strictEqual(d.summary.receiptPending, 1);
  assert.strictEqual(d.summary.licensed, 1);
  assert.strictEqual(d.summary.expired, 1);
  assert.strictEqual(d.list[0].nextAction, "Renew");
  // ✅ basic rows only — full data only in the detail API (withDetails is ignored)
  const a2 = d.list.find((r) => r.mediaCode === "A2");
  assert.strictEqual(a2.licenseApplicationId, apps[1]._id);
  for (const k of ["application", "amountRequests", "license", "timeline", "_src"]) assert.strictEqual(a2[k], undefined, k);
  assert.strictEqual(d.list[0].currentLicense.licenseNumber, "LIC-9");
  assert.ok(d.list.every((r) => r.mediaType === "Hoarding"), JSON.stringify(d.list.map((r) => r.mediaType))); // ✅ NEW
  lookupFaces = [{ mediaDetails: [{ _id: licFace, mediaType: "Unipole" }] }]; // only one face found → the others ""
  res = await call(V.listLicenseApplications, { body: {} }, stubs);
  assert.deepStrictEqual(res.body.data.list.map((r) => r.mediaType), ["Unipole", "", ""]);
  lookupFaces = null;
  res = await call(V.listLicenseApplications, { body: { withDetails: 1 } }, stubs);
  assert.strictEqual(res.body.data.list[0].application, undefined);
  assert.strictEqual(res.body.data.list[0]._src, undefined);
  res = await call(V.listLicenseApplications, { body: { stage: "receipt" } }, stubs);
  assert.deepStrictEqual(res.body.data.list.map((r) => r.mediaCode), ["A2"]);
  res = await call(V.listLicenseApplications, { body: { search: "lic-9" } }, stubs);
  assert.deepStrictEqual(res.body.data.list.map((r) => r.mediaCode), ["OLD9"]);
  // ✅ licenseStatusType: mapping, row fields, counts, filter, invalid
  const T = (stage, status) => V.licenseStatusTypeOf({ stage, status });
  assert.deepStrictEqual(
    [T("application", "Pending"), T("application", "Rejected"), T("receipt", "Approved"), T("amount", "Receipt Uploaded"), T("amount", "Saved"),
      T("amount", "Pending"), T("amount", "Rejected"), T("issue", "Approved"), T("licensed", "Licensed"), T("application", "")],
    [1, 1, 2, 3, 3, 4, 4, 5, 6, null],
  );
  assert.strictEqual(d.list.find((r) => r.mediaCode === "A1").licenseStatusType, 1);
  assert.strictEqual(d.list.find((r) => r.mediaCode === "A1").licenseStatusTypeName, "Application waiting for CMD approval");
  assert.deepStrictEqual(d.licenseStatusTypeCounts, { 1: 1, 2: 1, 3: 0, 4: 0, 5: 0, 6: 1 });
  res = await call(V.listLicenseApplications, { body: { licenseStatusType: "2" } }, stubs);
  assert.deepStrictEqual(res.body.data.list.map((r) => r.mediaCode), ["A2"]);
  assert.deepStrictEqual(res.body.data.licenseStatusTypeCounts, { 1: 1, 2: 1, 3: 0, 4: 0, 5: 0, 6: 1 }); // counts not narrowed by the type
  res = await call(V.listLicenseApplications, { body: { licenseStatusType: 6 } }, stubs);
  assert.deepStrictEqual(res.body.data.list.map((r) => r.mediaCode), ["OLD9"]);
  res = await call(V.listLicenseApplications, { body: { licenseStatusType: 7 } }, stubs);
  assert.strictEqual(res.code, 400);
  assert.match(res.body.message, /licenseStatusType must be 1, 2, 3, 4, 5 or 6/);

  // ✅ dashboard cards: licenses by status, pending approvals, amounts (+ application amount), not narrowed by the type filter
  {
    const fA = oid(); const fB = oid(); const fC = oid(); const fD = oid();
    const dApps = [
      { _id: oid(), mediaId: MEDIA_ID, mediaDetailId: fA, mediaCode: "D1", status: "Existing", applicationAmount: 5000, updatedAt: new Date(1) },
      { _id: oid(), mediaId: MEDIA_ID, mediaDetailId: fB, mediaCode: "D2", status: "Pending", applicationAmount: 7000, updatedAt: new Date(2) },
      { _id: oid(), mediaId: MEDIA_ID, mediaDetailId: fC, mediaCode: "D3", status: "Receipt Uploaded", applicationAmount: 3000, updatedAt: new Date(3) },
    ];
    const dLics = [
      { _id: oid(), mediaId: MEDIA_ID, mediaDetailId: fA, mediaCode: "D1", licenseStatus: 1, licenseAmount: 54000, otherAmount: 10000, flagAmountEnabled: 1, flagAmount: 5000, updatedAt: new Date(4) },
      { _id: oid(), mediaId: MEDIA_ID, mediaDetailId: fD, mediaCode: "D4", licenseStatus: 2, licenseAmount: 20000, otherAmount: 0, flagAmountEnabled: 0, flagAmount: 999, applicationAmount: 2000, updatedAt: new Date(5) },
    ];
    const dReqs = [{ _id: oid(), mediaId: MEDIA_ID, mediaDetailId: fC, mediaCode: "D3", requestType: "First", status: "Pending", totalAmount: 1, requestedAt: new Date(6) }];
    const dStubs = [[LicenseApplication, "find", () => q(dApps)], [LicenseMaster, "find", () => q(dLics)], [LicenseAmountRequest, "find", () => q(dReqs)]];
    const expected = {
      totalLicenses: 2, activeLicenses: 1, expiringSoon: 1, expiredLicenses: 0, pendingAppApprovals: 1, pendingLicenseApprovals: 1,
      totalLicenseAmount: 96000, totalLicenseAmountSplit: { applicationAmount: 7000, licenseAmount: 74000, otherAmount: 10000, flagAmount: 5000 },
      totalRecords: 4, approvedApplications: 1, rejectedApplications: 0, approvedLicenseRequests: 0, rejectedLicenseRequests: 0,
      readyToIssue: 0, pendingLicenseAmount: 1, pendingApplicationAmount: 7000, pendingOtherAmountApprovals: 0,
    };
    let dr = await call(V.listLicenseApplications, { body: {} }, dStubs);
    assert.deepStrictEqual(dr.body.data.dashboard, expected);
    dr = await call(V.listLicenseApplications, { body: { licenseStatusType: 1, pageNumber: 9 } }, dStubs);
    assert.deepStrictEqual(dr.body.data.dashboard, expected); // tab / page don't change the cards
    // ✅ licenseStatus filter: 1 / 2 / 3 on the current license; cards unchanged; invalid → 400
    dr = await call(V.listLicenseApplications, { body: { licenseStatus: 1 } }, dStubs);
    assert.deepStrictEqual(dr.body.data.list.map((r) => r.mediaCode), ["D1"]);
    assert.deepStrictEqual(dr.body.data.dashboard, expected);
    dr = await call(V.listLicenseApplications, { body: { licenseStatus: "2" } }, dStubs);
    assert.deepStrictEqual(dr.body.data.list.map((r) => r.mediaCode), ["D4"]);
    dr = await call(V.listLicenseApplications, { body: { licenseStatus: 3 } }, dStubs);
    assert.deepStrictEqual(dr.body.data.list, []);
    dr = await call(V.listLicenseApplications, { body: { licenseStatus: 2, licenseStatusType: 6 } }, dStubs);
    assert.deepStrictEqual(dr.body.data.list.map((r) => r.mediaCode), ["D4"]);
    dr = await call(V.listLicenseApplications, { body: { licenseStatus: 4 } }, dStubs);
    assert.strictEqual(dr.code, 400);
    assert.match(dr.body.message, /licenseStatus must be 1 \(Active\), 2 \(Expiring Soon\) or 3 \(Expired\)/);
    dr = await call(V.listLicenseApplications, { body: { search: "D4" } }, dStubs);
    assert.strictEqual(dr.body.data.dashboard.totalLicenses, 1);
    assert.strictEqual(dr.body.data.dashboard.totalLicenseAmount, 22000); // old license: its own applicationAmount
  }

  // ✅ CMD tabs (pendingApproval) + attribute filters + tab counts + dynamic filter options
  {
    const fA = oid(); const fB = oid(); const fC = oid();
    const cApps = [
      { _id: oid(), mediaId: MEDIA_ID, mediaDetailId: fA, mediaCode: "C1", city: "Chennai", status: "Pending", applicationType: 1, createdAt: new Date("2026-05-01"), updatedAt: new Date(1) },
      { _id: oid(), mediaId: MEDIA_ID, mediaDetailId: fB, mediaCode: "C2", city: "Coimbatore", status: "Receipt Uploaded", applicationType: 4, createdAt: new Date("2025-05-01"), updatedAt: new Date(2) },
    ];
    const cReqs = [{ _id: oid(), mediaId: MEDIA_ID, mediaDetailId: fB, requestType: "First", status: "Pending", totalAmount: 500, financialYearAmounts: [{ year: "2027-2028", amount: 500 }], requestedAt: new Date(3) }];
    const cLics = [{ _id: oid(), mediaId: MEDIA_ID, mediaDetailId: fC, mediaCode: "C3", city: "Chennai", licenseStatus: 1, licenseAmount: 10, updatedAt: new Date(4) }];
    lookupFaces = [{ mediaDetails: [
      { _id: fA, mediaType: "Hoarding", state: "Tamil Nadu" },
      { _id: fB, mediaType: "Unipole", state: "Tamil Nadu" },
      { _id: fC, mediaType: "Hoarding", state: "Kerala" },
    ] }];
    const cStubs = [[LicenseApplication, "find", () => q(cApps)], [LicenseMaster, "find", () => q(cLics)], [LicenseAmountRequest, "find", () => q(cReqs)]];
    const codes = async (body) => (await call(V.listLicenseApplications, { body }, cStubs)).body.data.list.map((r) => r.mediaCode || r.mediaDetailId);
    let cr = await call(V.listLicenseApplications, { body: {} }, cStubs);
    assert.deepStrictEqual(cr.body.data.tabCounts, { all: 3, pendingApplication: 1, pendingAmount: 1, pendingOtherAmount: 0 });
    assert.deepStrictEqual(cr.body.data.filterOptions.cities, ["Chennai", "Coimbatore"]);
    assert.deepStrictEqual(cr.body.data.filterOptions.states, ["Kerala", "Tamil Nadu"]);
    assert.deepStrictEqual(cr.body.data.filterOptions.mediaTypes, ["Hoarding", "Unipole"]);
    assert.deepStrictEqual(cr.body.data.filterOptions.financialYears, ["2025-2026", "2026-2027", "2027-2028"]);
    assert.strictEqual(cr.body.data.dashboard.pendingLicenseAmount, 500);
    const c2 = cr.body.data.list.find((r) => r.mediaCode === "C2");
    assert.strictEqual(c2.state, "Tamil Nadu");
    assert.strictEqual(c2.applicationTypeName, "Renewal Application");
    assert.strictEqual(c2.pendingAmountApproval, true);
    assert.deepStrictEqual(await codes({ pendingApproval: "application" }), ["C1"]);
    assert.deepStrictEqual(await codes({ pendingApproval: "amount" }), ["C2"]);
    assert.deepStrictEqual(await codes({ city: "chennai" }), ["C3", "C1"]);
    assert.deepStrictEqual(await codes({ state: "Kerala" }), ["C3"]);
    assert.deepStrictEqual(await codes({ mediaType: "Unipole" }), ["C2"]);
    assert.deepStrictEqual(await codes({ type: "Hoarding", city: "Chennai", applicationType: 1 }), ["C1"]);
    assert.deepStrictEqual(await codes({ financialYear: "2027-2028" }), ["C2"]);
    assert.deepStrictEqual(await codes({ financialYear: "2026-2027" }), ["C1"]);
    cr = await call(V.listLicenseApplications, { body: { city: "Chennai", pendingApproval: "application" } }, cStubs);
    assert.deepStrictEqual(cr.body.data.tabCounts, { all: 2, pendingApplication: 1, pendingAmount: 0, pendingOtherAmount: 0 }); // filters narrow the badges, the tab does not
    cr = await call(V.listLicenseApplications, { body: { pendingApproval: "x" } }, cStubs);
    assert.strictEqual(cr.code, 400);
    cr = await call(V.listLicenseApplications, { body: { applicationType: 9 } }, cStubs);
    assert.strictEqual(cr.code, 400);
    lookupFaces = null;
  }

  // ✅ mediaDetailId → filter passed to all 3 lookups; invalid → 400
  const seen = [];
  const capture = (rows) => (f) => { seen.push(f); return q(rows.filter((x) => !f.mediaDetailId || String(x.mediaDetailId) === String(f.mediaDetailId))); };
  res = await call(V.listLicenseApplications, { body: { mediaDetailId: String(licFace) } }, [
    [LicenseApplication, "find", capture(apps)], [LicenseMaster, "find", capture(licenses)], [LicenseAmountRequest, "find", capture([])],
  ]);
  assert.deepStrictEqual(res.body.data.list.map((r) => r.mediaCode), ["OLD9"]);
  assert.strictEqual(res.body.data.pagination.totalCount, 1);
  assert.strictEqual(res.body.data.summary.licensed, 1);
  assert.strictEqual(res.body.data.summary.applicationPending, 0);
  assert.ok(seen.length === 3 && seen.every((f) => String(f.mediaDetailId) === String(licFace)));
  res = await call(V.listLicenseApplications, { body: { mediaDetailId: "abc" } }, stubs);
  assert.strictEqual(res.code, 400);
  assert.match(res.body.message, /mediaDetailId is not valid/);
  res = await call(V.listLicenseApplications, { body: { stage: "x" } }, stubs);
  assert.strictEqual(res.code, 400);
});

test("LF12 detail: application + requests + timeline in order", async () => {
  const app = pendingApp({ status: "Receipt Uploaded", createdAt: new Date("2026-12-04T10:00:00Z") });
  app.approvalHistory = [{ action: 1, actionLabel: "Approved", by: "CMD", at: new Date("2026-12-04T12:30:00Z") }];
  app.receipt = { receiptNumber: "R1", uploadedBy: "Ramesh", uploadedAt: new Date("2026-12-06T11:00:00Z") };
  const r = approvedReq({ status: "Licensed", requestedAt: new Date("2026-12-07T10:00:00Z"), licensedAt: new Date("2026-12-10T10:00:00Z"), issuedLicenseNumber: "LIC-1", issuedBy: "Ramesh",
    approvalHistory: [{ action: 1, actionLabel: "Approved", by: "CMD", at: new Date("2026-12-07T15:00:00Z") }] });
  const res = await call(V.getLicenseApplicationDetail, { body: { licenseApplicationId: String(app._id) } }, [
    [LicenseApplication, "findById", () => q(app)],
    [LicenseApplication, "find", () => q([app])], // ✅ detail now reads every application of the face
    [LicenseMaster, "findOne", () => q(null)],
    [LicenseAmountRequest, "find", () => q([r])],
  ]);
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  const d = res.body.data;
  assert.strictEqual(d.application.applicationNumber, "APP/2026/001");
  assert.strictEqual(d.amountRequests.length, 1);
  assert.deepStrictEqual(d.timeline.map((t) => t.action), [
    "Application created", "Application approved by CMD", "Receipt uploaded",
    "Amount request sent (₹75,000)", "Amount approved by CMD", "License issued (LIC-1)",
  ]);
  const bad = await call(V.getLicenseApplicationDetail, { body: {} });
  assert.strictEqual(bad.code, 400);
});

test("LF12b GET detail/:id — licenseApplicationId / licenseId / mediaDetailId, full data + face header, errors", async () => {
  const app = pendingApp({ status: "Receipt Uploaded", createdAt: new Date("2026-12-04T10:00:00Z") });
  const r = approvedReq({ status: "Licensed", requestedAt: new Date("2026-12-07T10:00:00Z") });
  const lic = { _id: oid(), mediaId: app.mediaId, mediaDetailId: app.mediaDetailId, licenseNumber: "LIC-1", licenseStatus: 1, licenseHistory: [] };
  const seen = [];
  const rest = [
    [LicenseApplication, "find", (f) => { seen.push(String(f.mediaDetailId)); return q([app]); }],
    [LicenseMaster, "findOne", () => q(lic)],
    [LicenseAmountRequest, "find", () => q([r])],
  ];
  // 1. licenseApplicationId
  let res = await call(V.getLicenseApplicationDetailById, { params: { id: String(app._id) } }, [[LicenseApplication, "findById", () => q(app)], ...rest]);
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  let d = res.body.data;
  assert.strictEqual(String(d.licenseApplicationId), String(app._id));
  assert.strictEqual(String(d.licenseId), String(lic._id));
  assert.strictEqual(String(d.mediaDetailId), String(app.mediaDetailId));
  assert.strictEqual(d.application.applicationNumber, "APP/2026/001");
  assert.strictEqual(d.applications.length, 1);
  assert.strictEqual(d.amountRequests.length, 1);
  assert.strictEqual(d.currentLicense.licenseNumber, "LIC-1");
  assert.ok(Array.isArray(d.timeline) && d.timeline.length);
  // 2. licenseId → its face
  res = await call(V.getLicenseApplicationDetailById, { params: { id: String(lic._id) } },
    [[LicenseApplication, "findById", () => q(null)], [LicenseMaster, "findById", () => q(lic)], ...rest]);
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  // 3. mediaDetailId
  res = await call(V.getLicenseApplicationDetailById, { params: { id: String(app.mediaDetailId) } },
    [[LicenseApplication, "findById", () => q(null)], [LicenseMaster, "findById", () => q(null)], ...rest]);
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  assert.deepStrictEqual(seen, [String(app.mediaDetailId), String(app.mediaDetailId), String(app.mediaDetailId)]);
  // errors
  res = await call(V.getLicenseApplicationDetailById, { params: { id: "abc" } });
  assert.strictEqual(res.code, 400);
  assert.match(res.body.message, /id is not valid/);
  res = await call(V.getLicenseApplicationDetailById, { params: { id: String(oid()) } }, [
    [LicenseApplication, "findById", () => q(null)], [LicenseMaster, "findById", () => q(null)],
    [LicenseApplication, "find", () => q([])], [LicenseMaster, "findOne", () => q(null)], [LicenseAmountRequest, "find", () => q([])],
  ]);
  assert.strictEqual(res.code, 404);
  assert.match(res.body.message, /No license application found for this id/);
});

test("LF13 CMD mail payload: application stage (doc links) / amount stage (totals only, no distribution)", async () => {
  const app = pendingApp({ status: "Approved", cmdApprovedAt: new Date(), documents: { topoSketchPDF: { filePath: "https://cdn/topo.pdf" } } });
  app.approvalSteps = [{ role: 3, status: "Approved", by: "CMD", remark: "ok" }];
  let p = await withStubs([[MediaOnboarding, "findById", () => q(media)]], () => buildLicenseCmdMailPayload({ stage: "application", application: app }));
  assert.strictEqual(p.mailtype, "licensecmdapproval");
  assert.strictEqual(p.data.stage, "application");
  assert.deepStrictEqual(p.data.application.documents, [{ label: "Topo Sketch", url: "https://cdn/topo.pdf" }]);
  assert.strictEqual(p.data.amount, null);
  assert.strictEqual(p.data.cmdRemark, "ok");

  const r = approvedReq({ requestType: "Renewal" });
  r.otherAmounts = [{ name: "Ravi", amount: 10000, distribution: [{ name: "A", amount: 10000 }] }];
  p = await withStubs([[MediaOnboarding, "findById", () => q(media)]], () => buildLicenseCmdMailPayload({ stage: "amount", request: r, application: null, license: { licenseNumber: "OLD-1", licenseStatus: 2, licenseValidTill: new Date("2026-12-31") } }));
  assert.strictEqual(p.data.requestType, "Renewal");
  assert.deepStrictEqual(p.data.amount, { years: [{ year: "2026-2027", amount: 20000 }, { year: "2027-2028", amount: 20000 }, { year: "2028-2029", amount: 20000 }], licenseAmount: 60000, otherAmount: 10000, flagAmountEnabled: 1, flagAmount: 5000, totalAmount: 75000 });
  assert.deepStrictEqual(p.data.currentLicense, { licenseNumber: "OLD-1", licenseValidTill: "31-12-2026", licenseStatusName: "Expiring Soon" });
  assert.ok(!JSON.stringify(p.data).includes("distribution"));
});
