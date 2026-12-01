// ✅ NEW — License request flow: create → approve (Executive → Manager → CMD) →
// ledger payment (ledger-save entryType "license") → license save (licenseRequestId).
// No DB: model calls stubbed.
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const LicenseRequest = require("../models/Admin/MediaOnboardingSchema/LicenseRequestSchema");
const LicenseMaster = require("../models/Admin/MediaOnboardingSchema/LicenseMasterSchema");
const MediaOnboarding = require("../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema");
const R = require("../controllers/Admin/MediaOnboardingController/LicenseMaster/LicenseRequestController");
const M = require("../controllers/Admin/MediaOnboardingController/LicenseMaster/LicenseMasterController");
const Ledger = require("../controllers/Admin/MediaOnboardingController/LedgerNew2Controller");

process.env.GST_PERCENTAGE = "18";
// ✅ NEW — CMD approval gives an ADINN OOH bill number (registry / counter) → stubbed, no DB
const adinnOohBills = require("../utils/adinnOohBills");
const billNoCalls = [];
adinnOohBills.ensureLicenseAdinnOohBill = async (o) => { billNoCalls.push(o); return "ADNOOHBILL0112202640"; };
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
const noSave = [LicenseRequest.prototype, "save", async function () { return this; }];
const user = (userType, userName = `U${userType}`) => ({ userType, userName, _id: oid() });
const newBody = {
  mediaId: MEDIA_ID, mediaDetailId: FACE_ID, requestType: "NEW", length: 30, width: 20, lightingType: "Front Lit",
  applicationAmount: 5000, yearAmounts: { year1: 20000, year2: 22000, year3: 24000 }, gstApplicable: 1, bribeAmount: 3000, requestRemark: "New site license",
};
const pendingRequest = (extra = {}) => new LicenseRequest({
  requestSeq: 1, requestNo: "LICREQ-0001", requestType: "NEW", mediaId: MEDIA_ID, mediaDetailId: FACE_ID, mediaCode: "ADINMDU050",
  length: 30, width: 20, totalSqFt: 600, lightingType: "Front Lit", applicationAmount: 5000, yearAmounts: { year1: 20000, year2: 22000, year3: 24000 },
  totalAmount: 66000, gstApplicable: 1, gstPercentage: 18, gstAmount: 11880, totalAmountWithGst: 77880, bribeAmount: 3000, grandTotal: 85880,
  status: "Pending", currentPendingRole: 7, requestRemark: "New site license", requestRemarkBy: "U7", requestRemarkByRole: 7, requestRemarkByRoleName: "License & EB Executive",
  approvalSteps: [7, 3].map((r) => ({ role: r, roleName: R.ROLE_NAMES[r], status: "Pending" })), // ✅ CHANGED — License & EB Executive → CMD
  ...extra,
});

// old request (Executive → Manager → CMD), created before the License & EB Executive flow
const oldPendingRequest = (extra = {}) => pendingRequest({ currentPendingRole: 1, approvalSteps: [1, 2, 3].map((r) => ({ role: r, roleName: R.ROLE_NAMES[r], status: "Pending" })), ...extra });

// ── create ──
test("LR1 create NEW: totals, steps, remarkBy, LICREQ number", async () => {
  let created = null;
  await withStubs([
    mediaStub,
    [LicenseMaster, "findOne", () => q(null)],
    [LicenseRequest, "findOne", (f) => q(f && f.mediaDetailId ? null : { requestSeq: 41 })],
    [LicenseRequest, "create", async (o) => { created = o; return new LicenseRequest(o); }],
  ], async () => {
    const res = mockRes();
    await R.createLicenseRequest({ body: { ...newBody }, user: user(7, "Irulamoorthy") }, res);
    assert.strictEqual(res.code, 200, JSON.stringify(res.body));
    const d = res.body.data;
    assert.strictEqual(d.requestNo, "LICREQ-0042");
    assert.strictEqual(d.status, "Pending");
    assert.strictEqual(d.currentPendingRole, 7);
    assert.strictEqual(d.currentPendingRoleName, "License & EB Executive");
    assert.strictEqual(d.totalAmount, 66000);
    assert.strictEqual(d.gstAmount, 11880);
    assert.strictEqual(d.grandTotal, 85880);
    assert.strictEqual(d.totalSqFt, 600);
    assert.strictEqual(d.requestRemark, "New site license");
    assert.strictEqual(d.requestRemarkBy, "Irulamoorthy");
    assert.strictEqual(d.requestRemarkByRoleName, "License & EB Executive");
    assert.ok(d.requestRemarkAt);
    // common remark stays empty until an approver writes one
    assert.strictEqual(d.remark, "");
    assert.strictEqual(d.remarkBy, "");
    assert.strictEqual(d.remarkAt, null);
    assert.deepStrictEqual(d.approvalSteps.map((s) => [s.role, s.roleName, s.status]), [[7, "License & EB Executive", "Pending"], [3, "CMD", "Pending"]]);
    assert.strictEqual(created.mediaCode, "ADINMDU050");
  });
});

