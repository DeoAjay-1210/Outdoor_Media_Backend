// ✅ NEW — EB Master routes (one collection "ebmasters")
//   1 eb-application          2 eb-application-approval   3 eb-application-receipt
//   4 eb-advance-request      5 eb-advance-approval       6 eb-balance-request
//   7 eb-balance-approval     8 eb-connection             9 eb-bill
//  10 eb-bill-approval       11 eb-connection-list       12 eb-connection-detail   13 eb-bill-list
//  14 eb-charge-name-list    15 eb-charge-name   (✅ NEW — Charge Name dropdown of the balance request)
//  16 eb-excel (✅ NEW — EB Excel: EB Details + Bills Month-wise, fromMonth / toMonth)
//  17 eb-landowner-plan   18 eb-landowner-options   19 eb-landowner-bill-review   (fixed amount to the landowner)
const express = require("express");
const router = express.Router();
const protect = require("../../../middleware/authMiddleware");
const { createUploader } = require("../../../middleware/dynamicFileUpload");
const C = require("../../../controllers/Admin/EbMasterController/EbMasterController");
const V = require("../../../controllers/Admin/EbMasterController/EbMasterViewController");
const CN = require("../../../controllers/Admin/EbMasterController/EbChargeNameController"); // ✅ NEW
const X = require("../../../controllers/Admin/EbMasterController/EbExcelController"); // ✅ NEW
const L = require("../../../controllers/Admin/EbMasterController/EbLandownerController");

// files (5 MB): application documents → ebApplication; receipt / meter photo → own folders
const { upload, processFile } = createUploader("ebApplication", { receiptPDF: "ebReceipt", meterInvoicePDF: "ebReceipt", meterPhoto: "ebBill" }, { maxFileSizeMB: 5 });
const withFiles = [
  upload.any(),
  (req, res, next) => {
    req.processFile = processFile;
    next();
  },
];

router.post("/eb-application", protect, ...withFiles, C.saveEbApplication);
router.post("/eb-application-approval", protect, C.approveEbApplication);
router.post("/eb-application-receipt", protect, ...withFiles, C.saveEbReceipt);
router.post("/eb-advance-request", protect, C.saveEbAdvanceRequest);
router.post("/eb-advance-approval", protect, C.approveEbAdvance);
router.post("/eb-balance-request", protect, ...withFiles, C.saveEbBalanceRequest);
router.post("/eb-balance-approval", protect, C.approveEbBalance);
router.post("/eb-connection", protect, ...withFiles, C.saveEbConnection);
router.post("/eb-bill", protect, ...withFiles, C.saveEbBill);
router.post("/eb-bill-approval", protect, C.approveEbBill);
router.post("/eb-connection-list", protect, V.listEbConnections);
router.post("/eb-connection-detail", protect, V.getEbConnectionDetail);
router.post("/eb-bill-list", protect, V.listEbBills);
router.post("/eb-charge-name-list", protect, CN.listEbChargeNames); // ✅ NEW
router.post("/eb-charge-name", protect, CN.saveEbChargeName); // ✅ NEW
router.get("/eb-excel", protect, X.downloadEbExcel); // ✅ NEW
router.post("/eb-excel", protect, X.downloadEbExcel); // ✅ NEW
router.post("/eb-landowner-plan", protect, L.saveLandownerPlan);
router.post("/eb-landowner-options", protect, L.listLandownerOptions);
router.post("/eb-landowner-bill-review", protect, L.reviewLandownerBill);

module.exports = router;
