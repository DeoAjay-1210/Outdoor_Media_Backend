// ✅ NEW — License Master save / list (no DB: model calls stubbed)
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const LicenseMaster = require("../models/Admin/MediaOnboardingSchema/LicenseMasterSchema");
const MediaOnboarding = require("../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema");
const LicenseRequest = require("../models/Admin/MediaOnboardingSchema/LicenseRequestSchema");
const noRequests = [LicenseRequest, "find", () => lean([])]; // ✅ NEW — list also reads license requests
const C = require("../controllers/Admin/MediaOnboardingController/LicenseMaster/LicenseMasterController");

const MEDIA_ID = "6aa5242ff6a3bd6ffb558400";
const FACE_ID = "6ad9f4f9a101c50c4ca5a900";
const lean = (v) => ({ lean: async () => v, sort() { return this; } });
const mockRes = () => {
  const r = { status(c) { r.code = c; return r; }, json(j) { r.body = j; return r; } };
  return r;
};
const withStubs = async (stubs, fn) => {
  const saved = stubs.map(([obj, key]) => [obj, key, obj[key]]);
  stubs.forEach(([obj, key, v]) => { obj[key] = v; });
  try { return await fn(); } finally { saved.forEach(([obj, key, v]) => { obj[key] = v; }); }
};
const mediaStub = [MediaOnboarding, "findById", () => lean({ _id: MEDIA_ID, mediaDetails: [{ _id: new mongoose.Types.ObjectId(FACE_ID), mediaCode: "ADINMDU050", mediaName: "Vaigai Road", city: "Madurai" }] })];

test("L1 totals: GST only on 3-year total, grandTotal adds application + bribe", () => {
  process.env.GST_PERCENTAGE = "18";
  const t = C.computeLicenseTotals({ yearAmounts: { year1: 20000, year2: 22000, year3: 24000 }, gstApplicable: 1, applicationAmount: 5000, bribeAmount: 3000, length: 30, width: 20 });
  assert.deepStrictEqual(t, { totalAmount: 66000, gstPercentage: 18, gstAmount: 11880, totalAmountWithGst: 77880, grandTotal: 85880, totalSqFt: 600 });
  const n = C.computeLicenseTotals({ yearAmounts: { year1: 20000, year2: 22000, year3: 24000 }, gstApplicable: 0, applicationAmount: 5000, bribeAmount: 3000 });
  assert.strictEqual(n.gstAmount, 0);
  assert.strictEqual(n.grandTotal, 74000);
});

test("L2 license status: active / expiring soon (≤30 days) / expired / none", () => {
  const today = new Date(Date.UTC(2026, 10, 30));
  assert.strictEqual(C.licenseStatusOf(new Date(Date.UTC(2027, 0, 30)), today), 1);
  assert.strictEqual(C.licenseStatusOf(new Date(Date.UTC(2026, 11, 30)), today), 2);
  assert.strictEqual(C.licenseStatusOf(new Date(Date.UTC(2026, 10, 30)), today), 2);
  assert.strictEqual(C.licenseStatusOf(new Date(Date.UTC(2026, 10, 29)), today), 3);
  assert.strictEqual(C.licenseStatusOf(null, today), null);
});

test("L3 save creates a record with computed totals and face snapshot", async () => {
  process.env.GST_PERCENTAGE = "18";
  let savedDoc = null;
  await withStubs([
    mediaStub,
    [LicenseMaster, "findOne", async () => null],
    [LicenseMaster.prototype, "save", async function () { savedDoc = this; return this; }],
  ], async () => {
    const res = mockRes();
    await C.saveLicenseMaster({
      body: { mediaId: MEDIA_ID, mediaDetailId: FACE_ID, applicationAmount: 5000, licenseNumber: " LIC-1 ", propertyId: "P1", length: 30, width: 20, lightingType: "Front Lit", licenseValidTill: "2029-10-31", yearAmounts: { year1: 20000, year2: 22000, year3: "24000" }, gstApplicable: 1, bribeAmount: 3000 },
      user: { userName: "Tester" },
    }, res);
    assert.strictEqual(res.code, 200, JSON.stringify(res.body));
    const d = res.body.data;
    assert.strictEqual(d.action, "created");
    assert.strictEqual(d.licenseNumber, "LIC-1");
    assert.strictEqual(d.mediaCode, "ADINMDU050");
    assert.strictEqual(d.city, "Madurai");
    assert.strictEqual(d.totalAmount, 66000);
    assert.strictEqual(d.gstAmount, 11880);
    assert.strictEqual(d.grandTotal, 85880);
    assert.strictEqual(d.totalSqFt, 600);
    assert.strictEqual(new Date(d.licenseValidTill).toISOString(), "2029-10-31T00:00:00.000Z");
    assert.strictEqual(d.createdBy, "Tester");
    assert.strictEqual(savedDoc.licenseStatus, 1); // ✅ NEW — status saved on save (2029 → Active)
    assert.strictEqual(d.licenseStatusName, "Active");
    assert.ok(savedDoc);
  });
});