test("LR1b create: old body key \"remark\" still saved as requestRemark", async () => {
  await withStubs([
    mediaStub,
    [LicenseMaster, "findOne", () => q(null)],
    [LicenseRequest, "findOne", () => q(null)],
    [LicenseRequest, "create", async (o) => new LicenseRequest(o)],
  ], async () => {
    const res = mockRes();
    const { requestRemark, ...rest } = newBody;
    await R.createLicenseRequest({ body: { ...rest, remark: "old key" }, user: user(1) }, res);
    assert.strictEqual(res.code, 200, JSON.stringify(res.body));
    assert.strictEqual(res.body.data.requestRemark, "old key");
    assert.strictEqual(res.body.data.remark, "");
  });
});

test("LR2 create RENEWAL: size / lighting default from the current license", async () => {
  const license = { _id: oid(), length: 40, width: 10, lightingType: "Back Lit" };
  await withStubs([
    mediaStub,
    [LicenseMaster, "findOne", () => q(license)],
    [LicenseRequest, "findOne", (f) => q(f && f.mediaDetailId ? null : null)],
    [LicenseRequest, "create", async (o) => new LicenseRequest(o)],
  ], async () => {
    const res = mockRes();
    const { length, width, lightingType, ...rest } = newBody;
    await R.createLicenseRequest({ body: { ...rest, requestType: "renewal" }, user: user(2) }, res);
    const d = res.body.data;
    assert.strictEqual(d.requestType, "RENEWAL");
    assert.strictEqual(d.requestNo, "LICREQ-0001");
    assert.deepStrictEqual([d.length, d.width, d.totalSqFt, d.lightingType], [40, 10, 400, "Back Lit"]);
    assert.strictEqual(String(d.licenseMasterId), String(license._id));
  });
});

test("LR3 create errors", async () => {
  const run = async (body, { license = null, open = null } = {}) => {
    const res = mockRes();
    await withStubs([
      mediaStub,
      [LicenseMaster, "findOne", () => q(license)],
      [LicenseRequest, "findOne", (f) => q(f && f.mediaDetailId ? open : null)],
      [LicenseRequest, "create", async (o) => new LicenseRequest(o)],
    ], () => R.createLicenseRequest({ body, user: user(1) }, res));
    return res;
  };
  const cases = [
    [{ ...newBody, mediaId: "x" }, {}, /Valid mediaId/],
    [{ ...newBody, mediaDetailId: "" }, {}, /Valid mediaDetailId/],
    [{ ...newBody, requestType: "X" }, {}, /requestType must be NEW or RENEWAL/],
    [{ ...newBody, mediaDetailId: "6ad9f4f9a101c50c4ca5a999" }, {}, /does not belong/],
    [{ ...newBody }, { license: { _id: oid() } }, /already has a license. Use RENEWAL/],
    [{ ...newBody, requestType: "RENEWAL" }, {}, /No license to renew for this face. Use NEW/],
    [{ ...newBody }, { open: { requestNo: "LICREQ-0007" } }, /already open for this face \(LICREQ-0007\)/],
    [{ ...newBody, gstApplicable: 5 }, {}, /gstApplicable/],
    [{ ...newBody, bribeAmount: -2 }, {}, /bribeAmount must be a number/],
  ];
  for (const [body, opts, rx] of cases) {
    const res = await run(body, opts);
    assert.strictEqual(res.code, 400, JSON.stringify(res.body));
    assert.match(res.body.message, rx);
  }
  const res = mockRes();
  await withStubs([mediaStub], () => R.createLicenseRequest({ body: { ...newBody }, files: [{ fieldname: "quotationPDF", originalname: "q.png", mimetype: "image/png" }], user: user(1) }, res));
  assert.match(res.body.message, /quotationPDF must be a PDF/);
});

// ── approve ──
const approve = async (doc, u, remark) => {
  const res = mockRes();
  await withStubs([[LicenseRequest, "findById", async () => doc], noSave], () =>
    R.approveLicenseRequest({ body: { requestId: String(doc._id), ...(remark !== undefined ? { remark } : {}) }, user: u }, res));
  return res;
};

test("LR4 approve chain: License & EB Executive → CMD", async () => {
  const doc = pendingRequest();
  let res = await approve(doc, user(7, "Irulamoorthy"), "Site size verified, OK");
  assert.strictEqual(res.body.message, "License request approved by License & EB Executive");
  let d = res.body.data;
  assert.strictEqual(d.status, "Pending");
  assert.strictEqual(d.currentPendingRole, 3);
  assert.strictEqual(d.currentPendingRoleName, "CMD");
  assert.strictEqual(d.remark, "Site size verified, OK");
  assert.strictEqual(d.remarkByRoleName, "License & EB Executive");
  assert.strictEqual(d.approvalSteps[0].remark, "Site size verified, OK");
  assert.strictEqual(d.approvalSteps[0].by, "Irulamoorthy");

  res = await approve(doc, user(3, "CMD Approval"), "Approved, release payment");
  d = res.body.data;
  assert.strictEqual(res.body.message, "License request approved by CMD");
  assert.strictEqual(d.status, "Approved");
  assert.strictEqual(d.currentPendingRole, null);
  assert.strictEqual(d.paymentStatus, "Pending");
  assert.ok(d.cmdApprovedAt);
  assert.strictEqual(d.remark, "Approved, release payment");
  assert.strictEqual(d.remarkByRoleName, "CMD");
  assert.deepStrictEqual(d.approvalSteps.map((s) => s.status), ["Approved", "Approved"]);
  // ✅ NEW — bill number on CMD approval (one per request)
  assert.strictEqual(d.adinn_ooh_bills, "ADNOOHBILL0112202640");
  const call = billNoCalls[billNoCalls.length - 1];
  assert.strictEqual(String(call.requestId), String(doc._id));
  assert.strictEqual(String(call.mediaId), MEDIA_ID);
  // requester's remark is never overwritten by approvals
  assert.strictEqual(d.requestRemark, "New site license");
  assert.strictEqual(d.requestRemarkBy, "U7");
});

