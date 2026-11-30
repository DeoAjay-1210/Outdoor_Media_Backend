// ✅ NEW — License Master (per media face): save + list; license requests (create / approve / list)
const express = require("express");
const router = express.Router();
const protect = require("../../../middleware/authMiddleware");
const { createUploader } = require("../../../middleware/dynamicFileUpload");
// ✅ NEW — license PDF (form-data key "licensePDF") → folder "licensePDF"; raw JSON still works
// ✅ CHANGED — 5 MB limit for license PDFs (other uploaders keep their 3 MB default)
const { upload, processFile } = createUploader("licensePDF", {}, { maxFileSizeMB: 5 });
// ✅ NEW — license request quotation PDF (form-data key "quotationPDF") → folder "licenseQuotation"
const quotationUploader = createUploader("licenseQuotation", {}, { maxFileSizeMB: 5 });
const {
  saveLicenseMaster,
  listLicenseMaster,
} = require("../../../controllers/Admin/MediaOnboardingController/LicenseMaster/LicenseMasterController");
const {
  createLicenseRequest,
  approveLicenseRequest,
  listLicenseRequests,
} = require("../../../controllers/Admin/MediaOnboardingController/LicenseMaster/LicenseRequestController");

router.post(
  "/license-master-save",
  protect,
  upload.any(),
  (req, res, next) => {
    req.processFile = processFile;
    next();
  },
  saveLicenseMaster,
);
router.post("/license-master-list", protect, listLicenseMaster);

// ✅ NEW — license request: create (NEW / RENEWAL) → Executive → Manager → CMD approve
router.post(
  "/license-request",
  protect,
  quotationUploader.upload.any(),
  (req, res, next) => {
    req.processFile = quotationUploader.processFile;
    next();
  },
  createLicenseRequest,
);
router.post("/license-request/approve", protect, approveLicenseRequest);
router.post("/license-request-list", protect, listLicenseRequests);

module.exports = router;
