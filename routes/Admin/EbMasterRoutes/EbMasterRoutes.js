// ✅ NEW — EB Master routes (one collection "ebmasters")
//   1 eb-application          2 eb-application-approval   3 eb-application-receipt
//   4 eb-advance-request      5 eb-advance-approval       6 eb-balance-request
//   7 eb-balance-approval     8 eb-connection             9 eb-bill
//  10 eb-bill-approval       11 eb-connection-list       12 eb-connection-detail   13 eb-bill-list
//  14 eb-charge-name-list    15 eb-charge-name   (✅ NEW — Charge Name dropdown of the balance request)
//  16 eb-excel (✅ NEW — EB Excel: EB Details + Bills Month-wise, fromMonth / toMonth)
const express = require("express");
const router = express.Router();
const authProtect = require("../../../middleware/authMiddleware");
// ✅ NEW — every EB Master API needs the "eb" permission (User Access Management)
const { requirePermission } = require("../../../middleware/permissionMiddleware");
const protect = [authProtect, requirePermission("eb", "You do not have EB Master access")];
// ✅ NEW — create / edit / approve need full access ("View only" users can only read)
const write = [...protect, requirePermission("eb.full", "EB Master is view only for you")];
const { createUploader } = require("../../../middleware/dynamicFileUpload");
const C = require("../../../controllers/Admin/EbMasterController/EbMasterController");
const V = require("../../../controllers/Admin/EbMasterController/EbMasterViewController");
const CN = require("../../../controllers/Admin/EbMasterController/EbChargeNameController"); // ✅ NEW
const X = require("../../../controllers/Admin/EbMasterController/EbExcelController"); // ✅ NEW

// files (5 MB): application documents → ebApplication; receipt / meter photo → own folders
const { upload, processFile } = createUploader("ebApplication", { receiptPDF: "ebReceipt", ddPDF: "ebReceipt", meterPhoto: "ebBill" }, { maxFileSizeMB: 5 });
const withFiles = [
  upload.any(),
  (req, res, next) => {
    req.processFile = processFile;
    next();
  },
];

router.post("/eb-application", write, ...withFiles, C.saveEbApplication);
router.post("/eb-application-approval", write, C.approveEbApplication);
router.post("/eb-application-receipt", write, ...withFiles, C.saveEbReceipt);
router.post("/eb-advance-request", write, C.saveEbAdvanceRequest);
router.post("/eb-advance-approval", write, C.approveEbAdvance);
router.post("/eb-balance-request", write, C.saveEbBalanceRequest);
router.post("/eb-balance-approval", write, C.approveEbBalance);
router.post("/eb-connection", write, ...withFiles, C.saveEbConnection); // ✅ CHANGED — form-data: + paymentType / ddPDF
router.post("/eb-bill", write, ...withFiles, C.saveEbBill);
router.post("/eb-bill-approval", write, C.approveEbBill);
router.post("/eb-connection-list", protect, V.listEbConnections);
router.post("/eb-connection-detail", protect, V.getEbConnectionDetail);
router.post("/eb-bill-list", protect, V.listEbBills);
router.post("/eb-charge-name-list", protect, CN.listEbChargeNames); // ✅ NEW
router.post("/eb-charge-name", write, CN.saveEbChargeName); // ✅ NEW
router.get("/eb-excel", protect, X.downloadEbExcel); // ✅ NEW
router.post("/eb-excel", protect, X.downloadEbExcel); // ✅ NEW

module.exports = router;