test("LR5 CMD direct approve → License & EB Executive step Skipped; old 3-step request → steps 1 / 2 Skipped", async () => {
  let res = await approve(pendingRequest(), user(3, "CMD Approval"), "Direct approve");
  assert.deepStrictEqual(res.body.data.approvalSteps.map((s) => s.status), ["Skipped", "Approved"]);
  assert.strictEqual(res.body.data.status, "Approved");
  res = await approve(oldPendingRequest(), user(3, "CMD Approval"));
  assert.deepStrictEqual(res.body.data.approvalSteps.map((s) => s.status), ["Skipped", "Skipped", "Approved"]);
});

test("LR6 approve errors: Executive / Manager / others 403, step missing, not pending, missing", async () => {
  for (const t of [1, 2, 4, 5, 6]) {
    const res = await approve(pendingRequest(), user(t));
    assert.strictEqual(res.code, 403); assert.match(res.body.message, /Only License & EB Executive or CMD can approve/);
  }
  let res = await approve(oldPendingRequest(), user(7)); // old request has no License & EB Executive step
  assert.strictEqual(res.code, 400); assert.match(res.body.message, /Approval step not found for this role/);
  res = await approve(pendingRequest({ status: "Approved", currentPendingRole: null }), user(3));
  assert.strictEqual(res.code, 400); assert.match(res.body.message, /not pending approval/);
  res = mockRes();
  await withStubs([[LicenseRequest, "findById", async () => null]], () => R.approveLicenseRequest({ body: { requestId: String(oid()) }, user: user(7) }, res));
  assert.strictEqual(res.code, 404);
  res = mockRes();
  await R.approveLicenseRequest({ body: {}, user: user(7) }, res);
  assert.match(res.body.message, /requestId is required/);
});

// ── list ──
test("LR7 list: counts, status / roleType filters, summary", async () => {
  const rows = [
    { _id: "a", requestNo: "LICREQ-0001", requestType: "NEW", status: "Pending", currentPendingRole: 7, grandTotal: 100 },
    { _id: "b", requestNo: "LICREQ-0002", requestType: "NEW", status: "Pending", currentPendingRole: 3, grandTotal: 200 },
    { _id: "c", requestNo: "LICREQ-0003", requestType: "RENEWAL", status: "Approved", currentPendingRole: null, grandTotal: 300 },
    { _id: "d", requestNo: "LICREQ-0004", requestType: "RENEWAL", status: "Paid", grandTotal: 400, payment: { paidAmount: 400 } },
  ];
  await withStubs([[LicenseRequest, "find", () => q(rows)]], async () => {
    let res = mockRes();
    await R.listLicenseRequests({ body: {} }, res);
    const c = res.body.data.counts;
    assert.deepStrictEqual([c.Pending, c.Approved, c.Paid, c.Completed, c.pendingAtLicenseEb, c.pendingAtExecutive, c.pendingAtCmd, c.newCount, c.renewalCount], [2, 1, 1, 0, 1, 0, 1, 2, 2]);
    assert.deepStrictEqual(res.body.data.summary, { grandTotal: 1000, paidAmount: 400, paymentPendingAmount: 300 });
    res = mockRes();
    await R.listLicenseRequests({ body: { roleType: 7 } }, res);
    assert.deepStrictEqual(res.body.data.list.map((r) => r._id), ["a"]);
    res = mockRes();
    await R.listLicenseRequests({ body: { roleType: 3 } }, res);
    assert.deepStrictEqual(res.body.data.list.map((r) => r._id), ["a", "b"]);
    res = mockRes();
    await R.listLicenseRequests({ body: { status: "Approved", count: 1 } }, res);
    assert.deepStrictEqual(res.body.data.list.map((r) => r._id), ["c"]);
    assert.deepStrictEqual(res.body.data.pagination, { pageNumber: 1, count: 1, totalCount: 1, totalPages: 1 });
  });
});

