// ✅ NEW — license status: Expiring Soon window is 60 days. No DB.
const test = require("node:test");
const assert = require("node:assert");
const { licenseStatusOf, syncLicenseStatuses, EXPIRING_SOON_DAYS } = require("../utils/licenseStatusSync");

const today = new Date(Date.UTC(2026, 11, 5, 10)); // 05-12-2026 (IST wall clock)
const plus = (days) => new Date(Date.UTC(2026, 11, 5 + days));

test("LS1 licenseStatusOf: > 60 days Active, 0–60 Expiring Soon, past Expired, no date null", () => {
  assert.strictEqual(EXPIRING_SOON_DAYS, 60);
  assert.strictEqual(licenseStatusOf(plus(61), today), 1);
  assert.strictEqual(licenseStatusOf(plus(60), today), 2);
  assert.strictEqual(licenseStatusOf(plus(45), today), 2); // was Active with the old 30-day window
  assert.strictEqual(licenseStatusOf(plus(0), today), 2);
  assert.strictEqual(licenseStatusOf(plus(-1), today), 3);
  assert.strictEqual(licenseStatusOf(null, today), null);
});

test("LS2 syncLicenseStatuses writes only changed statuses", async () => {
  let ops = null;
  const Model = {
    find: () => ({ lean: async () => [
      { _id: 1, licenseValidTill: plus(45), licenseStatus: 1 }, // → 2 (changed)
      { _id: 2, licenseValidTill: plus(90), licenseStatus: 1 }, // unchanged
      { _id: 3, licenseValidTill: plus(-3), licenseStatus: 2 }, // → 3 (changed)
    ] }),
    collection: { bulkWrite: async (o) => { ops = o; } },
  };
  const r = await syncLicenseStatuses(Model, today);
  assert.deepStrictEqual(r, { checked: 3, updated: 2 });
  assert.deepStrictEqual(ops.map((o) => [o.updateOne.filter._id, o.updateOne.update.$set.licenseStatus]), [[1, 2], [3, 3]]);
});
