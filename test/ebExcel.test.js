// ✅ NEW — EB Excel (2 sheets): EB Details per line + Bills Month-wise in the chosen months. Model stubbed — no DB.
const test = require("node:test");
const assert = require("node:assert");
const XLSX = require("xlsx-js-style");
const EbMaster = require("../models/Admin/EbMasterSchema/EbMasterSchema");
const X = require("../controllers/Admin/EbMasterController/EbExcelController");

const photo = (n) => ({ filePath: `https://files.example/eb/${n}.jpg`, fileName: `${n}.jpg` });
const LINES = [
  {
    _id: "l1", entryType: 2, mediaName: "Parrys Junction", city: "Chennai", faces: [{ mediaCode: "ADINCHN0013" }],
    application: { applicantName: "Ravi", supplyType: "Commercial Supply", phase: 3, applicationFee: 1500 },
    advanceRequest: { amount: 10000, totalAmount: 50000, payeeName: "Arun", payeePhone: "9876543210", remark: "Advance for line", status: "Approved", requestedBy: "ajay", requestedAt: new Date("2026-10-05T04:30:00Z"), approvalSteps: [{ role: 3, status: "Approved", by: "cmd", at: new Date("2026-10-06T06:00:00Z"), remark: "ok" }] },
    balanceRequest: { payeeName: "Ramesh", payeePercent: 20, payeeAmount: 8000, balanceAmount: 40000, items: [{ name: "AD", amount: 20000, percent: 50 }, { name: "Wireman", amount: 12000, percent: 30 }] },
    connection: { serviceConnectionNumber: "Ser1", meterNumber: "M-1", activatedAt: new Date("2026-09-01T00:00:00Z") },
    bills: [
      { billFromDate: new Date("2026-10-01T00:00:00Z"), billToDate: new Date("2026-10-31T00:00:00Z"), billDays: 31, units: 120, amount: 2500, approvalRole: 2, status: "Approved", approvedAt: new Date("2026-11-02T08:30:00Z"), meterPhoto: photo("oct") },
      { billFromDate: new Date("2026-11-01T00:00:00Z"), billToDate: new Date("2026-11-30T00:00:00Z"), billDays: 30, units: 145, amount: 3600, approvalRole: 2, status: "Pending", meterPhoto: photo("nov") },
      { billFromDate: new Date("2026-12-01T00:00:00Z"), billToDate: new Date("2026-12-31T00:00:00Z"), billDays: 31, units: 40, amount: 900, approvalRole: 2, status: "Approved", meterPhoto: photo("dec") },
    ],
  },
  { _id: "l2", entryType: 1, mediaName: "Anna Nagar", faces: [{ mediaCode: "ADINCHN0003" }], application: { applicantName: "Kumar" }, bills: [] },
];

test("X1 rows: EB Details per line (+ bills / amount in the months), Bills Month-wise with month names", () => {
  const { details, bills } = X.buildEbExcelRows(LINES, { fromMonth: "2026-10", toMonth: "2026-11" });
  assert.strictEqual(details.length, 2);
  const parrys = details.find((r) => r[1] === "Parrys Junction");
  assert.strictEqual(parrys[10], "Commercial Supply");
  assert.strictEqual(parrys[12], "Three Phase");
  assert.deepStrictEqual([parrys[14], parrys[16]], [10000, 50000]);
  // ✅ NEW — Advance Details: Paid To + Phone only
  assert.strictEqual(X.DETAIL_HEAD[15], "Other Amount Details");
  assert.strictEqual(parrys[15], "Paid To: Arun\nPhone: 9876543210");
  assert.strictEqual(details.find((r) => r[1] === "Anna Nagar")[15], "");
  // ✅ CHANGED — Bills / Bill Amount (selected months) removed; Balance Distribution after Balance Amount
  assert.strictEqual(X.DETAIL_HEAD[18], "Balance Distribution");
  assert.ok(!X.DETAIL_HEAD.some((h) => /selected months/.test(h)));
  assert.strictEqual(parrys[17], 40000);
  assert.strictEqual(parrys[18], "Paid To: Ramesh - ₹8,000 (20%)\nAD - ₹20,000 (50%)\nWireman - ₹12,000 (30%)");
  assert.strictEqual(parrys.length, X.DETAIL_HEAD.length);
  assert.strictEqual(X.DETAIL_HEAD[X.DETAIL_HEAD.length - 1], "IFSC"); // Activated At / Created By / Created At removed
  assert.strictEqual(details.find((r) => r[1] === "Anna Nagar")[18], ""); // no balance request yet
  assert.deepStrictEqual(details.map((r) => r[0]), [1, 2]);
  assert.deepStrictEqual(bills.map((r) => [r[1], r[10], r[12]]), [["October 2026", 2500, "Approved"], ["November 2026", 3600, "Pending"]]);
  assert.strictEqual(bills[0][6], "01 Oct 2026");
  assert.deepStrictEqual(bills[0].slice(16), ["", "TNPDCL", ""]); // Remark, Bill Type, Paid To (Landowner); no meter photo URL
  assert.strictEqual(bills[0][13], "02 Nov 2026, 02:00 PM");
  // no months → all bills
  assert.strictEqual(X.buildEbExcelRows(LINES).bills.length, 3);
});