// ── ledger rows ──
test("LR8 licenseLedger rows: GST inside amount, no hold; range by CMD approval month; totals", async () => {
  const approved = { _id: oid(), mediaId: new mongoose.Types.ObjectId(MEDIA_ID), requestNo: "LICREQ-0001", requestType: "NEW", grandTotal: 85880, gstAmount: 11880, totalAmount: 66000, cmdApprovedAt: new Date(Date.UTC(2026, 10, 30)) };
  const paid = { ...approved, _id: oid(), requestNo: "LICREQ-0002", cmdApprovedAt: new Date(Date.UTC(2026, 8, 5)), payment: { paymentMode: "Online", utrNumber: "UTR1", paidDate: new Date(), remark: "r" } };
  let seen = null;
  await withStubs([[LicenseRequest, "find", (f) => { seen = f; return q([approved, paid]); }]], async () => {
    const map = await R.licenseLedgerByMedia([MEDIA_ID]);
    assert.deepStrictEqual(seen.status.$in, ["Approved", "Paid", "Completed"]);
    const rows = map.get(MEDIA_ID);
    assert.strictEqual(rows.length, 2);
    assert.strictEqual(rows[0].billType, "LICENSE");
    assert.strictEqual(rows[0].dueMonth, "November 2026");
    assert.strictEqual(rows[0].amount, 85880);
    assert.strictEqual(rows[0].gstHold, false);
    assert.strictEqual(rows[0].isPaid, false);
    assert.strictEqual(rows[1].paymentStatus, "Paid");
    assert.strictEqual(rows[1].utrNumber, "UTR1");
    assert.deepStrictEqual(R.licenseLedgerTotals(rows), { count: 2, totalAmount: 171760, gstAmount: 23760, paidCount: 1, paidAmount: 85880, unpaidCount: 1, unpaidAmount: 85880 });
    const inNov = await R.licenseLedgerByMedia([MEDIA_ID], (d) => d.getUTCMonth() === 10);
    assert.deepStrictEqual(inNov.get(MEDIA_ID).map((r) => r.requestNo), ["LICREQ-0001"]);
  });
});

// ── ledger-save payments ──
const ledgerSave = async (body, docs, u = user(5, "Sheik Mohamad R")) => {
  const res = mockRes();
  await withStubs([[LicenseRequest, "find", async () => docs], noSave], () => Ledger.createLedgerEntry({ body, user: u }, res));
  return res;
};
const approvedDoc = (n, extra = {}) => pendingRequest({ _id: oid(), requestSeq: n, requestNo: `LICREQ-000${n}`, status: "Approved", currentPendingRole: null, cmdApprovedAt: new Date(Date.UTC(2026, 10, 30)), paymentStatus: "Pending", ...extra });

test("LR9 ledger-save array: Online + Cash saved, full grandTotal, request → Paid", async () => {
  const a = approvedDoc(1), b = approvedDoc(2, { grandTotal: 77880 });
  const res = await ledgerSave([
    { entryType: "license", targetType: "license", mediaId: MEDIA_ID, licenseRequestId: String(a._id), paymentMode: "Online", utrNumber: "AXISP001", date: "2026-12-02", remark: "paid" },
    { entryType: "license", targetType: "license", mediaId: MEDIA_ID, licenseRequestId: String(b._id), paymentMode: "Cash", date: "2026-12-02" },
  ], [a, b]);
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  assert.strictEqual(res.body.message, "License payments saved (2)");
  assert.strictEqual(res.body.data.savedCount, 2);
  assert.strictEqual(res.body.data.totalPaidAmount, 85880 + 77880);
  const r0 = res.body.data.results[0];
  assert.strictEqual(r0.requestStatus, "Paid");
  assert.strictEqual(r0.licenseLedger.amount, 85880);
  assert.strictEqual(r0.licenseLedger.utrNumber, "AXISP001");
  assert.strictEqual(new Date(r0.licenseLedger.paidDate).toISOString(), "2026-12-02T00:00:00.000Z");
  assert.strictEqual(r0.licenseLedger.paidBy, "Sheik Mohamad R");
  assert.strictEqual(a.status, "Paid");
  assert.strictEqual(a.payment.paidAmount, 85880);
  assert.strictEqual(b.payment.paymentMode, "Cash");
});

test("LR10 ledger-save: one object works; any item error → nothing saved", async () => {
  const a = approvedDoc(1);
  let res = await ledgerSave({ entryType: "license", mediaId: MEDIA_ID, licenseRequestId: String(a._id), paymentMode: "Online", utrNumber: "U1" }, [a]);
  assert.strictEqual(res.body.data.savedCount, 1);

  const ok = approvedDoc(2), pending = pendingRequest({ _id: oid() }), paid = approvedDoc(3, { status: "Paid", payment: { paymentMode: "Online", utrNumber: "OLDUTR" } });
  res = await ledgerSave([
    { entryType: "license", mediaId: MEDIA_ID, licenseRequestId: String(ok._id), paymentMode: "Online", utrNumber: "U2" },
    { entryType: "license", mediaId: MEDIA_ID, licenseRequestId: String(pending._id), paymentMode: "Online", utrNumber: "U2" },
    { entryType: "license", mediaId: MEDIA_ID, licenseRequestId: String(paid._id), paymentMode: "Online", utrNumber: "U2" },
    { entryType: "license", mediaId: MEDIA_ID, licenseRequestId: String(ok._id), paymentMode: "Online", utrNumber: "U2" },
    { entryType: "license", mediaId: MEDIA_ID, licenseRequestId: String(oid()), paymentMode: "Online", utrNumber: "U2" },
    { entryType: "license", mediaId: "6aa5242ff6a3bd6ffb558363", licenseRequestId: String(approvedDoc(9)._id) },
    { entryType: "license", mediaId: MEDIA_ID },
  ], [ok, pending, paid]);
  assert.strictEqual(res.code, 400);
  assert.match(res.body.message, /6 of 7 items have errors/);
  const msgs = res.body.error.errors.map((e) => [e.index, e.message]);
  assert.deepStrictEqual(msgs, [
    [1, "CMD approval pending for this license request"],
    [2, "License payment already saved (UTR OLDUTR)"],
    [3, "Same licenseRequestId sent twice in this request"],
    [4, "License request not found"],
    [5, "License request not found"],
    [6, "licenseRequestId is required"],
  ]);
  assert.strictEqual(ok.payment, null); // nothing saved
});