test("L4 save updates only the sent fields and recomputes totals", async () => {
  process.env.GST_PERCENTAGE = "18";
  const existing = new LicenseMaster({ mediaId: MEDIA_ID, mediaDetailId: FACE_ID, licenseNumber: "OLD", applicationAmount: 5000, bribeAmount: 3000, yearAmounts: { year1: 20000, year2: 22000, year3: 24000 }, gstApplicable: 1 });
  await withStubs([
    mediaStub,
    [LicenseMaster, "findOne", async () => existing],
    [LicenseMaster.prototype, "save", async function () { return this; }],
  ], async () => {
    const res = mockRes();
    await C.saveLicenseMaster({ body: { mediaId: MEDIA_ID, mediaDetailId: FACE_ID, gstApplicable: 0, yearAmounts: { year3: 30000 } }, user: { userName: "T" } }, res);
    const d = res.body.data;
    assert.strictEqual(d.action, "updated");
    assert.strictEqual(d.licenseNumber, "OLD");
    assert.deepStrictEqual({ ...d.yearAmounts }, { year1: 20000, year2: 22000, year3: 30000 });
    assert.strictEqual(d.totalAmount, 72000);
    assert.strictEqual(d.gstAmount, 0);
    assert.strictEqual(d.grandTotal, 80000);
  });
});

test("L5 save validations", async () => {
  const cases = [
    [{ mediaDetailId: FACE_ID }, 400, /mediaId/],
    [{ mediaId: MEDIA_ID }, 400, /mediaDetailId/],
    [{ mediaId: MEDIA_ID, mediaDetailId: "6ad9f4f9a101c50c4ca5a999" }, 400, /does not belong/],
    [{ mediaId: MEDIA_ID, mediaDetailId: FACE_ID, gstApplicable: 2 }, 400, /gstApplicable/],
    [{ mediaId: MEDIA_ID, mediaDetailId: FACE_ID, bribeAmount: -1 }, 400, /bribeAmount/],
    [{ mediaId: MEDIA_ID, mediaDetailId: FACE_ID, licenseValidTill: "31-10-2029x" }, 400, /licenseValidTill/],
  ];
  await withStubs([mediaStub, [LicenseMaster, "findOne", async () => null]], async () => {
    for (const [body, code, rx] of cases) {
      const res = mockRes();
      await C.saveLicenseMaster({ body, user: {} }, res);
      assert.strictEqual(res.code, code, JSON.stringify(body));
      assert.match(res.body.message, rx);
    }
  });
});