test("X2 download: xlsx with 2 sheets, total row, no meter photo; bad month → 400", async () => {
  const realFind = EbMaster.find;
  EbMaster.find = () => ({ lean: async () => LINES });
  try {
    const res = { headers: {}, statusCode: 200, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; }, send(b) { this.body = b; return this; } };
    await X.downloadEbExcel({ body: { fromMonth: "2026-12", toMonth: "2026-10" } }, res); // swapped → Oct–Dec
    assert.match(res.headers["Content-Disposition"], /EB_Report_2026-10_to_2026-12\.xlsx/);
    const wb = XLSX.read(res.body, { type: "buffer", cellStyles: true });
    assert.deepStrictEqual(wb.SheetNames, ["EB Details", "Bills Month-wise"]);
    const ws = wb.Sheets["Bills Month-wise"];
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" });
    assert.strictEqual(rows[0][0], "EB REPORT - BILLS MONTH-WISE");
    assert.strictEqual(rows[1][0], "Bill Month: October 2026 to December 2026");
    assert.match(rows[2][0], /^Note:/);
    assert.strictEqual(rows[3][1], "Bill Month");
    // month row → bill (S.No within the month) → month total → gap, … → grand total
    assert.strictEqual(rows[4][0], "🗓️ OCTOBER 2026");
    assert.deepStrictEqual([rows[5][0], rows[5][1], rows[5][10], rows[5][12]], [1, "October 2026", 2500, "Approved"]);
    assert.deepStrictEqual([rows[6][0], rows[6][10]], ["OCTOBER 2026 TOTAL (1 bill)", 2500]);
    assert.strictEqual(rows[8][0], "🗓️ NOVEMBER 2026");
    assert.strictEqual(rows[12][0], "🗓️ DECEMBER 2026");
    assert.deepStrictEqual([rows[16][0], rows[16][9], rows[16][10]], ["GRAND TOTAL (3 bills)", 305, 7000]);
    assert.deepStrictEqual(rows[3].slice(-3), ["Remark", "Bill Type", "Paid To (Landowner)"]);
    assert.ok(!/meter photo|files\.example/i.test(JSON.stringify(rows)));
    assert.strictEqual(ws["K6"].z, "₹ #,##,##0");
    const d = XLSX.utils.sheet_to_json(wb.Sheets["EB Details"], { header: 1, defval: "" });
    assert.strictEqual(d[0][0], "EB REPORT - EB DETAILS");
    assert.deepStrictEqual(d.slice(4, 6).map((r) => r[1]), ["Anna Nagar", "Parrys Junction"]);
    assert.deepStrictEqual([d[7][0], d[7][13], d[7][14], d[7][16], d[7][17]], ["GRAND TOTAL (2 EB lines)", 1500, 10000, 50000, 40000]);
    assert.strictEqual(d[3][18], "Balance Distribution");

    const bad = { ...res, headers: {}, statusCode: 200 };
    await X.downloadEbExcel({ body: { fromMonth: "2026-13" } }, bad);
    assert.strictEqual(bad.statusCode, 400);
    assert.match(bad.body.message, /fromMonth must be YYYY-MM/);
  } finally {
    EbMaster.find = realFind;
  }
});

test("X3 combined sites: every site name of the line in both sheets; one site → plain name; sorted by site", () => {
  const bill = { billFromDate: new Date("2026-10-01T00:00:00Z"), billToDate: new Date("2026-10-31T00:00:00Z"), amount: 1, approvalRole: 2, status: "Pending" };
  const { details, bills } = X.buildEbExcelRows([
    { mediaName: "Site B", faces: [{ mediaCode: "3", mediaName: "Site B" }, { mediaCode: "4", mediaName: "Site C" }], bills: [bill] },
    { mediaName: "Site A", faces: [{ mediaCode: "1", mediaName: "Site A" }, { mediaCode: "2", mediaName: "Site A" }], bills: [bill] },
    { mediaName: "Site D", faces: [{ mediaCode: "5" }], bills: [] },
  ]);
  assert.deepStrictEqual(details.map((r) => [r[0], r[1]]), [[1, "Site A"], [2, "Site B,\nSite C"], [3, "Site D"]]);
  assert.deepStrictEqual(bills.map((r) => r[2]), ["Site A", "Site B,\nSite C"]);
});