test("LR11 ledger-save validation: mediaId, paymentMode, utr, date; mixed array → 400", async () => {
  const a = approvedDoc(1);
  const one = (extra) => ({ entryType: "license", mediaId: MEDIA_ID, licenseRequestId: String(a._id), paymentMode: "Online", utrNumber: "U", ...extra });
  const cases = [
    [one({ mediaId: "6aa5242ff6a3bd6ffb558363" }), /does not belong to this mediaId/],
    [one({ paymentMode: "Cheque" }), /paymentMode must be Online or Cash/],
    [one({ utrNumber: "" }), /utrNumber is required when paymentMode is Online/],
    [one({ date: "02-12-2026" }), /date must be YYYY-MM-DD/],
  ];
  for (const [body, rx] of cases) {
    const res = await ledgerSave([body], [a]);
    assert.strictEqual(res.code, 400);
    assert.match(res.body.error.errors[0].message, rx);
  }
  const res = await ledgerSave([one({}), { entryType: "rental", targetType: "current", mediaId: MEDIA_ID }], [a]);
  assert.strictEqual(res.code, 400);
  assert.match(res.body.message, /cannot be mixed with rent \/ GST/);
});

test("LR12 ledger-save routing: non-license bodies never reach the license flow", () => {
  assert.strictEqual(R.isLicenseLedgerBody([{ entryType: "rental" }]), false);
  assert.strictEqual(R.isLicenseLedgerBody({ entryType: "gst", payments: [] }), false);
  assert.strictEqual(R.isLicenseLedgerBody([]), false);
  assert.strictEqual(R.isLicenseLedgerBody([{ entryType: "LICENSE" }]), true);
  assert.strictEqual(R.hasMixedLicenseItems([{ entryType: "rental" }, { entryType: "gst" }]), false);
});

// ── license-master-save with licenseRequestId ──
const masterSave = async (body, { request, existing = null }) => {
  const res = mockRes();
  let licenseSaved = null;
  await withStubs([
    mediaStub,
    [LicenseRequest, "findById", async () => request],
    [LicenseMaster, "findOne", async () => existing],
    [LicenseMaster.prototype, "save", async function () { licenseSaved = this; return this; }],
    noSave,
  ], () => M.saveLicenseMaster({ body, user: user(1, "Irulamoorthy") }, res));
  return { res, licenseSaved };
};
const paidRequest = (extra = {}) => approvedDoc(1, { status: "Paid", paymentStatus: "Paid", payment: { paymentMode: "Online", utrNumber: "AXISP001", paidAmount: 85880, paidDate: new Date(Date.UTC(2026, 11, 2)), remark: "paid", paidBy: "Sheik" }, ...extra });

test("LR13 license from NEW request: amounts from request (sent ignored), payment copied, request Completed", async () => {
  const request = paidRequest();
  const { res } = await masterSave({
    licenseRequestId: String(request._id), mediaId: MEDIA_ID, mediaDetailId: FACE_ID, licenseNumber: "LIC-1", propertyId: "P1",
    licenseValidTill: "2029-10-31", applicationAmount: 1, bribeAmount: 1, length: 1, yearAmounts: { year1: 1 }, gstApplicable: 0,
  }, { request });
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  const d = res.body.data;
  assert.strictEqual(d.action, "created");
  assert.strictEqual(d.grandTotal, 85880);
  assert.strictEqual(d.gstAmount, 11880);
  assert.deepStrictEqual([d.length, d.width, d.lightingType], [30, 20, "Front Lit"]);
  assert.strictEqual(d.payment.utrNumber, "AXISP001");
  assert.strictEqual(String(d.licenseRequestId), String(request._id));
  assert.deepStrictEqual({ ...d.licenseRequest, _id: String(d.licenseRequest._id) }, { _id: String(request._id), requestNo: "LICREQ-0001", requestType: "NEW", status: "Completed", paymentStatus: "Paid" });
  assert.strictEqual(d.paymentStatus, "Paid");
  assert.strictEqual(request.status, "Completed");
  assert.ok(request.completedAt);
  assert.ok(request.licenseMasterId);
});

