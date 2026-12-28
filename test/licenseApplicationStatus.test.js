// ✅ NEW — Application Status helpers (pure, no DB)
const test = require("node:test");
const assert = require("node:assert");
const AS = require("../utils/licenseApplicationStatus");

test("AS1 options, default status and tracking", () => {
  assert.deepStrictEqual(AS.APPLICATION_STATUSES, ["Not Uploaded", "Zone", "Police", "Committee", "Cancelled", "Licensed"]);
  assert.strictEqual(AS.applicationStatusOf({ applicationType: 1, status: "Approved" }), "");
  assert.strictEqual(AS.applicationStatusOf({ applicationType: 1, status: "Receipt Uploaded" }), "Not Uploaded"); // older receipts
  assert.strictEqual(AS.applicationStatusOf({ applicationType: 2, status: "Saved" }), "Not Uploaded");
  assert.strictEqual(AS.applicationStatusOf({ applicationType: 3, status: "Existing" }), "Licensed"); // ✅ existing = Licensed
  assert.strictEqual(AS.applicationStatusOf({ applicationType: 1, status: "Receipt Uploaded", applicationStatus: "Committee" }, { licensed: true }), "Licensed");
  assert.strictEqual(AS.applicationStatusOf({ applicationType: 4, status: "Receipt Uploaded", applicationStatus: "Zone" }), "Zone");
  assert.strictEqual(AS.matchApplicationStatus("committee"), "Committee");
  assert.strictEqual(AS.matchApplicationStatus("AE"), null);
});

test("AS2 next step only at Committee; Cancelled closes the application", () => {
  const app = (s) => ({ _id: "a", applicationType: 1, status: "Receipt Uploaded", applicationStatus: s });
  assert.throws(() => AS.assertApplicationStatusReady(app("")), /Not Uploaded — change it to Committee/);
  assert.throws(() => AS.assertApplicationStatusReady(app("Police")), /Police/);
  assert.throws(() => AS.assertApplicationStatusReady(app("Cancelled")), /cancelled/);
  assert.doesNotThrow(() => AS.assertApplicationStatusReady(app("Committee")));
  assert.doesNotThrow(() => AS.assertApplicationStatusReady({ applicationType: 3, status: "Existing" }));

  let r = AS.toApplicationStatusResponse(app("Zone"));
  assert.deepStrictEqual([r.applicationStatus, r.canChangeApplicationStatus, r.nextStepAllowed], ["Zone", true, false]);
  r = AS.toApplicationStatusResponse(app("Committee"));
  assert.deepStrictEqual([r.canChangeApplicationStatus, r.nextStepAllowed], [true, true]);
  r = AS.toApplicationStatusResponse(app("Cancelled"));
  assert.deepStrictEqual([r.isCancelled, r.canChangeApplicationStatus, r.nextStepAllowed], [true, false, false]);
  r = AS.toApplicationStatusResponse(app("Zone"), { amountRequestSent: true });
  assert.deepStrictEqual([r.canChangeApplicationStatus, r.nextStepAllowed], [false, true]); // locked, older flow continues
});

test("AS3 status date & time: required, valid, not in the future", () => {
  assert.throws(() => AS.readStatusDateTime({}), /statusDateTime is required/);
  assert.throws(() => AS.readStatusDateTime({ statusDateTime: "18-12-2026" }), /YYYY-MM-DD HH:mm/);
  assert.throws(() => AS.readStatusDateTime({ statusDateTime: "2026-02-30 10:00" }), /not a valid date/);
  assert.throws(() => AS.readStatusDateTime({ statusDateTime: "2999-01-01 10:00" }), /future/);
  const d = AS.readStatusDateTime({ statusDateTime: "2026-01-05 14:30" });
  assert.strictEqual(d.toISOString(), "2026-01-05T14:30:00.000Z"); // IST wall time, stored like nowIST()
});
