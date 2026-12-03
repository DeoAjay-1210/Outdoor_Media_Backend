// ✅ NEW — site-filter cmdApproval: a bill fully covered by a CMD approved advance
// (approved "via advance", ₹0 to pay) is settled and drops out; normal bills unchanged. No DB.
const test = require("node:test");
const assert = require("node:assert");
const { isCmdDueFullySettled } = require("../controllers/Admin/landOwnerMasterController/landOwnerMasterController");

const owner = { _id: "o1", paymentCategory: 2 };
const due = { dueMonth: "November 2026", dueDate: new Date("2026-11-05T00:00:00Z"), approvalStatus: 3, withGst: 2 };
const noLedger = { ledger: [], ledgerHistory: [], gstBalanceHistory: [] };

test("CA1 full-advance bill (approvedVia advance / advanceApproval) → settled without a ledger entry", () => {
  assert.strictEqual(isCmdDueFullySettled(noLedger, [owner], { ...due, approvedVia: "advance" }), true);
  assert.strictEqual(isCmdDueFullySettled(noLedger, [owner], { ...due, advanceApproval: { revisionId: "r1" } }), true);
  assert.strictEqual(isCmdDueFullySettled(noLedger, [], { ...due, approvedVia: "advance" }), true);
});

test("CA2 normal bill unchanged: no ledger → not settled; Online ledger entry → settled", () => {
  assert.strictEqual(isCmdDueFullySettled(noLedger, [owner], due), false);
  const paid = { ...noLedger, ledger: [{ status: 1, landOwnerId: "o1", paymentMode: "Online", dueMonth: "November 2026" }] };
  assert.strictEqual(isCmdDueFullySettled(paid, [owner], due), true);
  assert.strictEqual(isCmdDueFullySettled(noLedger, [owner], { ...due, advanceApproval: null }), false);
});