test("LR14 license from RENEWAL request: old license (+ its payment) → history", async () => {
  const request = paidRequest({ requestType: "RENEWAL", grandTotal: 101040, totalAmount: 78000, gstAmount: 14040, totalAmountWithGst: 92040, applicationAmount: 6000, yearAmounts: { year1: 25000, year2: 26000, year3: 27000 } });
  const existing = new LicenseMaster({
    mediaId: MEDIA_ID, mediaDetailId: FACE_ID, licenseNumber: "OLD", licenseValidTill: new Date(Date.UTC(2026, 9, 31)), grandTotal: 85880,
    licenseRequestId: oid(), payment: { paymentMode: "Online", utrNumber: "OLDUTR", paidAmount: 85880 },
  });
  const { res } = await masterSave({ licenseRequestId: String(request._id), mediaId: MEDIA_ID, mediaDetailId: FACE_ID, licenseNumber: "NEW", licenseValidTill: "2029-10-31" }, { request, existing });
  const d = res.body.data;
  assert.strictEqual(res.body.message, "License renewed successfully");
  assert.strictEqual(d.action, "renewed");
  assert.strictEqual(d.licenseNumber, "NEW");
  assert.strictEqual(d.grandTotal, 101040);
  assert.strictEqual(d.payment.utrNumber, "AXISP001");
  assert.strictEqual(d.licenseHistory.length, 1);
  assert.strictEqual(d.licenseHistory[0].licenseNumber, "OLD");
  assert.strictEqual(d.licenseHistory[0].payment.utrNumber, "OLDUTR");
  assert.strictEqual(request.status, "Completed");
});

test("LR15 license from request: errors", async () => {
  const base = { mediaId: MEDIA_ID, mediaDetailId: FACE_ID, licenseValidTill: "2029-10-31" };
  // ✅ CHANGED — CMD approval pending → 400 (Approved without payment is allowed now, see LR22)
  let { res } = await masterSave({ ...base, licenseRequestId: String(oid()) }, { request: pendingRequest({ _id: oid() }) });
  assert.match(res.body.message, /CMD approval pending for this license request/);
  ({ res } = await masterSave({ ...base, licenseRequestId: String(oid()) }, { request: paidRequest({ status: "Completed" }) }));
  assert.match(res.body.message, /already completed/);
  ({ res } = await masterSave({ ...base, licenseRequestId: String(oid()) }, { request: paidRequest({ mediaDetailId: oid() }) }));
  assert.match(res.body.message, /does not belong to this mediaDetailId/);
  ({ res } = await masterSave({ mediaId: MEDIA_ID, mediaDetailId: FACE_ID, licenseRequestId: String(oid()) }, { request: paidRequest() }));
  assert.match(res.body.message, /licenseValidTill is required/);
  ({ res } = await masterSave({ ...base, licenseRequestId: String(oid()) }, { request: paidRequest(), existing: new LicenseMaster({ mediaId: MEDIA_ID, mediaDetailId: FACE_ID }) }));
  assert.match(res.body.message, /This face already has a license/);
  ({ res } = await masterSave({ ...base, licenseRequestId: String(oid()) }, { request: null }));
  assert.strictEqual(res.code, 404);
});

test("LR16 direct save (no licenseRequestId) unchanged: licenseRequest null", async () => {
  const { res } = await masterSave({ mediaId: MEDIA_ID, mediaDetailId: FACE_ID, licenseNumber: "OLD-SITE", licenseValidTill: "2028-03-31", yearAmounts: { year1: 1000 } }, { request: null });
  assert.strictEqual(res.code, 200);
  assert.strictEqual(res.body.data.action, "created");
  assert.strictEqual(res.body.data.licenseRequest, null);
  assert.strictEqual(res.body.data.grandTotal, 1000);
});

// ── ✅ NEW — edit (POST /admin/license-request with requestId) ──
const edit = async (doc, body, u = user(1, "Ajay"), files) => {
  const res = mockRes();
  await withStubs([[LicenseRequest, "findById", async () => doc], noSave], () =>
    R.createLicenseRequest({ body: { requestId: String(doc._id), ...body }, user: u, ...(files ? { files } : {}) }, res));
  return res;
};

test("LR17 edit: amounts recomputed; License & EB Executive approved request → approvals reset + editHistory", async () => {
  const doc = pendingRequest();
  await approve(doc, user(7, "Irulamoorthy"), "OK");
  // full body (same media / type) + changed amounts
  const res = await edit(doc, { ...newBody, applicationAmount: 6000, yearAmounts: { year1: 21000 }, requestRemark: "New site licensesssss" });
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  assert.strictEqual(res.body.message, "License request updated");
  const d = res.body.data;
  assert.deepStrictEqual(d.yearAmounts, { year1: 21000, year2: 22000, year3: 24000 });
  assert.strictEqual(d.totalAmount, 67000);
  assert.strictEqual(d.gstAmount, 12060);
  assert.strictEqual(d.grandTotal, 88060);
  assert.strictEqual(d.approvalsReset, true);
  assert.deepStrictEqual(d.changedFields, ["applicationAmount", "yearAmounts.year1", "requestRemark"]);
  assert.strictEqual(d.currentPendingRole, 7);
  assert.deepStrictEqual(d.approvalSteps.map((s) => [s.role, s.status]), [[7, "Pending"], [3, "Pending"]]);
  assert.strictEqual(d.remark, "");
  assert.strictEqual(d.requestRemark, "New site licensesssss");
  assert.strictEqual(d.requestRemarkBy, "Ajay");
  const h = d.editHistory[0];
  assert.strictEqual(h.old.applicationAmount, 5000);
  assert.strictEqual(h.old["yearAmounts.year1"], 20000);
  assert.strictEqual(h.old.grandTotal, 85880);
  assert.strictEqual(h.new.grandTotal, 88060);
  assert.deepStrictEqual(h.previousApprovalSteps.map((s) => [s.status, s.remark]), [["Approved", "OK"], ["Pending", ""]]);
  assert.strictEqual(h.editedBy, "Ajay");
});

