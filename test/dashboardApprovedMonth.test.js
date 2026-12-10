// ✅ NEW — Dashboard Approved card = approval month: a month's bill counts in that month's card only when
// it was approved by the end of that month (approved later → that later month's "past month approved").
// computeRentalDueStats is stubbed: it reports one APPROVED face of the month (the old card counted it).
const test = require("node:test");
const assert = require("node:assert");
const RDS = require("../utils/rentalDueStats");

const zero = () => ({ dueThisMonthCount: 0, dueThisMonthAmount: 0, dueAmountOpen: 0, approvedCount: 0, approvedAmountTotal: 0, overdueCount: 0, overdueAmountTotal: 0, pendingCount: 0, pendingAmountTotal: 0 });
RDS.computeRentalDueStats = (docs, o) => {
  const st = zero();
  if (!o.onFace || !o.pastOverdueOnly) return st; // only the main (card) call
  for (const media of docs) {
    o.onFace({ media, face: media.mediaDetails[0], entry: media.rentalDue[0], amount: 1000, cycle: { currentMonthGstAmount: 0 }, state: "approved", past: false, rolePending: false });
    st.approvedCount += 1;
    st.approvedAmountTotal += 1000;
  }
  return st;
};
const X = require("../controllers/Admin/DashboardController/DashboardExtras");

const site = (id, approvedAt, role = 3) => ({
  _id: id,
  mediaDetails: [{ _id: `${id}f1`, status: 1 }],
  landOwners: [{ _id: `${id}o1`, landOwnerMasterId: `${id}LO` }],
  rentalDue: [{ _id: `${id}due`, dueMonth: "November 2026", approvalStatus: 3, approvalSteps: approvedAt === undefined ? [] : [{ role, status: 2, approvedAt }] }],
});
const approved = (docs, loginRole) => {
  const p = X.parseFilters({ month: "11-2026", ...(loginRole ? { loginRole } : {}) });
  return X.computeRental(docs, p.range, p.filters, { pendingRevisions: [] }).cards.approved;
};

test("Nov card: approved in Nov / before Nov / no date → counted; approved in Dec → not counted", () => {
  const inNov = site("A", new Date(Date.UTC(2026, 10, 30, 23, 0)));
  const early = site("B", new Date(Date.UTC(2026, 9, 28, 10)));
  const noDate = site("C", undefined);
  const inDec = site("D", new Date(Date.UTC(2026, 11, 1, 0, 0, 1)));
  const c = approved([inNov, early, noDate, inDec]);
  assert.deepStrictEqual(c.currentMonth, { landlords: 3, sites: 3, amount: 3000 });
  assert.strictEqual(c.amount, 3000);
  assert.strictEqual(c.total.amount, 3000);
  assert.strictEqual(c.total.sites, 3);
  assert.deepStrictEqual(approved([inDec]).currentMonth, { landlords: 0, sites: 0, amount: 0 });
});

test("login role → that role's approval date (same rule as the past-month line)", () => {
  // Manager (2) approved in Nov, CMD (3) in Dec
  const m = { ...site("E", undefined), rentalDue: [{ _id: "Edue", dueMonth: "November 2026", approvalStatus: 3, approvalSteps: [
    { role: 2, status: 2, approvedAt: new Date(Date.UTC(2026, 10, 25)) },
    { role: 3, status: 2, approvedAt: new Date(Date.UTC(2026, 11, 3)) },
  ] }] };
  assert.strictEqual(approved([m], 2).currentMonth.amount, 1000);
  assert.strictEqual(approved([m], 3).currentMonth.amount, 0);
  assert.strictEqual(approved([m]).currentMonth.amount, 0); // no role → latest approval (Dec)
});

test("Approved Bills (Ledger) report rows = the card: the bill approved in Dec is not a November row", () => {
  const docs = [site("A", new Date(Date.UTC(2026, 10, 30, 23, 0))), site("D", new Date(Date.UTC(2026, 11, 1, 0, 0, 1)))];
  const p = X.parseFilters({ month: "11-2026" });
  const rows = [];
  X.computeRental(docs, p.range, p.filters, { pendingRevisions: [], onApprovedRow: (r) => rows.push(r) });
  assert.deepStrictEqual(rows.map((r) => [r.kind, String(r.media._id), r.billMonth, r.amount]), [["bill", "A", "November 2026", 1000]]);
});

test("Ledger report (collectApprovedBills) uses the same rows", () => {
  const R = require("../utils/ledgerMonthlyReport");
  const docs = [site("A", new Date(Date.UTC(2026, 10, 30, 23, 0))), site("D", new Date(Date.UTC(2026, 11, 1, 0, 0, 1)))];
  const rows = R.collectApprovedBills(docs, 2026 * 12 + 10);
  assert.strictEqual(rows.length, 1);
});
