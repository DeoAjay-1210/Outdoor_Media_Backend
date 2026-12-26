// ✅ NEW — Bills Excel "This Month Approved" sheet = approval month (same as the Dashboard Approved card):
// a bill is listed under the month it was CMD-approved; approved in / before its own month → its own month.
const test = require("node:test");
const assert = require("node:assert");
const XLSX = require("xlsx-js-style");
const Media = require("../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema");
const { downloadGeneratedBillsExcel } = require("../controllers/Admin/MediaOnboardingController/GeneratedBillsExcel/GeneratedBillsExcelController");

const steps = (at) => [1, 2, 3].map((role) => ({ role, status: 2, userName: `R${role}`, approvedAt: at }));
const bill = (id, month, label, amount, approvedAt) => ({
  _id: id, mediaDetailId: "F1", dueMonth: label, dueDate: new Date(Date.UTC(2026, month - 1, 1)),
  netPayable: amount, gstAmount: 0, approvalStatus: 3, status: 3, approvalSteps: steps(approvedAt),
});
const media = {
  _id: "M1",
  mediaDetails: [{ _id: "F1", status: 1, mediaCode: "CODE1", mediaName: "Site One", city: "Chennai" }],
  landOwners: [{ _id: "O1", name: "Ravi" }],
  rentalDue: [
    bill("B10", 10, "October 2026", 500, new Date(Date.UTC(2026, 9, 20))), //   Oct bill, approved 20-Oct
    bill("B11", 11, "November 2026", 1000, new Date(Date.UTC(2026, 11, 4))), // Nov bill, approved 04-Dec
    bill("B12", 12, "December 2026", 2000, new Date(Date.UTC(2026, 10, 28))), // Dec bill, approved early 28-Nov
  ],
};

const approvedSheet = async (from, to) => {
  const orig = Media.find;
  Media.find = () => ({ lean: async () => [JSON.parse(JSON.stringify(media))] });
  let body = null, code = 200;
  const res = { setHeader() {}, status(c) { code = c; return this; }, json(b) { body = b; return this; }, send(b) { body = b; return this; } };
  try {
    await downloadGeneratedBillsExcel({ query: { fromMonth: from, toMonth: to } }, res);
  } finally {
    Media.find = orig;
  }
  assert.ok(Buffer.isBuffer(body), `no Excel: ${code} ${JSON.stringify(body)}`);
  const ws = XLSX.read(body, { type: "buffer" }).Sheets["This Month Approved"];
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" });
  // data rows carry the media code; keep [bill month, total]
  return rows.filter((r) => r.includes("CODE1")).map((r) => [r.find((c) => /^[A-Z][a-z]+ 2026$/.test(String(c))), r[r.length - 1]]);
};

test("Nov bill approved in Dec → December, not November; early approval → own month", async () => {
  assert.deepStrictEqual(await approvedSheet("11-2026", "11-2026"), []); // Nov bill approved in Dec; Dec bill is not a Nov bill
  assert.deepStrictEqual(await approvedSheet("12-2026", "12-2026"), [["November 2026", 1000], ["December 2026", 2000]]);
  assert.deepStrictEqual(await approvedSheet("10-2026", "10-2026"), [["October 2026", 500]]);
});
