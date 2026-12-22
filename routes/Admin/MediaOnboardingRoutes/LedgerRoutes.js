const express = require("express");
const router = express.Router();
const protect = require("../../../middleware/authMiddleware");
const {
  createLedgerEntry,
  listMediaByLedger,
  getLedgerHistory,
  saveLedgerPaymentInfo, // ✅ NEW
} = require("../../../controllers/Admin/MediaOnboardingController/LedgerNew2Controller");
const { errorResponse } = require("../../../utils/response");

// ✅ CHANGED — ledger-save / payment update need the "ledger.full" permission
// (User Access Management). Default: Accounts (userType 5) only, as before.
const { requirePermission } = require("../../../middleware/permissionMiddleware");
const onlyAccounts = requirePermission("ledger.full", "You do not have Ledger payment update access");



router.post("/ledger-save", protect, onlyAccounts, createLedgerEntry); // ✅ CHANGED — + Accounts only
router.post("/ledger-list",protect, listMediaByLedger);
router.post("/ledger-history",protect, getLedgerHistory);
router.post("/ledger-payment-info-save", protect, onlyAccounts, saveLedgerPaymentInfo); // ✅ NEW — payment details before UTR

module.exports = router;

