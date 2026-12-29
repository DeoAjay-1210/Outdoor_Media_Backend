// ✅ NEW — EB Master (one collection): New flow (8 steps), Existing, bills (Rental Manager / CMD), list / detail,
// mail payload. Model stubbed — no DB.
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
// ✅ NEW — never post to the real chat spaces from tests
delete process.env.RENTAL_EXECUTIVE_URL;
delete process.env.CMD_URL;
delete process.env.RENTAL_MANAGER_URL;
const EbMaster = require("../models/Admin/EbMasterSchema/EbMasterSchema");
const MediaOnboarding = require("../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema");
const C = require("../controllers/Admin/EbMasterController/EbMasterController");
const V = require("../controllers/Admin/EbMasterController/EbMasterViewController");
const E = require("../controllers/Admin/EbMasterController/ebHelpers");
const { EbTnpdclBill } = require("../models/Admin/EbMasterSchema/EbTnpdclSchema");
const { buildEbCmdMailPayload } = require("../controllers/Admin/EbMasterController/ebCmdMail");

const oid = () => new mongoose.Types.ObjectId();
const MEDIA_ID = oid();
const F1 = oid();
const F2 = oid();
const F3 = oid();
const EXEC = { _id: oid(), userType: 1, userName: "Ramesh" };
const CMD = { _id: oid(), userType: 3, userName: "CMD" };
const RM = { _id: oid(), userType: 2, userName: "Manager" };
const REXEC = { _id: oid(), userType: 1, userName: "Suresh" }; // ✅ NEW — Rental Executive

const q = (v) => ({ sort() { return this; }, select() { return this; }, lean: async () => v, then: (ok, ko) => Promise.resolve(v).then(ok, ko) });
const mockRes = () => {
  const r = { status(c) { r.code = c; return r; }, json(j) { r.body = j; return r; } };
  return r;
};
const file = (fieldname, name) => ({ fieldname, originalname: name, mimetype: name.endsWith(".pdf") ? "application/pdf" : "image/jpeg", size: 1000 });
const processFile = (f) => ({ originalName: f.originalname, fileName: f.originalname, filePath: `https://cdn/${f.originalname}`, mimeType: f.mimetype, size: f.size, fileType: "x", uploadedAt: new Date() });
const DOCS = [file("saleDeedPDF", "sale.pdf"), file("consentLetterPDF", "consent.pdf"), file("applicantPhoto", "photo.jpg"), file("applicantIdCopyPDF", "id.pdf"), file("gstCertificatePDF", "gst.pdf"), file("applicationPDF", "app.pdf") /* ✅ NEW — mandatory for New */];

const withStubs = async (stubs, fn) => {
  const saved = stubs.map(([o, k]) => [o, k, o[k]]);
  stubs.forEach(([o, k, v]) => { o[k] = v; });
  try { return await fn(); } finally { saved.forEach(([o, k, v]) => { o[k] = v; }); }
};
const media = {
  _id: MEDIA_ID,
  mediaName: "Anna Nagar Site",
  mediaDetails: [
    { _id: F1, mediaCode: "CHN-0012-A", mediaName: "Face A", city: "Chennai", location: "Anna Nagar", state: "TN", width: 40, height: 20, totalSqFt: 800, frontView: { filePath: "https://cdn/f1.jpg" } },
    { _id: F2, mediaCode: "CHN-0012-B", mediaName: "Face B", city: "Chennai" },
    { _id: F3, mediaCode: "CHN-0012-C", mediaName: "Face C", city: "Chennai" },
  ],
};

// one in-memory "collection"
let store;
const asDoc = (o) => Object.assign(o, { async save() { return this; }, markModified() {}, toObject() { const { save, markModified, toObject, ...rest } = this; return JSON.parse(JSON.stringify(rest), (k, v) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T/.test(v) ? new Date(v) : v)); } });
const T_OK = oid(); // fetched TNPDCL bill of the test line's service number
const T_OTHER = oid(); // … of another connection
const fetchedBills = {};
const stubs = () => [
  [EbTnpdclBill, "findById", (id) => q(fetchedBills[String(id)] || null)],
  [MediaOnboarding, "findById", () => q(media)],
  [MediaOnboarding, "find", () => q([media])], // ✅ NEW — face size / front view
  [EbMaster, "create", async (o) => { const d = asDoc({ _id: oid(), ...o }); store.push(d); return d; }],
  [EbMaster, "findById", (id) => q(store.find((d) => String(d._id) === String(id)) || null)],
  [EbMaster, "findOne", (f) => q(store.find((d) => (d.bills || []).some((b) => String(b._id) === String(f["bills._id"]))) || null)],
  [EbMaster, "find", (f = {}) => q(store.map((d) => d.toObject()).filter((d) => matchesOr(d, f.$or)))],
];
// ✅ the search filter: { $or: [{ "a.b": /rx/ }, ...] } — dotted paths, arrays flattened
const valuesAt = (o, path) => path.split(".").reduce((vals, k) => vals.flatMap((v) => (v == null ? [] : Array.isArray(v[k]) ? v[k] : [v[k]])), [o]);
const matchesOr = (d, or) => !or || or.some((c) => Object.entries(c).some(([p, rx]) => valuesAt(d, p).some((v) => v != null && rx.test(String(v)))));
const call = async (fn, body, { user = EXEC, files = [] } = {}) => {
  const res = mockRes();
  await withStubs(stubs(), () => fn({ body, files, user, processFile }, res));
  return res;
};
const ok = (res) => assert.strictEqual(res.code, 200, JSON.stringify(res.body));
const err = (res, code, rx) => { assert.strictEqual(res.code, code, JSON.stringify(res.body)); assert.match(res.body.message, rx); };

const newBody = {
  entryType: "1", mediaId: String(MEDIA_ID), mediaDetailIds: JSON.stringify([String(F1), String(F2), String(F1)]),
  applicantName: "Adinn Advertising", address: "12, Anna Salai", applicationDate: "2026-12-05", applicationReferenceNo: "TNEB/APP/889",
  supplyType: "Commercial Supply", loadApplied: "5 KW", phase: "3", applicationFee: "1500",
};

