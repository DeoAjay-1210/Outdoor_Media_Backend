// ✅ NEW — License Excel (2 sheets): License Details per face + Year-wise Amounts in the chosen FYs. Models stubbed — no DB.
const test = require("node:test");
const assert = require("node:assert");
const XLSX = require("xlsx-js-style");
const LicenseApplication = require("../models/Admin/MediaOnboardingSchema/LicenseApplicationSchema");
const LicenseAmountRequest = require("../models/Admin/MediaOnboardingSchema/LicenseAmountRequestSchema");
const LicenseMaster = require("../models/Admin/MediaOnboardingSchema/LicenseMasterSchema");
const V = require("../controllers/Admin/MediaOnboardingController/LicenseMaster/LicenseFlowViewController");
const X = require("../controllers/Admin/MediaOnboardingController/LicenseMaster/LicenseExcelController");

const F1 = "64b000000000000000000001";
const F2 = "64b000000000000000000002";
const APPS = [
  { _id: "a1", mediaDetailId: F1, mediaCode: "ADINCHN0013", mediaName: "Parrys Junction", city: "Chennai", applicationType: 1, applicationNumber: "APP-1", applicationAmount: 2000, status: "Receipt Uploaded", length: 20, breadth: 10, totalSqFt: 200, noOfYears: 2, propertyOwners: [{ name: "Ravi" }], receipt: { receiptNumber: "R-1" }, createdAt: new Date("2025-05-01T00:00:00Z") },
  { _id: "a2", mediaDetailId: F2, mediaCode: "ADINCHN0003", mediaName: "Anna Nagar", city: "Chennai", applicationType: 1, applicationNumber: "APP-2", applicationAmount: 1000, status: "Pending", createdAt: new Date("2026-06-01T00:00:00Z") },
];
const LICENSES = [
  {
    _id: "l1", mediaDetailId: F1, mediaCode: "ADINCHN0013", mediaName: "Parrys Junction", city: "Chennai", requestType: "Renewal",
    licenseNumber: "LIC-2", paymentType: "Online", licenseStatus: 1, licenseValidTill: new Date("2028-03-31T00:00:00Z"),
    financialYearAmounts: [{ year: "2026-2027", amount: 6000 }, { year: "2027-2028", amount: 6500 }],
    licenseAmount: 12500, otherAmount: 1000, flagAmountEnabled: 1, flagAmount: 500, renewalCount: 1,
    licensePDF: { filePath: "https://files.example/lic/2.pdf" },
    licenseHistory: [{ version: 1, licenseNumber: "LIC-1", requestType: "First", financialYearAmounts: [{ year: "2025-2026", amount: 5000 }] }],
  },
];
const REQS = [{ _id: "r1", mediaDetailId: F1, requestType: "Renewal", status: "Licensed", totalAmount: 14000, requestedAt: new Date("2026-04-02T00:00:00Z") }];

test("L1 rows: one detail row per face, FY amounts of current + previous licenses within the years", () => {
  const { details, years } = X.buildLicenseExcelRows({ apps: APPS, licenses: LICENSES, requests: REQS }, { fromYear: "2025-2026", toYear: "2026-2027" });
  assert.deepStrictEqual(details.map((r) => [r[0], r[1]]), [[1, "Anna Nagar"], [2, "Parrys Junction"]]);
  const p = details[1];
  assert.strictEqual(p[24], "LIC-2");
  assert.strictEqual(p[28], "Active");
  assert.strictEqual(p[32], 14000); // 12500 + 1000 + 500
  assert.strictEqual(p[34], 11000); // 2025-26 (previous) + 2026-27 (current)
  assert.strictEqual(p[13], "20 × 10");
  assert.strictEqual(p[38], "https://files.example/lic/2.pdf");
  assert.deepStrictEqual(years.map((r) => [r[1], r[5], r[7], r[10], r[12]]), [
    ["2025-2026", "LIC-1", "Previous (v1)", "Renewed", 5000],
    ["2026-2027", "LIC-2", "Current", "Active", 6000],
  ]);
  assert.strictEqual(X.buildLicenseExcelRows({ apps: APPS, licenses: LICENSES, requests: REQS }).years.length, 3);
});

test("L2 download: xlsx with 2 sheets, FY groups + grand total; bad year → 400", async () => {
  const real = [LicenseApplication.find, LicenseMaster.find, LicenseAmountRequest.find, V.lookups.mediaFaces];
  LicenseApplication.find = () => ({ lean: async () => APPS });
  LicenseMaster.find = () => ({ lean: async () => LICENSES });
  LicenseAmountRequest.find = () => ({ lean: async () => REQS });
  V.lookups.mediaFaces = async () => [];
  try {
    const res = { headers: {}, statusCode: 200, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; }, send(b) { this.body = b; return this; } };
    await X.downloadLicenseExcel({ body: {} }, res);
    assert.match(res.headers["Content-Disposition"], /License_Report_All_Years\.xlsx/);
    const wb = XLSX.read(res.body, { type: "buffer" });
    assert.deepStrictEqual(wb.SheetNames, ["License Details", "Year-wise Amounts", "Other Amounts - Site-wise", "Other Amounts - Month-wise", "Other Amounts - Persons"]); // ✅ CHANGED — + Other Amounts sheets
    const y = XLSX.utils.sheet_to_json(wb.Sheets["Year-wise Amounts"], { header: 1, defval: "" });
    assert.strictEqual(y[0][0], "LICENSE REPORT - YEAR-WISE AMOUNTS");
    assert.strictEqual(y[1][0], "Financial Year: All financial years");
    assert.strictEqual(y[4][0], "🗓️ FY 2025-2026");
    const grand = y.find((r) => String(r[0]).startsWith("GRAND TOTAL"));
    assert.deepStrictEqual([grand[0], grand[12]], ["GRAND TOTAL (3 licenses)", 17500]);
    const d = XLSX.utils.sheet_to_json(wb.Sheets["License Details"], { header: 1, defval: "" });
    assert.strictEqual(d[0][0], "LICENSE REPORT - LICENSE DETAILS");
    const dg = d.find((r) => String(r[0]).startsWith("GRAND TOTAL"));
    assert.deepStrictEqual([dg[0], dg[10], dg[32]], ["GRAND TOTAL (2 records)", 3000, 14000]);

    const bad = { ...res, headers: {}, statusCode: 200 };
    await X.downloadLicenseExcel({ body: { fromYear: "2026-2028" } }, bad);
    assert.strictEqual(bad.statusCode, 400);
  } finally {
    [LicenseApplication.find, LicenseMaster.find, LicenseAmountRequest.find, V.lookups.mediaFaces] = real;
  }
});
