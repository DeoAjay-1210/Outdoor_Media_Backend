// ✅ NEW — Ledger Payments Report (monthly Excel + mail)
const express = require("express");
const router = express.Router();
const protect = require("../../../middleware/authMiddleware");
const C = require("../../../controllers/Admin/MediaOnboardingController/LedgerMonthlyReportController");

router.get("/ledger-payments-excel", protect, C.downloadLedgerPaymentsExcel);
router.post("/ledger-payments-report-mail", protect, C.sendLedgerPaymentsReportMail);

module.exports = router;