test("EB1 helpers: faces / balance items / advance / ifsc / bill role / status type", () => {
  assert.deepStrictEqual(E.readFaceIds({ mediaDetailIds: `${F1},${F2},${F1}` }), [String(F1), String(F2)]);
  assert.throws(() => E.readFaceIds({ mediaDetailIds: "[]" }), /Select at least one face/);
  const bal = E.readBalance({ payee: { payeeName: "Ramesh", payeePhone: "9876543210" }, items: '[{"name":"AD","amount":2000},{"name":"Wireman","amount":3000}]' }, 0);
  assert.deepStrictEqual([bal.totalAmount, bal.balanceAmount], [5000, 5000]);
  assert.throws(() => E.readBalance({ payee: { payeeName: "R", payeePhone: "9876543210" }, items: [{ name: "AD", amount: 1 }, { name: "ad", amount: 2 }] }), /Duplicate item name: ad/);
  assert.throws(() => E.readBalance({ payee: { payeeName: "R", payeePhone: "9876543210" }, items: [{ name: "", amount: 1 }] }), /Item 1: name is required/);
  assert.throws(() => E.readBalance({ payee: { payeeName: "R", payeePhone: "9876543210" }, items: [{ name: "AD", amount: 0 }] }), /Item 1: amount must be greater than 0/);
  assert.throws(() => E.readBalance({ payee: { payeeName: "R", payeePhone: "9876543210" }, items: [{ name: "AD", amount: 8000 }] }, 10000), /Total \(8000\) cannot be less than other amount paid \(10000\)/);
  assert.throws(() => E.readAdvance({ advance: { payeeName: "R", payeePhone: "123", amount: 1 } }), /payeePhone must be 10 digits/);
  // ✅ NEW — percentage split: rounding goes to the last row, so the amounts always tally with the balance
  const sp = E.splitByPercent([{ name: "A", percent: 33.33 }, { name: "B", percent: 33.33 }, { name: "C", percent: 33.34 }], 1000.01);
  assert.deepStrictEqual(sp.map((r) => r.amount), [333.3, 333.3, 333.41]);
  assert.strictEqual(Math.round(sp.reduce((t, r) => t + r.amount, 0) * 100) / 100, 1000.01);
  assert.throws(() => E.splitByPercent([{ name: "A", percent: 80 }, { name: "a", percent: 20 }], 100), /Duplicate item name: a/);
  // ✅ NEW — Payment Receiver share: receiver + items = 100 %, receiver amount kept out of the items
  const rb = E.readBalance({ payee: { payeeName: "deo", payeePhone: "9876543210", payeePercent: 20 }, items: [{ name: "New WireMan", percent: 30 }, { name: "New AE", percent: 50 }] }, 10000, 50000);
  assert.strictEqual(rb.payeePercent, 20);
  assert.strictEqual(rb.payeeAmount, 8000);
  assert.deepStrictEqual(rb.items.map((r) => r.amount), [12000, 20000]);
  assert.strictEqual(rb.balanceAmount, 40000);
  assert.throws(() => E.readBalance({ payee: { payeeName: "deo", payeePhone: "9876543210", payeePercent: 20 }, items: [{ name: "A", percent: 20 }, { name: "B", percent: 80 }] }, 10000, 50000), /Percentages must add up to 100% \(now 120%\)/);
  assert.throws(() => E.readBalance({ payee: { payeeName: "deo", payeePhone: "9876543210", payeePercent: 100 }, items: [{ name: "A", percent: 1 }] }, 10000, 50000), /payeePercent must be 0 or more and below 100/);
  assert.strictEqual(E.readBalance({ payee: { payeeName: "deo", payeePhone: "9876543210" }, items: [{ name: "A", percent: 100 }] }, 10000, 50000).payeeAmount, 0);
  assert.throws(() => E.readConnection({ ifsc: "sbin123" }), /ifsc is invalid/);
  assert.strictEqual(E.readConnection({ ifsc: "sbin0001234" }).ifsc, "SBIN0001234");
  assert.strictEqual(E.billApprovalRole(4999), 2);
  assert.strictEqual(E.billApprovalRole(5000), 3);
  assert.strictEqual(E.billDaysOf(new Date("2026-10-15"), new Date("2026-12-02")), 49);
});