test("LR18 edit: remark only → no reset; no change → 'No changes'; quotation replaced → reset", async () => {
  const doc = pendingRequest();
  await approve(doc, user(7), "OK");
  let res = await edit(doc, { requestRemark: "updated reason" });
  assert.strictEqual(res.body.data.approvalsReset, false);
  assert.strictEqual(res.body.data.approvalSteps[0].status, "Approved");
  assert.strictEqual(res.body.data.grandTotal, 85880);
  assert.strictEqual(res.body.data.requestRemark, "updated reason");

  res = await edit(doc, { length: 30, applicationAmount: 5000 });
  assert.strictEqual(res.body.message, "No changes to update");
  assert.strictEqual(res.body.data.editHistory.length, 1);

  res = await edit(doc, {}, user(1), [{ fieldname: "quotationPDF", originalname: "q.pdf", mimetype: "application/pdf" }]);
  assert.deepStrictEqual(res.body.data.changedFields, ["quotationPDF"]);
  assert.strictEqual(res.body.data.approvalsReset, true);
});

test("LR19 edit errors", async () => {
  const cases = [
    [pendingRequest({ status: "Approved" }), {}, /edited only while Pending \(current: Approved\)/],
    [pendingRequest(), { requestType: "RENEWAL" }, /cannot be changed/],
    [pendingRequest(), { mediaDetailId: "6ad9f4f9a101c50c4ca5a999" }, /cannot be changed/],
    [pendingRequest(), { bribeAmount: -1 }, /bribeAmount must be a number/],
    [pendingRequest(), { gstApplicable: 3 }, /gstApplicable/],
  ];
  for (const [doc, body, rx] of cases) {
    const res = await edit(doc, body);
    assert.strictEqual(res.code, 400, JSON.stringify(res.body));
    assert.match(res.body.message, rx);
  }
  let res = mockRes();
  await R.createLicenseRequest({ body: { requestId: "bad" }, user: user(1) }, res);
  assert.match(res.body.message, /requestId is not valid/);
  res = mockRes();
  await withStubs([[LicenseRequest, "findById", async () => null]], () => R.createLicenseRequest({ body: { requestId: String(oid()) }, user: user(1) }, res));
  assert.strictEqual(res.code, 404);
});

test("LR20 re-approve before CMD: only by / at / remark updated; flow unchanged; after CMD → 400", async () => {
  const doc = pendingRequest();
  let res = await approve(doc, user(7, "Irulamoorthy"), "Site size verified, OK");
  assert.strictEqual(res.body.data.reApproved, false);
  // License & EB Executive again while waiting on CMD
  res = await approve(doc, user(7, "Ajay"), "Size re-checked, OK");
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  assert.strictEqual(res.body.message, "License request re-approved by License & EB Executive");
  let d = res.body.data;
  assert.strictEqual(d.reApproved, true);
  assert.strictEqual(d.status, "Pending");
  assert.strictEqual(d.currentPendingRole, 3);
  assert.deepStrictEqual(d.approvalSteps.map((s) => s.status), ["Approved", "Pending"]);
  assert.strictEqual(d.approvalSteps[0].by, "Ajay");
  assert.strictEqual(d.approvalSteps[0].remark, "Size re-checked, OK");
  assert.strictEqual(d.remark, "Size re-checked, OK");
  assert.strictEqual(d.remarkByRoleName, "License & EB Executive");
  assert.strictEqual(d.approvalSteps[0].history, undefined);
  // no remark → old step remark + top remark kept
  res = await approve(doc, user(7, "Ajay"));
  d = res.body.data;
  assert.strictEqual(d.approvalSteps[0].remark, "Size re-checked, OK");
  assert.strictEqual(d.remark, "Size re-checked, OK");
  // CMD approves → locked
  await approve(doc, user(3, "CMD"));
  res = await approve(doc, user(7));
  assert.strictEqual(res.code, 400); assert.match(res.body.message, /not pending approval/);
});

test("LR21 ensureLicenseAdinnOohBill: same format / registry; one number per request; counter missing → null", async () => {
  const { createAdinnOohBills } = require("../utils/adinnOohBills");
  const reg = [];
  let seq = 39;
  const Registry = {
    findOne: (q) => ({ lean: async () => reg.find((r) => r.groupKey === q.groupKey) || null }),
    create: async (d) => { reg.push(d); return d; },
    updateOne: async () => ({}),
  };
  const Counter = { findOneAndUpdate: () => ({ lean: async () => ({ seq: ++seq }) }) };
  const svc = createAdinnOohBills({ Registry, Counter, logger: { error() {} } });
  const opts = { mediaId: MEDIA_ID, requestId: "6b31c2000000000000000001", dueMonth: "December 2026", billDate: new Date(Date.UTC(2026, 11, 1, 6)) };
  const a = await svc.ensureLicenseAdinnOohBill(opts);
  assert.strictEqual(a, "ADNOOHBILL0112202640");
  assert.strictEqual(reg[0].groupKey, `${MEDIA_ID}|license:6b31c2000000000000000001`);
  assert.strictEqual(reg[0].billMode, "license");
  assert.strictEqual(await svc.ensureLicenseAdinnOohBill(opts), a); // retry → same number
  const none = createAdinnOohBills({ Registry: { ...Registry, findOne: () => ({ lean: async () => null }) }, Counter: { findOneAndUpdate: () => ({ lean: async () => null }) }, logger: { error() {} } });
  assert.strictEqual(await none.ensureLicenseAdinnOohBill(opts), null);
});

