// ✅ NEW — TNPDCL EB bill fetch (user-assisted CAPTCHA; website calls behind TNPDCL_BILL_FETCH_ENABLED)
const express = require("express");
const router = express.Router();
const protect = require("../../../middleware/authMiddleware");
const T = require("../../../controllers/Admin/EbMasterController/TnpdclBillController");

router.post("/eb/tnpdcl/session", protect, T.startSession);
router.post("/eb/tnpdcl/refresh-captcha", protect, T.refreshCaptcha);
router.post("/eb/tnpdcl/fetch-bill", protect, T.fetchBill);
router.get("/eb/tnpdcl/bills", protect, T.listBills);
router.get("/eb/tnpdcl/bills/:billId", protect, T.getBill);
router.get("/eb/tnpdcl/bills/:billId/pdf", protect, T.billPdf);

module.exports = router;