test("EB2 New line: application → CMD → receipt → advance → CMD → balance → CMD → connection (Active)", async () => {
  store = [];
  // validation
  // ✅ documents mandatory for New: none / some missing → 400 naming the missing ones
  err(await call(C.saveEbApplication, newBody), 400,
    /Upload the mandatory documents: Application PDF, Sale Deed, Consent Letter From Owner, Applicant Photo, Copy of Applicant ID$/); // ✅ GST optional
  err(await call(C.saveEbApplication, newBody, { files: DOCS.slice(0, 3) }), 400,
    /Upload the mandatory documents: Application PDF, Copy of Applicant ID$/); // ✅ Application PDF — New only
  assert.strictEqual(store.length, 0);
  err(await call(C.saveEbApplication, newBody, { files: DOCS, user: CMD }), 403, /Only License & EB Executive or Rental Executive/);
  err(await call(C.saveEbApplication, { ...newBody, mediaDetailIds: JSON.stringify([String(oid())]) }, { files: DOCS }), 400, /does not belong to this media/);
  err(await call(C.saveEbApplication, { ...newBody, phase: "2" }, { files: DOCS }), 400, /phase must be 1 or 3/);
  // ✅ NEW — Connection / Supply Type: required, one of the 6 types
  err(await call(C.saveEbApplication, { ...newBody, supplyType: "" }, { files: DOCS }), 400, /supplyType is required/);
  err(await call(C.saveEbApplication, { ...newBody, supplyType: "LT-V" }, { files: DOCS }), 400, /supplyType must be one of Temporary Connection, Permanent Connection, Commercial Supply, Industrial Supply, Construction Purpose, Other/);
  err(await call(C.saveEbApplication, { ...newBody, applicationFee: "0" }, { files: DOCS }), 400, /applicationFee must be greater than 0/);
  err(await call(C.saveEbApplication, newBody, { files: [...DOCS.slice(0, 2), file("applicantPhoto", "photo.pdf"), ...DOCS.slice(3)] }), 400, /applicantPhoto must be an image file/);

  // Step 1
  let res = await call(C.saveEbApplication, newBody, { files: DOCS });
  ok(res);
  const id = String(res.body.data.ebConnectionId);
  assert.strictEqual(res.body.message, "EB application sent for Rental Manager approval"); // ✅ CHANGED — Rental Manager first
  assert.strictEqual(res.body.data.ebStatusType, 1);
  assert.strictEqual(res.body.data.faces.length, 2);
  assert.strictEqual(res.body.data.mediaCodes, "CHN-0012-A, CHN-0012-B");
  assert.strictEqual(res.body.data.application.documents.applicantPhoto.originalName, "photo.jpg");
  assert.strictEqual(res.body.data.application.supplyType, "Commercial Supply"); // ✅ NEW
  assert.strictEqual("categoryOfSupply" in res.body.data.application, false);

  // a face can be in another line too
  ok(await call(C.saveEbApplication, { ...newBody, mediaDetailIds: JSON.stringify([String(F1), String(F3)]) }, { files: DOCS }));

  // ✅ NEW — the Rental Executive (userType 1) can create an EB application too (submitter step = Rental Executive)
  res = await call(C.saveEbApplication, newBody, { files: DOCS, user: REXEC });
  ok(res);
  assert.strictEqual(res.body.data.ebStatusType, 1);
  const rexecSteps = res.body.data.application.approvalSteps;
  assert.deepStrictEqual([Number(rexecSteps[0].role), rexecSteps[0].roleName, rexecSteps[0].by], [1, "Rental Executive", "Suresh"]);
  assert.strictEqual(rexecSteps[1].status, "Pending");
  store.pop(); // keep the rest of the flow unchanged
  err(await call(C.saveEbApplication, newBody, { files: DOCS, user: RM }), 403, /Only License & EB Executive or Rental Executive/);

  // Step 2 reject → resubmit → approve
  err(await call(C.approveEbApplication, { ebConnectionId: id, action: 2 }, { user: CMD }), 400, /remark is required to reject/);
  err(await call(C.approveEbApplication, { ebConnectionId: id, action: 1 }), 403, /Only Rental Manager or CMD can approve/);
  res = await call(C.approveEbApplication, { ebConnectionId: id, action: 2, remark: "GST copy not clear" }, { user: CMD });
  ok(res);
  assert.strictEqual(res.body.data.application.status, "Rejected");
  err(await call(C.saveEbReceipt, { ebConnectionId: id, receiptDate: "2026-12-06" }, { files: [file("receiptPDF", "r.pdf")] }), 400, /Application not approved yet/);
  res = await call(C.saveEbApplication, { ebConnectionId: id, applicationFee: "1800" });
  ok(res);
  assert.strictEqual(res.body.message, "EB application resubmitted for Rental Manager approval");
  assert.strictEqual(res.body.data.application.resubmitCount, 1);
  res = await call(C.approveEbApplication, { ebConnectionId: id, action: 1 }, { user: CMD });
  ok(res);
  assert.strictEqual(res.body.data.ebStatusType, 2);
  assert.strictEqual(res.body.data.mailSent, false); // MAIL_MODE not production in tests
  err(await call(C.saveEbApplication, { ebConnectionId: id, applicationFee: "1900" }), 400, /Application already approved — cannot edit/);

  // Step 3
  err(await call(C.saveEbAdvanceRequest, { ebConnectionId: id, advance: { payeeName: "Ramesh", payeePhone: "9876543210", amount: 10000 } }), 400, /Receipt not uploaded yet/);
  // ✅ receiptAmount not sent → the approved application fee (1800); timeline shows it
  res = await call(C.saveEbReceipt, { ebConnectionId: id, receiptNo: "R-55021", receiptDate: "2026-12-06" }, { files: [file("receiptPDF", "r.pdf")] });
  ok(res);
  assert.strictEqual(res.body.data.receipt.receiptAmount, 1800);
  const det = (await call(V.getEbConnectionDetail, { ebConnectionId: id })).body.data;
  assert.ok(det.timeline.some((t) => /Receipt uploaded \(R-55021, ₹1,800\)/.test(t.title || t.action || "")), JSON.stringify(det.timeline));
  // ✅ NEW — Payment Type DD: DD PDF + URN Number + Beneficiary Name required; Online clears them
  err(await call(C.saveEbReceipt, { ebConnectionId: id, paymentType: "Cash" }), 400, /paymentType must be Online or DD/);
  err(await call(C.saveEbReceipt, { ebConnectionId: id, paymentType: "DD", urnNumber: "DD-1", beneficiaryName: "X" }), 400, /ddPDF is required for DD/);
  err(await call(C.saveEbReceipt, { ebConnectionId: id, paymentType: "DD", beneficiaryName: "X" }, { files: [file("ddPDF", "dd.pdf")] }), 400, /urnNumber is required for DD/);
  res = await call(C.saveEbReceipt, { ebConnectionId: id, paymentType: "DD", urnNumber: "DD-753785497", beneficiaryName: "The Commissioner" }, { files: [file("ddPDF", "dd.pdf")] });
  ok(res);
  assert.deepStrictEqual([res.body.data.receipt.paymentType, res.body.data.receipt.urnNumber, res.body.data.receipt.beneficiaryName, res.body.data.receipt.ddPDF.originalName, res.body.data.receipt.receiptNo], ["DD", "DD-753785497", "The Commissioner", "dd.pdf", "R-55021"]);
  res = await call(C.saveEbReceipt, { ebConnectionId: id, paymentType: "Online" });
  assert.deepStrictEqual([res.body.data.receipt.paymentType, res.body.data.receipt.urnNumber, res.body.data.receipt.ddPDF], ["Online", "", null]);
  res = await call(C.saveEbReceipt, { ebConnectionId: id, receiptNo: "R-55021", receiptDate: "2026-12-06", receiptAmount: "1800" }, { files: [file("receiptPDF", "r.pdf")] });
  ok(res);
  assert.strictEqual(res.body.data.ebStatusType, 3);
  // receipt shows in the list row
  const lr = (await call(V.listEbConnections, { ebStatusType: 3 })).body.data.list.find((r) => String(r.ebConnectionId) === id);
  assert.deepStrictEqual([lr.receipt.receiptNo, lr.receipt.receiptAmount, lr.receipt.receiptPDF.originalName], ["R-55021", 1800, "r.pdf"]);
  // ✅ NEW — faces carry size / front view of the site face (Combined Sites Details popup): list, detail, bill list
  const f1 = (faces) => faces.find((x) => x.mediaCode === "CHN-0012-A");
  assert.strictEqual(lr.faces.length, 2);
  assert.deepStrictEqual([f1(lr.faces).width, f1(lr.faces).height, f1(lr.faces).totalSqFt, f1(lr.faces).frontView, f1(lr.faces).mediaName], [40, 20, 800, "https://cdn/f1.jpg", "Face A"]);
  assert.deepStrictEqual([f1(det.faces).width, f1(det.faces).frontView], [40, "https://cdn/f1.jpg"]);
  const f2 = lr.faces.find((x) => x.mediaCode === "CHN-0012-B");
  assert.deepStrictEqual([f2.width, f2.frontView], [0, ""]);

  // Step 4 / 5
  // ✅ NEW — total EB amount required with the advance, and ≥ the advance
  err(await call(C.saveEbAdvanceRequest, { ebConnectionId: id, advance: { payeeName: "Ramesh", payeePhone: "9876543210", amount: 10000 } }), 400, /totalAmount is required/);
  err(await call(C.saveEbAdvanceRequest, { ebConnectionId: id, advance: { payeeName: "Ramesh", payeePhone: "9876543210", amount: 10000, totalAmount: 8000 } }), 400,
    /totalAmount must be greater than or equal to the other amount/);
  res = await call(C.saveEbAdvanceRequest, { ebConnectionId: id, advance: { payeeName: "Ramesh", payeePhone: "9876543210", amount: 10000, totalAmount: 50000 } });
  ok(res);
  assert.strictEqual(res.body.data.ebStatusType, 4);
  assert.deepStrictEqual([res.body.data.advanceRequest.amount, res.body.data.advanceRequest.totalAmount], [10000, 50000]); // ✅ NEW
  err(await call(C.saveEbReceipt, { ebConnectionId: id, receiptDate: "2026-12-07" }), 400, /Other Amount already requested/);
  err(await call(C.saveEbBalanceRequest, { ebConnectionId: id, payee: {}, items: [] }), 400, /Other Amount not approved yet/);
  ok(await call(C.approveEbAdvance, { ebConnectionId: id, action: 1 }, { user: CMD }));
  err(await call(C.saveEbAdvanceRequest, { ebConnectionId: id, advance: { payeeName: "Ramesh", payeePhone: "9876543210", amount: 12000, totalAmount: 50000 } }), 400, /Other Amount already approved — cannot edit/);

  // Step 6 / 7 — ✅ CHANGED: the advance has a total (50000) → the balance 40000 is split by percentage (must be 100 %)
  const payee = { payeeName: "Ramesh", payeePhone: "9876543210" };
  err(await call(C.saveEbBalanceRequest, { ebConnectionId: id, payee, items: [{ name: "AD", percent: 50 }, { name: "Wireman", percent: 40 }] }), 400,
    /Percentages must add up to 100% \(now 90%\)/);
  err(await call(C.saveEbBalanceRequest, { ebConnectionId: id, payee, items: [{ name: "AD", percent: 60 }, { name: "Wireman", percent: 50 }] }), 400,
    /Percentages must add up to 100% \(now 110%\)/);
  // ✅ CHANGED — a share can be a fixed amount (₹); receiver + items must then tally with the balance (40000)
  err(await call(C.saveEbBalanceRequest, { ebConnectionId: id, payee, items: [{ name: "AD", amount: 30000 }] }), 400, /must add up to the Balance Amount 40000 \(now 30000\)/);
  err(await call(C.saveEbBalanceRequest, { ebConnectionId: id, payee: { ...payee, payeeAmount: 40000 }, items: [{ name: "AD", amount: 10 }] }), 400, /payeeAmount must be 0 or more and below the balance amount/);
  // ✅ NEW — % and ₹ cannot be mixed
  err(await call(C.saveEbBalanceRequest, { ebConnectionId: id, payee: { ...payee, payeeAmount: 7600 }, items: [{ name: "AD", percent: 70 }] }), 400, /every share as a percentage or every share as a fixed amount/);
  err(await call(C.saveEbBalanceRequest, { ebConnectionId: id, payee: { ...payee, payeePercent: 20 }, items: [{ name: "AD", amount: 30400 }] }), 400, /every share as a percentage or every share as a fixed amount/);
  {
    const mx = E.readBalance({ payee: { ...payee, payeeAmount: 7600 }, items: [{ name: "AE", amount: 26600 }, { name: "Wireman", amount: 3800 }] }, 12000, 50000);
    assert.deepStrictEqual([mx.balanceAmount, mx.payeeAmount, mx.payeePercent, mx.payeeFixed], [38000, 7600, 0, true]);
    assert.deepStrictEqual(mx.items.map((it) => [it.name, it.amount, it.percent, it.fixed]), [["AE", 26600, 0, true], ["Wireman", 3800, 0, true]]);
    // all ₹, no receiver share: items alone must make the balance
    const r2 = E.readBalance({ payee, items: [{ name: "A", amount: 30000 }, { name: "B", amount: 8000 }] }, 12000, 50000);
    assert.deepStrictEqual([r2.payeeAmount, r2.payeeFixed, ...r2.items.map((it) => it.amount)], [0, false, 30000, 8000]);
  }
  res = await call(C.saveEbBalanceRequest, {
    ebConnectionId: id,
    payee,
    items: [{ name: "AD", percent: 5 }, { name: "Wireman", percent: 7.5 }, { name: "Line Shifting", percent: 87.5 }],
  });
  ok(res);
  const b = res.body.data.balanceRequest;
  assert.deepStrictEqual([b.totalAmount, b.advancePaid, b.balanceAmount], [50000, 10000, 40000]);
  assert.deepStrictEqual(b.items.map((it) => [it.name, it.percent, it.amount]), [["AD", 5, 2000], ["Wireman", 7.5, 3000], ["Line Shifting", 87.5, 35000]]);
  assert.strictEqual(res.body.data.ebStatusType, 6);
  err(await call(C.saveEbConnection, { ebConnectionId: id }), 400, /Balance not approved yet/);
  res = await call(C.approveEbBalance, { ebConnectionId: id, action: 1 }, { user: CMD });
  ok(res);
  assert.deepStrictEqual(res.body.data.overall, { applicationFee: 1800, advanceAmount: 10000, balanceAmount: 40000, totalAmount: 50000, grandTotal: 51800 });
  // advance / balance show in the list row (status + approver)
  const row = (await call(V.listEbConnections, { ebStatusType: 7 })).body.data.list.find((r) => String(r.ebConnectionId) === id);
  assert.deepStrictEqual([row.advanceRequest.payeeName, row.advanceRequest.amount, row.advanceRequest.status, row.advanceRequest.approvedBy], ["Ramesh", 10000, "Approved", "CMD"]);
  assert.deepStrictEqual([row.balanceRequest.items.length, row.balanceRequest.balanceAmount, row.balanceRequest.status], [3, 40000, "Approved"]);

  // Step 8
  err(await call(C.saveEbConnection, { ebConnectionId: id, serviceConnectionNumber: "04-123", meterNumber: "M1", bankName: "SBI", accountNumber: "1", ifsc: "X" }), 400, /ifsc is invalid/);
  // ✅ NEW — payment type: required; DD needs the DD PDF; Online needs no file
  err(await call(C.saveEbConnection, { ebConnectionId: id, serviceConnectionNumber: "04-123-456", meterNumber: "MTR998", accountHolderName: "", bankName: "SBI", accountNumber: "1234567890", ifsc: "SBIN0001234" }), 400, /paymentType is required/);
  err(await call(C.saveEbConnection, { ebConnectionId: id, serviceConnectionNumber: "04-123-456", meterNumber: "MTR998", accountHolderName: "", bankName: "SBI", accountNumber: "1234567890", ifsc: "SBIN0001234", paymentType: "Cash" }), 400, /paymentType must be Online or DD/);
  err(await call(C.saveEbConnection, { ebConnectionId: id, serviceConnectionNumber: "04-123-456", meterNumber: "MTR998", accountHolderName: "", bankName: "SBI", accountNumber: "1234567890", ifsc: "SBIN0001234", paymentType: "DD" }), 400, /ddPDF is required/);
  res = await call(C.saveEbConnection, { ebConnectionId: id, serviceConnectionNumber: "04-123-456", meterNumber: "MTR998", accountHolderName: "", bankName: "SBI", accountNumber: "1234567890", ifsc: "SBIN0001234", paymentType: "dd" }, { files: [file("ddPDF", "dd.pdf")] });
  ok(res);
  assert.strictEqual(res.body.message, "EB connection saved — line is Active");
  assert.strictEqual(res.body.data.connection.paymentType, "DD");
  assert.strictEqual(res.body.data.connection.ddPDF.originalName, "dd.pdf");
  {
    // update without a file keeps the DD PDF; switching to Online drops it
    let upd = await call(C.saveEbConnection, { ebConnectionId: id, meterNumber: "MTR998" });
    ok(upd);
    assert.strictEqual(upd.body.message, "EB connection updated");
    assert.strictEqual(upd.body.data.connection.ddPDF.originalName, "dd.pdf");
    upd = await call(C.saveEbConnection, { ebConnectionId: id, paymentType: "Online" });
    ok(upd);
    assert.strictEqual(upd.body.data.connection.paymentType, "Online");
    assert.strictEqual(upd.body.data.connection.ddPDF, null);
  }
  assert.strictEqual(res.body.data.lineStatus, "Active");
  assert.strictEqual(res.body.data.ebStatusType, 8);
  assert.strictEqual(res.body.data.connection.accountHolderName, "Adinn Advertising");

  // mail payload (balance stage → overall + items)
  const p = buildEbCmdMailPayload({ stage: "balance", line: store.find((d) => String(d._id) === id) });
  assert.strictEqual(p.mailtype, "ebcmdapproval");
  assert.strictEqual(p.data.balance.items.length, 3);
  assert.strictEqual(p.data.overall.grandTotal, 51800);
  assert.strictEqual(p.data.application.documents.length, 0); // attachments only at application stage
  const pa = buildEbCmdMailPayload({ stage: "application", line: store.find((d) => String(d._id) === id) });
  assert.strictEqual(pa.data.application.documents.length, 6); // ✅ + Application PDF
  assert.strictEqual(pa.data.site.mediaCodes, "CHN-0012-A, CHN-0012-B");
  // ✅ NEW — Site Information address = the application address (not the face location)
  assert.strictEqual(pa.data.site.fullAddress, "12, Anna Salai");
  const noAddr = { ...store.find((d) => String(d._id) === id).toObject() };
  noAddr.application = { ...noAddr.application, address: "" };
  assert.strictEqual(buildEbCmdMailPayload({ stage: "application", line: noAddr }).data.site.fullAddress, "Anna Nagar, Chennai, TN");
});

