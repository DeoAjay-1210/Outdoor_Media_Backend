// ✅ NEW — CMD Approved – UTR Pending Report (Excel + mail)
const express = require("express");
const router = express.Router();
const protect = require("../../../middleware/authMiddleware");
const C = require("../../../controllers/Admin/MediaOnboardingController/CmdApprovedUnpaidReportController");

router.get("/cmd-approved-unpaid-excel", protect, C.downloadCmdApprovedUnpaidExcel);
router.post("/cmd-approved-unpaid-report-mail", protect, C.sendCmdApprovedUnpaidReportMail);

module.exports = router;