test("L6 list: filters, licenseStatus filter, summary and paging", async () => {
  const far = new Date(Date.now() + 400 * 86400000);
  const past = new Date(Date.now() - 5 * 86400000);
  const rows = [
    { _id: "a", mediaCode: "A1", licenseValidTill: far, applicationAmount: 100, totalAmount: 1000, gstAmount: 180, totalAmountWithGst: 1180, bribeAmount: 50, grandTotal: 1330 },
    { _id: "b", mediaCode: "B1", licenseValidTill: past, applicationAmount: 200, totalAmount: 2000, gstAmount: 0, totalAmountWithGst: 2000, bribeAmount: 0, grandTotal: 2200 },
    { _id: "c", mediaCode: "C1", licenseValidTill: null, applicationAmount: 0, totalAmount: 500, gstAmount: 90, totalAmountWithGst: 590, bribeAmount: 10, grandTotal: 600 },
  ];
  let seenFilter = null;
  // ✅ CHANGED — licenseStatus filter now runs in the DB query (saved status); the stub applies it
  const findStub = (f) => {
    seenFilter = f;
    const out = rows.map((r) => ({ ...r, licenseStatus: C.licenseStatusOf(r.licenseValidTill) }));
    return lean(f.licenseStatus ? out.filter((r) => r.licenseStatus === f.licenseStatus) : out);
  };
  await withStubs([[LicenseMaster, "find", findStub], noRequests], async () => {
    let res = mockRes();
    await C.listLicenseMaster({ body: { pageNumber: 1, count: 2, search: "a.1", city: "Madurai,Chennai", gstApplicable: 1 } }, res);
    assert.strictEqual(res.code, 200);
    assert.ok(seenFilter.$or && seenFilter.city.$in.length === 2 && seenFilter.gstApplicable === 1);
    assert.strictEqual(seenFilter.$or[0].mediaCode.source, "a\\.1");
    const d = res.body.data;
    assert.deepStrictEqual(d.pagination, { pageNumber: 1, count: 2, totalCount: 3, totalPages: 2 });
    assert.strictEqual(d.list.length, 2);
    assert.strictEqual(d.summary.grandTotal, 4130);
    assert.strictEqual(d.summary.activeCount, 1);
    assert.strictEqual(d.summary.expiredCount, 1);

    res = mockRes();
    await C.listLicenseMaster({ body: { licenseStatus: 3 } }, res);
    assert.strictEqual(seenFilter.licenseStatus, 3);
    assert.deepStrictEqual(res.body.data.list.map((r) => r._id), ["b"]);
    assert.strictEqual(res.body.data.list[0].licenseStatusName, "Expired");
    assert.strictEqual(res.body.data.summary.totalAmount, 2000);
  });
});

// ✅ NEW — daily license status cron
const { syncLicenseStatuses } = require("../utils/licenseStatusSync");
test("L7 cron sync: only licenses whose status changed are written", async () => {
  const today = new Date(Date.UTC(2026, 10, 30));
  const docs = [
    { _id: "a", licenseValidTill: new Date(Date.UTC(2027, 5, 1)), licenseStatus: 1 }, // still Active → no write
    { _id: "b", licenseValidTill: new Date(Date.UTC(2026, 11, 20)), licenseStatus: 1 }, // → 2 Expiring Soon
    { _id: "c", licenseValidTill: new Date(Date.UTC(2026, 10, 29)), licenseStatus: 2 }, // → 3 Expired
    { _id: "d", licenseValidTill: null, licenseStatus: null }, // no date → no write
    { _id: "e", licenseValidTill: new Date(Date.UTC(2026, 10, 1)) }, // never synced → 3
  ];
  let ops = null;
  const Model = { find: () => lean(docs), collection: { bulkWrite: async (o) => { ops = o; } } };
  const r = await syncLicenseStatuses(Model, today);
  assert.deepStrictEqual(r, { checked: 5, updated: 3 });
  assert.deepStrictEqual(ops.map((o) => [o.updateOne.filter._id, o.updateOne.update.$set.licenseStatus]), [["b", 2], ["c", 3], ["e", 3]]);
  assert.ok(ops.every((o) => o.updateOne.update.$set.licenseStatusUpdatedAt instanceof Date));
});

test("L8 cron sync: nothing changed → no bulkWrite", async () => {
  let called = false;
  const Model = { find: () => lean([{ _id: "a", licenseValidTill: new Date(Date.UTC(2027, 5, 1)), licenseStatus: 1 }]), collection: { bulkWrite: async () => { called = true; } } };
  assert.deepStrictEqual(await syncLicenseStatuses(Model, new Date(Date.UTC(2026, 10, 30))), { checked: 1, updated: 0 });
  assert.strictEqual(called, false);
});

// ✅ NEW — renewal history (isRenewal 1)
const oldLicense = () => new LicenseMaster({
  mediaId: MEDIA_ID, mediaDetailId: FACE_ID, licenseNumber: "LIC-2026", propertyId: "P1", applicationAmount: 5000, length: 30, width: 20, totalSqFt: 600,
  lightingType: "Front Lit", licenseValidTill: new Date(Date.UTC(2026, 9, 31)), yearAmounts: { year1: 20000, year2: 22000, year3: 24000 },
  totalAmount: 66000, gstApplicable: 1, gstPercentage: 18, gstAmount: 11880, totalAmountWithGst: 77880, bribeAmount: 3000, grandTotal: 85880,
  remark: "first license", updatedBy: "Exec1", updatedAt: new Date(Date.UTC(2026, 0, 5)),
});