test("EB3 Existing line + bills (overlap, < 5000 Rental Manager, ≥ 5000 CMD) + list / detail / bill list", async (t) => {
  store = [];
  // ✅ NEW — bill periods cannot end in the future → fix "today" for this test
  const realBillNow = C.billClock.now;
  C.billClock.now = () => new Date("2027-03-31T06:00:00Z");
  t.after(() => { C.billClock.now = realBillNow; });
  const exBody = {
    entryType: "2", mediaId: String(MEDIA_ID), mediaDetailIds: String(F3), applicantName: "Adinn", address: "Chennai",
    supplyType: "2", loadApplied: "3 KW", phase: "1",
    serviceConnectionNumber: "04-999", meterNumber: "M9", bankName: "SBI", accountNumber: "11", ifsc: "SBIN0001234",
  };
  err(await call(C.saveEbApplication, { ...exBody, meterNumber: "" }, { files: DOCS }), 400, /meterNumber is required/);
  // ✅ CHANGED — Existing: the 5 documents are mandatory too
  err(await call(C.saveEbApplication, exBody), 400, /Upload the mandatory documents: Sale Deed, Consent Letter From Owner, Applicant Photo, Copy of Applicant ID$/);
  // ✅ CHANGED — GST Registration Certificate is optional: the 4 others are enough
  const noGst = await call(C.saveEbApplication, exBody, { files: DOCS.slice(0, 4) });
  ok(noGst);
  assert.strictEqual(noGst.body.data.application.documents.gstCertificatePDF, null);
  store.pop(); // keep the rest of the flow unchanged
  let res = await call(C.saveEbApplication, exBody, { files: DOCS });
  ok(res);
  assert.strictEqual(res.body.data.application.supplyType, "Permanent Connection"); // ✅ NEW — number 2 → its label
  assert.strictEqual(res.body.message, "Existing EB line saved");
  assert.strictEqual(res.body.data.ebStatusType, 8);
  assert.ok(Object.values(res.body.data.application.documents).every((d) => d && d.originalName));
  const id = String(res.body.data.ebConnectionId);
  err(await call(C.approveEbApplication, { ebConnectionId: id, action: 1 }, { user: CMD }), 400, /Existing EB line — no approval needed/);
  err(await call(C.saveEbApplication, { ebConnectionId: id, registeredMobileNumber: "12345" }), 400, /registeredMobileNumber must be a valid/);
  res = await call(C.saveEbApplication, { ebConnectionId: id, registeredMobileNumber: "9876543210" });
  assert.strictEqual(res.body.data.connection.registeredMobileNumber, "9876543210");
  res = await call(C.saveEbApplication, { ebConnectionId: id, meterNumber: "M10" });
  assert.strictEqual(res.body.data.connection.registeredMobileNumber, "9876543210"); // kept when not sent
  ok(res);
  assert.strictEqual(res.body.message, "Existing EB line updated");
  assert.deepStrictEqual(res.body.data.changedFields, ["meterNumber"]);

  // bills
  const lineSc = store.find((d) => String(d._id) === id).connection.serviceConnectionNumber;
  fetchedBills[T_OK] = { _id: T_OK, serviceConnectionNumber: lineSc.replace(/\D/g, "") };
  fetchedBills[T_OTHER] = { _id: T_OTHER, serviceConnectionNumber: "99999999999" };
  const period1 = { ebConnectionId: id, billFromDate: "2026-10-15", billToDate: "2026-12-02", units: 150, amount: 2500 };
  err(await call(C.saveEbBill, { ...period1, tnpdclBillId: "x" }), 400, /tnpdclBillId is not valid/);
  err(await call(C.saveEbBill, { ...period1, tnpdclBillId: String(oid()) }), 400, /fetched TNPDCL bill was not found/);
  err(await call(C.saveEbBill, { ...period1, tnpdclBillId: String(T_OTHER) }), 400, /another service connection number/);
  err(await call(C.saveEbBill, { ebConnectionId: id, billFromDate: "2026-12-02", billToDate: "2026-10-15", units: 150, amount: 2500 }), 400, /billToDate must be on or after billFromDate/);
  // ✅ NEW — no future bill period (today = 31-03-2027 IST)
  err(await call(C.saveEbBill, { ebConnectionId: id, billFromDate: "2027-03-01", billToDate: "2027-04-01", units: 1, amount: 1 }), 400, /Bill period cannot be in the future/);
  res = await call(C.saveEbBill, { ...period1, tnpdclBillId: String(T_OK) }); // no meter photo
  ok(res);
  assert.strictEqual(String(res.body.data.tnpdclBillId), String(T_OK));
  assert.strictEqual(res.body.data.meterPhoto, null);
  assert.strictEqual(res.body.message, "EB bill sent to Rental Manager for approval");
  assert.strictEqual(res.body.data.billDays, 49);
  const bill1 = String(res.body.data.ebBillId);
  err(await call(C.saveEbBill, { ebConnectionId: id, billFromDate: "2026-11-20", billToDate: "2027-01-10", units: 1, amount: 1 }), 400, /overlaps an existing bill \(2026-10-15 to 2026-12-02\)/);
  res = await call(C.saveEbBill, { ebConnectionId: id, billFromDate: "2026-12-03", billToDate: "2027-01-20", units: 300, amount: 5000 }); // typed by hand
  ok(res);
  assert.strictEqual(res.body.data.tnpdclBillId, null);
  assert.strictEqual(res.body.data.approvalRole, 3);
  const bill2 = String(res.body.data.ebBillId);

  // approvals by role
  err(await call(C.approveEbBill, { ebBillId: bill1, action: 1 }, { user: CMD }), 403, /This bill is approved by Rental Manager/);
  err(await call(C.approveEbBill, { ebBillId: bill2, action: 1 }, { user: RM }), 403, /This bill is approved by CMD/);
  err(await call(C.approveEbBill, { ebBillId: bill1, action: 1 }, { user: EXEC }), 403, /Only Rental Manager \/ CMD/);
  ok(await call(C.approveEbBill, { ebBillId: bill1, action: 1 }, { user: RM }));
  err(await call(C.saveEbBill, { ebBillId: bill1, amount: 2600 }), 400, /Bill already approved — cannot edit/);
  res = await call(C.approveEbBill, { ebBillId: bill2, action: 2, remark: "Photo blur" }, { user: CMD });
  ok(res);
  assert.strictEqual(res.body.data.status, "Rejected");
  // edit rejected bill: amount below 5000 → moves to Rental Manager
  res = await call(C.saveEbBill, { ebBillId: bill2, amount: 4800, tnpdclBillId: String(T_OK) });
  ok(res);
  assert.deepStrictEqual(res.body.data.changedFields, ["amount", "tnpdclBillId"]);
  assert.strictEqual(res.body.message, "EB bill resubmitted to Rental Manager for approval");
  assert.strictEqual(res.body.data.approvalRole, 2);
  assert.strictEqual(res.body.data.resubmitCount, 1);

  // list / detail / bill list
  res = await call(V.listEbConnections, { mediaDetailId: String(F3) });
  ok(res);
  assert.strictEqual(res.body.data.dashboard.activeLines, 1);
  assert.deepStrictEqual(res.body.data.dashboard.pendingBillApprovals, { rentalManager: 1, cmd: 0 });
  assert.strictEqual(res.body.data.dashboard.totalSpendSplit.bills, 7300); // approved 2500 + pending 4800 (rejected left out)
  assert.strictEqual(res.body.data.ebStatusTypeCounts[8], 1);
  assert.strictEqual(res.body.data.list[0].lastBill.billToDate.toISOString().slice(0, 10), "2027-01-20");
  assert.strictEqual(res.body.data.list[0].receipt, null); // Existing line — no receipt
  assert.strictEqual(res.body.data.list[0].advanceRequest, null);
  res = await call(V.listEbConnections, { ebStatusType: 1 });
  assert.strictEqual(res.body.data.list.length, 0);
  // several statuses: "1,8" / [1, 8] → the status-8 line; bad value → 400
  res = await call(V.listEbConnections, { ebStatusType: "1,8" });
  assert.strictEqual(res.body.data.list.length, 1);
  res = await call(V.listEbConnections, { ebStatusType: [1, 8], pageNumber: 1, count: 10 });
  assert.strictEqual(res.body.data.list.length, 1);
  assert.strictEqual(res.body.data.pagination.totalCount, 1);
  err(await call(V.listEbConnections, { ebStatusType: "1,9" }), 400, /ebStatusType must be 1 to 8/);

  res = await call(V.getEbConnectionDetail, { ebConnectionId: id });
  ok(res);
  assert.strictEqual(res.body.data.bills.length, 2);
  assert.deepStrictEqual(res.body.data.billSummary, { totalBills: 2, approvedAmount: 2500, pendingAmount: 4800, rejectedCount: 0 });
  assert.match(res.body.data.timeline[0].title, /Existing EB line entered/);

  res = await call(V.listEbBills, { approvalRole: 2, status: "Pending" });
  ok(res);
  assert.strictEqual(res.body.data.list.length, 1);
  assert.ok(res.body.data.list[0].faces.length >= 1 && res.body.data.list[0].faces.every((x) => x.mediaCode && "width" in x && "frontView" in x)); // ✅ NEW
  assert.strictEqual(res.body.data.list[0].serviceConnectionNumber, "04-999");
  res = await call(V.listEbBills, { fromDate: "2026-11-01", toDate: "2026-11-30" });
  assert.strictEqual(res.body.data.summary.totalBills, 1);
  // from / to month (bill month = month of billToDate): bill 1 Dec 2026 (approved), bill 2 Jan 2027 (pending); list + summary
  const inMonths = async (f) => {
    const r = await call(V.listEbBills, f);
    ok(r);
    const s = r.body.data.summary;
    return [r.body.data.list.map((b) => b.amount), s.totalBills, s.pending, s.approved];
  };
  assert.deepStrictEqual(await inMonths({ fromMonth: "2026-12", toMonth: "2027-01" }), [[4800, 2500], 2, 1, 1]);
  assert.deepStrictEqual(await inMonths({ fromMonth: "2026-12", toMonth: "2026-12" }), [[2500], 1, 0, 1]);
  assert.deepStrictEqual(await inMonths({ fromMonth: "2027-01" }), [[4800], 1, 1, 0]);
  assert.deepStrictEqual(await inMonths({ toMonth: "2026-11" }), [[], 0, 0, 0]); // period starts in Oct, bill month is Dec
  assert.deepStrictEqual(await inMonths({ fromMonth: "2026-12", toMonth: "2026-12", status: "Pending", groupBy: "line" }), [[], 0, 0, 0]);
  err(await call(V.listEbBills, { fromMonth: "2026-13" }), 400, /fromMonth must be YYYY-MM/);
  // ✅ approver summary: Rental Manager → its pending + approved bills with amounts; CMD → none here
  res = await call(V.listEbBills, { approvalRole: 2, count: 1 });
  ok(res);
  const rm = res.body.data.summary;
  assert.deepStrictEqual(
    { pending: rm.pending, pendingAmount: rm.pendingAmount, approved: rm.approved, approvedAmount: rm.approvedAmount },
    { pending: 1, pendingAmount: 4800, approved: 1, approvedAmount: 2500 },
  );
  // ✅ NEW — month-wise pending / approved (newest month first)
  assert.deepStrictEqual(rm.months, [
    { month: "2027-01", label: "Jan 2027", pending: 1, pendingAmount: 4800, approved: 0, approvedAmount: 0 },
    { month: "2026-12", label: "Dec 2026", pending: 0, pendingAmount: 0, approved: 1, approvedAmount: 2500 },
  ]);
  res = await call(V.listEbBills, { approvalRole: 3 });
  assert.strictEqual(res.body.data.summary.totalBills, 0);
  assert.deepStrictEqual(res.body.data.summary.months, []);
  assert.strictEqual(res.body.data.summary.approvedAmount, 0);
  // ✅ search (SC No. / meter / site / media code / applicant / ref No. of the line)
  res = await call(V.listEbBills, { search: "04-999" });
  ok(res);
  assert.ok(res.body.data.list.length >= 1 && res.body.data.list.every((b) => b.serviceConnectionNumber === "04-999"));
  res = await call(V.listEbBills, { search: "no-such-line-xyz" });
  assert.strictEqual(res.body.data.list.length, 0);
  // ✅ NEW — groupBy line: same line, 2 months → 1 row (latest bill) + history of both, pagination over lines
  res = await call(V.listEbBills, { search: "04-999", groupBy: "line" });
  ok(res);
  assert.strictEqual(res.body.data.list.length, 1);
  assert.strictEqual(res.body.data.pagination.totalCount, 1);
  assert.strictEqual(res.body.data.summary.totalBills, 2);
  assert.strictEqual(res.body.data.summary.totalLines, 1);
  const g = res.body.data.list[0];
  assert.deepStrictEqual({ billCount: g.billCount, totalAmount: g.totalAmount, pendingCount: g.pendingCount, approvedCount: g.approvedCount, amount: g.amount }, { billCount: 2, totalAmount: 7300, pendingCount: 1, approvedCount: 1, amount: 4800 });
  assert.deepStrictEqual(g.history.map((b) => b.amount), [4800, 2500]);
  assert.strictEqual(String(g.tnpdclBillId), String(T_OK));
  assert.ok(g.faces.length >= 1);
  err(await call(V.listEbBills, { groupBy: "site" }), 400, /groupBy must be "line"/);
  // ✅ NEW — period (bill month = month of billToDate): January 2027 → bill 2 (to 20 Jan 2027) current, bill 1 (to 02 Dec 2026) past
  const realNow = V.clock.now;
  V.clock.now = () => new Date("2027-01-10T06:00:00.000Z");
  try {
    res = await call(V.listEbBills, { approvalRole: 2, count: 1 });
    assert.deepStrictEqual(res.body.data.summary.current, { pending: 1, pendingAmount: 4800, approved: 0, approvedAmount: 0 });
    assert.deepStrictEqual(res.body.data.summary.past, { pending: 0, pendingAmount: 0, approved: 1, approvedAmount: 2500 });
    assert.strictEqual(res.body.data.summary.pendingAmount, 4800); // all: unchanged
    res = await call(V.listEbBills, { status: "Pending", period: "current" });
    assert.deepStrictEqual(res.body.data.list.map((b) => b.amount), [4800]);
    res = await call(V.listEbBills, { status: "Pending", period: "past" });
    assert.strictEqual(res.body.data.list.length, 0);
    res = await call(V.listEbBills, { status: "Approved", period: "past" });
    assert.deepStrictEqual(res.body.data.list.map((b) => b.amount), [2500]);
    res = await call(V.listEbBills, { period: "all" });
    assert.strictEqual(res.body.data.list.length, 2);
    err(await call(V.listEbBills, { period: "future" }), 400, /period must be one of all, current, past/);
  } finally {
    V.clock.now = realNow;
  }
  // ✅ NEW — Existing: advance with a Total Amount → balance split by percentage of (total − advance), like the New flow
  const adv = { payeeName: "Ravi", payeePhone: "9876543210", amount: 10000, totalAmount: 50000 };
  const payee = { payeeName: "Kumar", payeePhone: "9876543211" };
  err(await call(C.saveEbApplication, { ebConnectionId: id, advance: adv, payee, items: [{ name: "AE", percent: 80 }, { name: "Wireman", percent: 10 }] }), 400,
    /Percentages must add up to 100% \(now 90%\)/);
  res = await call(C.saveEbApplication, { ebConnectionId: id, advance: adv, payee, items: [{ name: "AE", percent: 80 }, { name: "Wireman", percent: 20 }] });
  ok(res);
  assert.strictEqual(res.body.data.advanceRequest.totalAmount, 50000);
  assert.deepStrictEqual(res.body.data.balanceRequest.items.map((i) => [i.name, i.percent, i.amount]), [["AE", 80, 32000], ["Wireman", 20, 8000]]);
  assert.deepStrictEqual([res.body.data.balanceRequest.totalAmount, res.body.data.balanceRequest.advancePaid, res.body.data.balanceRequest.balanceAmount], [50000, 10000, 40000]);
});