// ✅ NEW — license saved after CMD approval, before payment; ledger-save payment completes it
test("LR22 save before payment → request stays Approved; ledger-save copies payment to the license → Completed", async () => {
  const request = approvedDoc(1);
  const { res, licenseSaved } = await masterSave({ licenseRequestId: String(request._id), mediaId: MEDIA_ID, mediaDetailId: FACE_ID, licenseNumber: "MDU/LIC/2026/0145", licenseValidTill: "2029-10-31" }, { request });
  assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  const d = res.body.data;
  assert.strictEqual(d.action, "created");
  assert.strictEqual(d.payment, null);
  assert.strictEqual(d.paymentStatus, "Pending");
  assert.deepStrictEqual([d.licenseRequest.status, d.licenseRequest.paymentStatus], ["Approved", "Pending"]);
  assert.strictEqual(request.status, "Approved");
  assert.strictEqual(request.completedAt, null);
  assert.strictEqual(String(request.licenseMasterId), String(licenseSaved._id));

  // saving again from the same request → plain update (no "already has a license", no renewal)
  const again = await masterSave({ licenseRequestId: String(request._id), mediaId: MEDIA_ID, mediaDetailId: FACE_ID, licenseNumber: "MDU/LIC/2026/0146", licenseValidTill: "2029-10-31" }, { request, existing: licenseSaved });
  assert.strictEqual(again.res.body.data.action, "updated", JSON.stringify(again.res.body));
  assert.strictEqual(again.res.body.data.licenseHistory.length, 0);

  // payment → license gets it, request Completed
  let licQuery = null;
  const out = mockRes();
  await withStubs([
    [LicenseRequest, "find", async () => [request]], noSave,
    [LicenseMaster, "findOne", async (q) => { licQuery = q; return licenseSaved; }],
    [LicenseMaster.prototype, "save", async function () { return this; }],
  ], () => Ledger.createLedgerEntry({ body: [{ entryType: "license", mediaId: MEDIA_ID, licenseRequestId: String(request._id), paymentMode: "Online", utrNumber: "TESTUTR0001", date: "2026-12-05" }], user: user(5) }, out));
  assert.strictEqual(out.code, 200, JSON.stringify(out.body));
  const r0 = out.body.data.results[0];
  assert.strictEqual(r0.requestStatus, "Completed");
  assert.strictEqual(r0.licenseUpdated, true);
  assert.strictEqual(String(licQuery.licenseRequestId), String(request._id));
  assert.strictEqual(licenseSaved.payment.utrNumber, "TESTUTR0001");
  assert.strictEqual(licenseSaved.payment.paidAmount, 85880);
  assert.ok(request.completedAt);
});

test("LR23 RENEWAL saved before payment: renewed once; payment for a request whose license is not linked → Paid only", async () => {
  const oldLicId = oid();
  const request = approvedDoc(2, { requestType: "RENEWAL", licenseMasterId: oldLicId });
  const existing = new LicenseMaster({ _id: oldLicId, mediaId: MEDIA_ID, mediaDetailId: FACE_ID, licenseNumber: "OLD", licenseValidTill: new Date(Date.UTC(2026, 9, 31)) });
  const { res, licenseSaved } = await masterSave({ licenseRequestId: String(request._id), mediaId: MEDIA_ID, mediaDetailId: FACE_ID, licenseNumber: "NEW", licenseValidTill: "2029-10-31" }, { request, existing });
  assert.strictEqual(res.body.data.action, "renewed");
  assert.strictEqual(res.body.data.licenseHistory.length, 1);
  const again = await masterSave({ licenseRequestId: String(request._id), mediaId: MEDIA_ID, mediaDetailId: FACE_ID, licenseNumber: "NEW2", licenseValidTill: "2029-10-31" }, { request, existing: licenseSaved });
  assert.strictEqual(again.res.body.data.action, "updated");
  assert.strictEqual(again.res.body.data.licenseHistory.length, 1); // not moved to history twice

  // a renewal request not yet saved: licenseMasterId = old license, not linked to it → no lookup hit → Paid
  const pending = approvedDoc(3, { requestType: "RENEWAL", licenseMasterId: oid() });
  const out = mockRes();
  await withStubs([[LicenseRequest, "find", async () => [pending]], noSave, [LicenseMaster, "findOne", async () => null]],
    () => Ledger.createLedgerEntry({ body: [{ entryType: "license", mediaId: MEDIA_ID, licenseRequestId: String(pending._id), paymentMode: "Cash", date: "2026-12-05" }], user: user(5) }, out));
  assert.strictEqual(out.body.data.results[0].requestStatus, "Paid");
  assert.strictEqual(out.body.data.results[0].licenseUpdated, false);
});