test("L9 isRenewal 1: old license (with its remark) → history, new details saved", async () => {
  process.env.GST_PERCENTAGE = "18";
  const existing = oldLicense();
  await withStubs([mediaStub, [LicenseMaster, "findOne", async () => existing], [LicenseMaster.prototype, "save", async function () { return this; }]], async () => {
    const res = mockRes();
    await C.saveLicenseMaster({
      body: { mediaId: MEDIA_ID, mediaDetailId: FACE_ID, isRenewal: 1, remark: "expired, renewed", licenseNumber: "LIC-2029", licenseValidTill: "2029-10-31", applicationAmount: 6000, yearAmounts: { year1: 25000, year2: 26000, year3: 27000 } },
      user: { userName: "Renewer" },
    }, res);
    assert.strictEqual(res.code, 200, JSON.stringify(res.body));
    assert.strictEqual(res.body.message, "License renewed successfully");
    const d = res.body.data;
    assert.strictEqual(d.action, "renewed");
    assert.strictEqual(d.licenseNumber, "LIC-2029");
    assert.strictEqual(d.remark, "expired, renewed");
    assert.strictEqual(d.propertyId, "P1"); // not sent → kept
    assert.strictEqual(d.totalAmount, 78000);
    assert.strictEqual(d.grandTotal, 78000 + 14040 + 6000 + 3000);
    assert.strictEqual(d.renewalCount, 1);
    assert.strictEqual(d.licenseHistory.length, 1);
    const h = d.licenseHistory[0];
    assert.strictEqual(h.version, 1);
    assert.strictEqual(h.licenseNumber, "LIC-2026");
    assert.strictEqual(h.remark, "first license");
    assert.strictEqual(h.grandTotal, 85880);
    assert.deepStrictEqual({ ...h.yearAmounts }, { year1: 20000, year2: 22000, year3: 24000 });
    assert.strictEqual(h.licenseStatus, 3);
    assert.strictEqual(h.licenseStatusName, "Expired");
    assert.strictEqual(h.savedBy, "Exec1");
    assert.strictEqual(h.movedToHistoryBy, "Renewer");
    assert.ok(h.movedToHistoryAt);
  });
});

test("L10 second renewal → version 2; renewal without remark clears the new remark", async () => {
  const existing = oldLicense();
  await withStubs([mediaStub, [LicenseMaster, "findOne", async () => existing], [LicenseMaster.prototype, "save", async function () { return this; }]], async () => {
    await C.saveLicenseMaster({ body: { mediaId: MEDIA_ID, mediaDetailId: FACE_ID, isRenewal: 1, remark: "r1", licenseValidTill: "2029-10-31" }, user: {} }, mockRes());
    const res = mockRes();
    await C.saveLicenseMaster({ body: { mediaId: MEDIA_ID, mediaDetailId: FACE_ID, isRenewal: "1", licenseValidTill: "2032-10-31" }, user: {} }, res);
    const d = res.body.data;
    assert.deepStrictEqual(d.licenseHistory.map((h) => [h.version, h.remark]), [[1, "first license"], [2, "r1"]]);
    assert.strictEqual(d.renewalCount, 2);
    assert.strictEqual(d.remark, "");
  });
});

test("L11 normal edit (no isRenewal / 0) never writes history", async () => {
  const existing = oldLicense();
  await withStubs([mediaStub, [LicenseMaster, "findOne", async () => existing], [LicenseMaster.prototype, "save", async function () { return this; }]], async () => {
    for (const extra of [{}, { isRenewal: 0 }]) {
      const res = mockRes();
      await C.saveLicenseMaster({ body: { mediaId: MEDIA_ID, mediaDetailId: FACE_ID, propertyId: "P2", remark: "typo fix", ...extra }, user: {} }, res);
      assert.strictEqual(res.body.data.action, "updated");
      assert.strictEqual(res.body.data.propertyId, "P2");
      assert.strictEqual(res.body.data.licenseHistory.length, 0);
      assert.strictEqual(res.body.data.renewalCount, 0);
    }
  });
});