test("EB4 bill approved mail: payload (no CMD for Rental Manager), summary PDF only, License & EB to / cc", async () => {
  const { buildEbBillMailPayload, loadBillPdf } = require("../controllers/Admin/EbMasterController/ebBillMail");
  const keys = ["EB_TO_EMAIL", "EB_CC_EMAIL", "LICENSE_TO_EMAIL", "LICENSE_CC_EMAIL", "T0_EMail", "CC_EMail"];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    const line = {
      mediaName: "Anna Nagar Site", city: "Chennai",
      faces: [{ mediaCode: "CHN-0012-A", mediaName: "Face A", mediaType: "Hoarding", location: "2nd Avenue", city: "Chennai", state: "TN" }],
      application: { applicantName: "Adinn" },
      connection: { serviceConnectionNumber: "04-123", meterNumber: "M1", accountHolderName: "", bankName: "SBI", accountNumber: "1234567890", ifsc: "SBIN0001234" },
    };
    const bill = {
      billFromDate: new Date("2026-10-15"), billToDate: new Date("2026-12-02"), billDays: 49, units: 150, amount: 2500, remark: "",
      meterPhoto: { filePath: "https://cdn/meter.jpg" }, approvalRole: 2,
      approvalSteps: [{ role: 7, status: "Approved" }, { role: 2, status: "Approved", remark: "ok" }],
    };
    // own License & EB keys
    process.env.EB_TO_EMAIL = "a@x.com, b@x.com";
    process.env.EB_CC_EMAIL = "";
    process.env.LICENSE_TO_EMAIL = "lic@x.com"; // license key must not leak into the EB mail
    process.env.T0_EMail = "old@x.com";
    let p = buildEbBillMailPayload({ line, bill });
    assert.strictEqual(p.mailtype, "ebbillapproval");
    assert.deepStrictEqual(p.to, ["a@x.com", "b@x.com"]);
    assert.strictEqual(p.cc, undefined);
    assert.strictEqual(p.data.approvedByRole, "Rental Manager");
    assert.strictEqual(p.data.approvalRemark, "ok");
    // the summary PDF goes, never the (old) meter photo; no fetched bill → no attachment
    assert.strictEqual(p.data.bill.billPdf, null);
    assert.ok(!JSON.stringify(p).includes("meter.jpg"));
    const fetched = { _id: oid(), serviceConnectionNumber: "04123", periodKey: "2026-12", billAmount: 2500 };
    await withStubs([[EbTnpdclBill, "findById", (id) => q(String(id) === String(fetched._id) ? fetched : null)]], async () => {
      assert.strictEqual(await loadBillPdf(bill), null);
      assert.strictEqual(await loadBillPdf({ ...bill, tnpdclBillId: oid() }), null);
      const billPdf = await loadBillPdf({ ...bill, tnpdclBillId: fetched._id });
      assert.strictEqual(billPdf.fileName, "EB_Bill_Summary_04123_2026-12.pdf");
      assert.strictEqual(Buffer.from(billPdf.contentBase64, "base64").subarray(0, 5).toString(), "%PDF-");
      assert.deepStrictEqual(buildEbBillMailPayload({ line, bill, billPdf }).data.bill.billPdf, billPdf);
    });
    await withStubs([[EbTnpdclBill, "findById", () => { throw new Error("db"); }]], async () =>
      assert.strictEqual(await loadBillPdf({ ...bill, tnpdclBillId: fetched._id }), null)); // never blocks the mail
    assert.strictEqual(p.data.site.fullAddress, "2nd Avenue, Chennai, TN"); // ✅ no application address → face address
    assert.strictEqual(buildEbBillMailPayload({ line: { ...line, application: { applicantName: "Adinn", address: " arapalayam " } }, bill }).data.site.fullAddress, "arapalayam"); // ✅ NEW
    assert.strictEqual(p.data.bill.billFromDate, "15-10-2026");
    assert.strictEqual(p.data.connection.accountHolderName, "Adinn");
    assert.deepStrictEqual([p.data.connection.bankName, p.data.connection.accountNumber, p.data.connection.ifsc], ["SBI", "1234567890", "SBIN0001234"]);
    assert.ok(!/cmd/i.test(JSON.stringify(p.data)), "no CMD wording for a Rental Manager bill");
    // not set → T0_EMail / CC_EMail
    delete process.env.EB_TO_EMAIL;
    process.env.CC_EMail = "cc@x.com";
    p = buildEbBillMailPayload({ line, bill: { ...bill, approvalRole: 3 } });
    assert.deepStrictEqual([p.to, p.cc], [["old@x.com"], ["cc@x.com"]]);
    assert.strictEqual(p.data.approvedByRole, "CMD");
  } finally {
    keys.forEach((k) => (prev[k] === undefined ? delete process.env[k] : (process.env[k] = prev[k])));
  }
});

