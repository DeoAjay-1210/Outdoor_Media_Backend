// ✅ NEW — site-filter approved amount for a ₹0 bill approved via a full advance
// (advanceFullAmountInApproved): counted only in the month the advance bill was approved.
const test = require("node:test");
const assert = require("node:assert");
const { computeRentalDueStats } = require("../utils/rentalDueStats");

const site = (id, approvedAt) => ({
  _id: id,
  mediaDetails: [{ _id: `${id}f1`, status: 1 }, { _id: `${id}f2`, status: 1 }],
  rentalDue: ["f1", "f2"].map((f) => ({
    _id: `${id}${f}due`, mediaDetailId: `${id}${f}`, dueMonth: "December 2026", dueDate: new Date(Date.UTC(2026, 11, 1)),
    baseAmount: 0, netPayable: 0, gstAmount: 0, approvalStatus: 3, status: 3, currentPendingRole: null, approvedVia: "advance",
  })),
  rentalPayment: { advanceAdjustments: [{ dueMonth: "December 2026", amount: 100000, gstDeducted: 0, advanceBillId: `${id}adv`, createdAt: approvedAt }] },
  arrearsDue: [{ _id: `${id}adv`, type: "advance", dueMonth: "December 2026", gstAmount: 0, approvalStatus: 3, ownerApprovalDate: approvedAt }],
});
const OPTS = { year: 2026, month: 12, singleBillAsSite: true, includeZeroAmountBills: true };

test("advance approved this month → approved count + amount; approved last month → not approved this month; option off → unchanged", () => {
  const docs = [site("A", new Date(Date.UTC(2026, 11, 1, 9, 58))), site("B", new Date(Date.UTC(2026, 10, 23, 14, 26)))];
  const off = computeRentalDueStats(docs, OPTS);
  assert.strictEqual(off.approvedAmountTotal, 0);
  const on = computeRentalDueStats(docs, { ...OPTS, advanceFullAmountInApproved: true });
  assert.strictEqual(off.approvedCount, 4);
  assert.strictEqual(on.approvedCount, 2); // site B (advance approved in Nov) is not a December approval
  assert.strictEqual(on.approvedAmountTotal, 100000); // only site A (approved 01-Dec)
  // same docs, November view: December bills are not in November → nothing approved
  assert.strictEqual(computeRentalDueStats(docs, { ...OPTS, month: 11, advanceFullAmountInApproved: true }).approvedAmountTotal, 0);
});

test("getFaceRoleStatus: same rule for the site list (approvalSite)", () => {
  const { getFaceRoleStatus, isAdvanceApprovedEarlier } = require("../utils/rentalDueStats");
  const a = site("A", new Date(Date.UTC(2026, 11, 1, 9, 58)));
  const b = site("B", new Date(Date.UTC(2026, 10, 23, 14, 26)));
  const flags = (m, on) => [...getFaceRoleStatus(m, { ...OPTS, advanceFullAmountInApproved: on }).values()].map((f) => f.approved);
  assert.deepStrictEqual(flags(a, true), [true, true]);
  assert.deepStrictEqual(flags(b, true), [false, false]);
  assert.deepStrictEqual(flags(b, false), [true, true]);
  assert.strictEqual(isAdvanceApprovedEarlier(b, b.rentalDue[0], 2026, 12), true);
  assert.strictEqual(isAdvanceApprovedEarlier(a, a.rentalDue[0], 2026, 12), false);
  // a bill with an amount, or not approved via advance → never excluded
  assert.strictEqual(isAdvanceApprovedEarlier(b, { ...b.rentalDue[0], netPayable: 500 }, 2026, 12), false);
  assert.strictEqual(isAdvanceApprovedEarlier(b, { ...b.rentalDue[0], approvedVia: undefined }, 2026, 12), false);
});