test("L12 renewal errors: no license yet / no licenseValidTill / bad isRenewal", async () => {
  const run = async (findOneResult, body) => {
    const res = mockRes();
    await withStubs([mediaStub, [LicenseMaster, "findOne", async () => findOneResult]], () => C.saveLicenseMaster({ body: { mediaId: MEDIA_ID, mediaDetailId: FACE_ID, ...body }, user: {} }, res));
    return res;
  };
  let r = await run(null, { isRenewal: 1, licenseValidTill: "2029-10-31" });
  assert.strictEqual(r.code, 400); assert.match(r.body.message, /No license to renew/);
  const existing = oldLicense();
  r = await run(existing, { isRenewal: 1 });
  assert.strictEqual(r.code, 400); assert.match(r.body.message, /licenseValidTill is required/);
  assert.strictEqual(existing.licenseHistory.length, 0); // nothing moved on error
  r = await run(existing, { isRenewal: 2 });
  assert.strictEqual(r.code, 400); assert.match(r.body.message, /isRenewal/);
});

// ✅ CHANGED — licenseHistory is sent by default; includeHistory 0 hides it
test("L13 list: licenseHistory by default (includeHistory 0 hides it); renewalCount always", async () => {
  const row = { _id: "a", licenseStatus: 1, renewalCount: 1, licenseHistory: [{ version: 1, licenseStatus: 3, licenseNumber: "OLD" }] };
  await withStubs([[LicenseMaster, "find", () => lean([{ ...row }])], noRequests], async () => {
    let res = mockRes();
    await C.listLicenseMaster({ body: {} }, res);
    assert.strictEqual(res.body.data.list[0].licenseHistory[0].licenseStatusName, "Expired");
    assert.strictEqual(res.body.data.list[0].renewalCount, 1);
    res = mockRes();
    await C.listLicenseMaster({ body: { includeHistory: 1 } }, res);
    assert.strictEqual(res.body.data.list[0].licenseHistory.length, 1);
    for (const v of [0, "0"]) {
      res = mockRes();
      await C.listLicenseMaster({ body: { includeHistory: v } }, res);
      assert.strictEqual(res.body.data.list[0].licenseHistory, undefined);
      assert.strictEqual(res.body.data.list[0].renewalCount, 1);
    }
  });
});

// ✅ NEW — licensePDF (form-data)
const pdfOf = (name) => ({ fieldname: "licensePDF", originalname: name, mimetype: name.endsWith(".pdf") ? "application/pdf" : "image/png", size: 1000 });
const fakeProcess = (f) => ({ originalName: f.originalname, fileName: `x-${f.originalname}`, filePath: `https://cdn/Rental-OOH/licensePDF/x-${f.originalname}`, mimeType: f.mimetype, size: f.size, fileType: "pdf", uploadedAt: new Date() });
const saveStubs = (existing) => [mediaStub, [LicenseMaster, "findOne", async () => existing], [LicenseMaster.prototype, "save", async function () { return this; }]];

test("L14 form-data: PDF saved, string numbers + yearAmounts[...] / JSON string parsed", async () => {
  process.env.GST_PERCENTAGE = "18";
  await withStubs(saveStubs(null), async () => {
    const res = mockRes();
    await C.saveLicenseMaster({
      body: { mediaId: MEDIA_ID, mediaDetailId: FACE_ID, applicationAmount: "5000", bribeAmount: "3000", gstApplicable: "1", isRenewal: "0", licenseValidTill: "2029-10-31", yearAmounts: '{"year1":"20000","year2":22000,"year3":24000}' },
      files: [pdfOf("lic.pdf")], processFile: fakeProcess, user: {},
    }, res);
    assert.strictEqual(res.code, 200, JSON.stringify(res.body));
    assert.strictEqual(res.body.data.licensePDF.originalName, "lic.pdf");
    assert.strictEqual(res.body.data.grandTotal, 85880);
  });
});

test("L15 licensePDF must be a PDF", async () => {
  await withStubs(saveStubs(null), async () => {
    const res = mockRes();
    await C.saveLicenseMaster({ body: { mediaId: MEDIA_ID, mediaDetailId: FACE_ID }, files: [pdfOf("photo.png")], processFile: fakeProcess, user: {} }, res);
    assert.strictEqual(res.code, 400);
    assert.match(res.body.message, /licensePDF must be a PDF/);
  });
});