// ✅ NEW — Rental Manager step: application / advance / balance go Executive → Rental Manager → CMD;
// the CMD can decide directly (Manager step → Skipped); bills unchanged.
test("EB8 Rental Manager step: Manager approve → CMD; CMD direct → Skipped; Manager reject; guards; timeline", async () => {
  store = [];
  let res = await call(C.saveEbApplication, newBody, { files: DOCS });
  ok(res);
  const id = String(res.body.data.ebConnectionId);
  let a = res.body.data.application;
  assert.deepStrictEqual(a.approvalSteps.map((s) => [Number(s.role), s.status]), [[1, "Approved"], [2, "Pending"], [3, "Pending"]]);
  assert.deepStrictEqual([a.managerApprovalStatus, a.pendingManagerApproval], ["Pending", true]);
  assert.strictEqual(res.body.data.nextAction, "Waiting for Rental Manager approval (application)");

  err(await call(C.approveEbApplication, { ebConnectionId: id, action: 2 }, { user: RM }), 400, /remark is required to reject/);
  res = await call(C.approveEbApplication, { ebConnectionId: id, action: 1, remark: "Docs ok" }, { user: RM });
  ok(res);
  assert.strictEqual(res.body.message, "EB application approved by Rental Manager — sent to CMD");
  a = res.body.data.application;
  assert.deepStrictEqual([a.status, a.managerApprovalStatus, a.pendingManagerApproval], ["Pending", "Approved", false]);
  assert.strictEqual(res.body.data.ebStatusType, 1);
  assert.strictEqual(res.body.data.nextAction, "Waiting for CMD approval (application)");
  assert.strictEqual("mailSent" in res.body.data, false); // no mail on the Manager approval
  err(await call(C.approveEbApplication, { ebConnectionId: id, action: 1 }, { user: RM }), 400, /Rental Manager approval is already Approved/);
  res = await call(C.approveEbApplication, { ebConnectionId: id, action: 1 }, { user: CMD });
  ok(res);
  a = res.body.data.application;
  assert.deepStrictEqual(a.approvalSteps.map((s) => [Number(s.role), s.status]), [[1, "Approved"], [2, "Approved"], [3, "Approved"]]);
  assert.strictEqual(res.body.data.ebStatusType, 2);
  err(await call(C.approveEbApplication, { ebConnectionId: id, action: 1 }, { user: RM }), 400, /no longer pending — CMD has already decided/);

  // advance: CMD decides directly → Manager step Skipped
  ok(await call(C.saveEbReceipt, { ebConnectionId: id, receiptNo: "R1", receiptDate: "2026-12-06" }, { files: [file("receiptPDF", "r.pdf")] }));
  res = await call(C.saveEbAdvanceRequest, { ebConnectionId: id, advance: { payeeName: "Ramesh", payeePhone: "9876543210", amount: 10000, totalAmount: 50000 } });
  ok(res);
  assert.strictEqual(res.body.message, "Other Amount request sent for Rental Manager approval");
  assert.strictEqual(res.body.data.advanceRequest.pendingManagerApproval, true);
  res = await call(C.approveEbAdvance, { ebConnectionId: id, action: 1 }, { user: CMD });
  ok(res);
  const adv = res.body.data.advanceRequest;
  assert.deepStrictEqual(adv.approvalSteps.map((s) => [Number(s.role), s.status]), [[1, "Approved"], [2, "Skipped"], [3, "Approved"]]);
  assert.strictEqual(adv.managerApprovalStatus, "Skipped");
  err(await call(C.approveEbAdvance, { ebConnectionId: id, action: 1 }, { user: RM }), 400, /no longer pending/);

  // balance: Manager rejects → Rejected; resubmit → Manager Pending again
  res = await call(C.saveEbBalanceRequest, { ebConnectionId: id, payee: { payeeName: "Ramesh", payeePhone: "9876543210" }, items: [{ name: "AD", percent: 100 }] });
  ok(res);
  res = await call(C.approveEbBalance, { ebConnectionId: id, action: 2, remark: "Split wrong" }, { user: RM });
  ok(res);
  assert.strictEqual(res.body.message, "Balance rejected by Rental Manager");
  assert.deepStrictEqual([res.body.data.balanceRequest.status, res.body.data.balanceRequest.rejectReason, res.body.data.balanceRequest.managerApprovalStatus], ["Rejected", "Split wrong", "Rejected"]);
  assert.strictEqual(res.body.data.nextAction, "Edit & resubmit balance");
  res = await call(C.saveEbBalanceRequest, { ebConnectionId: id, payee: { payeeName: "Ramesh", payeePhone: "9876543210" }, items: [{ name: "AD", percent: 60 }, { name: "Wireman", percent: 40 }] });
  ok(res);
  assert.strictEqual(res.body.message, "Balance request resubmitted for Rental Manager approval");
  assert.deepStrictEqual([res.body.data.balanceRequest.status, res.body.data.balanceRequest.managerApprovalStatus, res.body.data.balanceRequest.resubmitCount], ["Pending", "Pending", 1]);

  // only Rental Manager / CMD
  err(await call(C.approveEbBalance, { ebConnectionId: id, action: 1 }, { user: EXEC }), 403, /Only Rental Manager or CMD can approve/);

  // list row + dashboard + timeline
  const list = (await call(V.listEbConnections, {})).body.data;
  const row = list.list.find((r) => String(r.ebConnectionId) === id);
  assert.deepStrictEqual([row.applicationManagerApprovalStatus, row.advanceRequest.managerApprovalStatus, row.balanceRequest.pendingManagerApproval], ["Approved", "Skipped", true]);
  assert.strictEqual(list.dashboard.pendingManagerApprovals, 1);
  const det = (await call(V.getEbConnectionDetail, { ebConnectionId: id })).body.data;
  const titles = det.timeline.map((t) => t.title);
  assert.ok(titles.includes("Application approved by Rental Manager"), JSON.stringify(titles));
  assert.ok(titles.includes("Application approved by CMD"));
  assert.ok(titles.includes("Balance rejected by Rental Manager"));

  // an older Pending block (no Manager step) — the Manager can still approve it
  const old = { status: "Pending", approvalSteps: [{ role: 1, status: "Approved" }, { role: 3, status: "Pending" }] };
  assert.strictEqual(E.managerStatusOf(old), "Pending");
  E.managerDecide(old, 1, "", RM, new Date());
  assert.deepStrictEqual(old.approvalSteps.map((s) => [s.role, s.status]), [[1, "Approved"], [2, "Approved"], [3, "Pending"]]);
  // bills keep their single approver (no Manager step)
  assert.deepStrictEqual(E.newBlock(EXEC, new Date(), 2).approvalSteps.map((s) => s.role), [1, 2]);
  assert.deepStrictEqual(E.newBlock(EXEC, new Date(), 3).approvalSteps.map((s) => s.role), [1, 3]);
});