test("L16 normal edit without file keeps the PDF; with file replaces it", async () => {
  const existing = oldLicense();
  existing.licensePDF = fakeProcess(pdfOf("old.pdf"));
  await withStubs(saveStubs(existing), async () => {
    let res = mockRes();
    await C.saveLicenseMaster({ body: { mediaId: MEDIA_ID, mediaDetailId: FACE_ID, remark: "edit" }, user: {} }, res);
    assert.strictEqual(res.body.data.licensePDF.originalName, "old.pdf");
    res = mockRes();
    await C.saveLicenseMaster({ body: { mediaId: MEDIA_ID, mediaDetailId: FACE_ID }, files: [pdfOf("new.pdf")], processFile: fakeProcess, user: {} }, res);
    assert.strictEqual(res.body.data.licensePDF.originalName, "new.pdf");
    assert.strictEqual(res.body.data.licenseHistory.length, 0);
  });
});

test("L17 renewal: old PDF goes to history; new license gets the new PDF (or null)", async () => {
  const existing = oldLicense();
  existing.licensePDF = fakeProcess(pdfOf("old.pdf"));
  await withStubs(saveStubs(existing), async () => {
    let res = mockRes();
    await C.saveLicenseMaster({ body: { mediaId: MEDIA_ID, mediaDetailId: FACE_ID, isRenewal: "1", licenseValidTill: "2029-10-31" }, files: [pdfOf("new.pdf")], processFile: fakeProcess, user: {} }, res);
    assert.strictEqual(res.body.data.licensePDF.originalName, "new.pdf");
    assert.strictEqual(res.body.data.licenseHistory[0].licensePDF.originalName, "old.pdf");
    res = mockRes();
    await C.saveLicenseMaster({ body: { mediaId: MEDIA_ID, mediaDetailId: FACE_ID, isRenewal: 1, licenseValidTill: "2032-10-31" }, user: {} }, res);
    assert.strictEqual(res.body.data.licensePDF, null);
    assert.deepStrictEqual(res.body.data.licenseHistory.map((h) => h.licensePDF && h.licensePDF.originalName), ["old.pdf", "new.pdf"]);
  });
});

// ✅ NEW — CMD approved NEW request (license not saved yet) → "License Pending" row
test("L18 list: License Pending rows from CMD approved NEW requests; openRenewalRequest; rowType filter", async () => {
  const FACE2 = "6ad9f4f9a101c50c4ca5a902";
  const licensed = { _id: "lic1", mediaDetailId: FACE_ID, mediaCode: "A1", licenseStatus: 1, grandTotal: 1000 };
  const newReq = {
    _id: "req1", requestNo: "LICREQ-0001", requestType: "NEW", status: "Approved", paymentStatus: "Pending", mediaId: MEDIA_ID,
    mediaDetailId: FACE2, mediaCode: "B1", length: 30, width: 20, totalSqFt: 600, lightingType: "Front Lit", applicationAmount: 5000,
    yearAmounts: { year1: 20000, year2: 22000, year3: 24000 }, totalAmount: 66000, gstAmount: 11880, bribeAmount: 3000, grandTotal: 85880,
    requestRemark: "New site", cmdApprovedAt: new Date(),
  };
  // NEW request for a face that already got its license → not shown again
  const doneReq = { ...newReq, _id: "req2", requestNo: "LICREQ-0002", status: "Paid", mediaDetailId: FACE_ID };
  const renewal = { _id: "req3", requestNo: "LICREQ-0003", status: "Pending", paymentStatus: null, grandTotal: 500, mediaDetailId: FACE_ID };
  const reqFilters = [];
  const reqFind = (f) => { reqFilters.push(f); return lean(f.requestType === "RENEWAL" ? [renewal] : [newReq, doneReq]); };
  const licFind = (f) => lean(f.mediaDetailId && f.mediaDetailId.$in ? [{ mediaDetailId: FACE_ID }] : [{ ...licensed }]);
  await withStubs([[LicenseMaster, "find", licFind], [LicenseRequest, "find", reqFind]], async () => {
    let res = mockRes();
    await C.listLicenseMaster({ body: { search: "b1", city: "Madurai" } }, res);
    assert.strictEqual(res.code, 200, JSON.stringify(res.body));
    const d = res.body.data;
    assert.deepStrictEqual(d.list.map((r) => [r.rowType, r.mediaCode]), [["REQUEST", "B1"], ["LICENSE", "A1"]]);
    const p = d.list[0];
    assert.strictEqual(p.licenseStatusName, "License Pending");
    assert.strictEqual(p.licenseNumber, "");
    assert.strictEqual(p.grandTotal, 85880);
    assert.strictEqual(p.licenseRequest.requestNo, "LICREQ-0001");
    assert.strictEqual(p.licenseRequestId, "req1");
    assert.strictEqual(d.list[1].openRenewalRequest.requestNo, "LICREQ-0003");
    assert.strictEqual(d.summary.count, 1); // license totals unchanged
    assert.strictEqual(d.summary.grandTotal, 1000);
    assert.strictEqual(d.summary.licensePendingCount, 1);
    assert.strictEqual(d.summary.licensePendingGrandTotal, 85880);
    assert.strictEqual(d.pagination.totalCount, 2);
    const nf = reqFilters.find((f) => f.requestType === "NEW");
    assert.deepStrictEqual(nf.status, { $in: ["Approved", "Paid"] });
    assert.ok(nf.city && nf.$or.some((o) => o.requestNo));

    res = mockRes();
    await C.listLicenseMaster({ body: { rowType: "REQUEST" } }, res);
    assert.deepStrictEqual(res.body.data.list.map((r) => r.rowType), ["REQUEST"]);
    res = mockRes();
    await C.listLicenseMaster({ body: { rowType: "license" } }, res);
    assert.deepStrictEqual(res.body.data.list.map((r) => r.rowType), ["LICENSE"]);
    res = mockRes();
    await C.listLicenseMaster({ body: { licenseStatus: 1 } }, res);
    assert.strictEqual(res.body.data.summary.licensePendingCount, 0);
    res = mockRes();
    await C.listLicenseMaster({ body: { rowType: "X" } }, res);
    assert.strictEqual(res.code, 400);
  });
});

// ✅ NEW — licensePDFQr: QR (PNG data URL) of the PDF link on the page rows + history
test("L19 list: licensePDFQr for rows / history with a PDF; null without; includeQr 0 → not sent", async () => {
  const QRCode = require("qrcode");
  const { QR_OPTIONS, pdfQrDataUrl } = require("../utils/licensePdfQr");
  const URL1 = "https://adinn-space.sgp1.cdn.digitaloceanspaces.com/Rental-OOH/licensePDF/new.pdf";
  const URL0 = "https://adinn-space.sgp1.cdn.digitaloceanspaces.com/Rental-OOH/licensePDF/old.pdf";
  const rows = [
    { _id: "a", licenseStatus: 1, licensePDF: { filePath: URL1 }, licenseHistory: [{ version: 1, licensePDF: { filePath: URL0 } }, { version: 2, licensePDF: null }] },
    { _id: "b", licenseStatus: 1, licensePDF: null, licenseHistory: [] },
  ];
  await withStubs([[LicenseMaster, "find", () => lean(rows.map((r) => JSON.parse(JSON.stringify(r))))], noRequests], async () => {
    let res = mockRes();
    await C.listLicenseMaster({ body: {} }, res);
    const [a, b] = res.body.data.list;
    // same image as encoding the PDF link itself → scanning gives the PDF link
    assert.strictEqual(a.licensePDFQr, await QRCode.toDataURL(URL1, QR_OPTIONS));
    assert.match(a.licensePDFQr, /^data:image\/png;base64,/);
    assert.strictEqual(a.licenseHistory[0].licensePDFQr, await QRCode.toDataURL(URL0, QR_OPTIONS));
    assert.strictEqual(a.licenseHistory[1].licensePDFQr, null);
    assert.strictEqual(b.licensePDFQr, null);

    res = mockRes();
    await C.listLicenseMaster({ body: { includeQr: 0 } }, res);
    assert.strictEqual(res.body.data.list[0].licensePDFQr, undefined);
    // only this page's rows get a QR
    res = mockRes();
    await C.listLicenseMaster({ body: { pageNumber: 2, count: 1 } }, res);
    assert.deepStrictEqual(res.body.data.list.map((r) => [r._id, r.licensePDFQr]), [["b", null]]);
  });
  assert.strictEqual(await pdfQrDataUrl("not a url"), null);
  assert.strictEqual(await pdfQrDataUrl(""), null);
});