test("EB9 list: managerPending filter + waitingFor", async () => {
  store = [];
  const a = String((await call(C.saveEbApplication, newBody, { files: DOCS })).body.data.ebConnectionId);
  const b = String((await call(C.saveEbApplication, newBody, { files: DOCS })).body.data.ebConnectionId);
  ok(await call(C.approveEbApplication, { ebConnectionId: b, action: 1 }, { user: RM }));
  let d = (await call(V.listEbConnections, { ebStatusType: 1 })).body.data;
  const row = (id) => d.list.find((r) => String(r.ebConnectionId) === id);
  assert.deepStrictEqual([row(a).waitingFor, row(a).managerApprovalStatus, row(b).waitingFor, row(b).managerApprovalStatus], ["Rental Manager", "Pending", "CMD", "Approved"]);
  d = (await call(V.listEbConnections, { ebStatusType: 1, managerPending: 1 })).body.data;
  assert.deepStrictEqual(d.list.map((r) => String(r.ebConnectionId)), [a]);
  assert.strictEqual(d.pagination.totalCount, 1);
  // ✅ NEW — waitingFor filter + counts + status names
  assert.deepStrictEqual(d.waitingCounts[1], { manager: 1, cmd: 1 });
  assert.strictEqual(d.list[0].ebStatusTypeName, "Application waiting for Rental Manager approval");
  d = (await call(V.listEbConnections, { ebStatusType: 1, waitingFor: "cmd" })).body.data;
  assert.deepStrictEqual(d.list.map((r) => [String(r.ebConnectionId), r.ebStatusTypeName]), [[b, "Application waiting for CMD approval"]]);
  err(await call(V.listEbConnections, { waitingFor: "x" }), 400, /waitingFor must be manager, cmd or any/);
  d = (await call(V.listEbConnections, { ebStatusType: "1,4,6", waitingFor: "any" })).body.data;
  assert.deepStrictEqual(d.list.map((r) => String(r.ebConnectionId)).sort(), [a, b].sort());
  ok(await call(C.approveEbApplication, { ebConnectionId: a, action: 2, remark: "No" }, { user: RM }));
  d = (await call(V.listEbConnections, { ebStatusType: 1 })).body.data;
  assert.strictEqual(d.list.find((r) => String(r.ebConnectionId) === a).ebStatusTypeName, "Application rejected");
});
