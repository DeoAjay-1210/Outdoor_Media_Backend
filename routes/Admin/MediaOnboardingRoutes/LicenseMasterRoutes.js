// ✅ CHANGED — License flow (old license-request / license-master-save / license-master-list removed)
//   1 license-application          2 license-application-approval   3 license-application-receipt
//   4 license-amount-request       5 license-amount-approval        6 license-issue
//   7 license-application-list (basic rows)     8 license-application-detail (POST body / GET /:id — full data)
const express = require("express");
const router = express.Router();
const protect = require("../../../middleware/authMiddleware");
const { createUploader } = require("../../../middleware/dynamicFileUpload");
const {
  saveLicenseApplication,
  approveLicenseApplication,
  saveLicenseApplicationReceipt,
  saveLicenseAmountRequest,
  approveLicenseAmountRequest,
  issueLicense,
} = require("../../../controllers/Admin/MediaOnboardingController/LicenseMaster/LicenseFlowController");
const {
  listLicenseApplications,
  getLicenseApplicationDetail,
  getLicenseApplicationDetailById,
} = require("../../../controllers/Admin/MediaOnboardingController/LicenseMaster/LicenseFlowViewController");

// PDFs (5 MB): application documents → licenseApplication; others → own folders
const { upload, processFile } = createUploader(
  "licenseApplication",
  { receiptPDF: "licenseReceipt", ddPDF: "licenseDD", flagAmountPDF: "licenseFlag", licensePDF: "licensePDF" },
  { maxFileSizeMB: 5 },
);
const withFiles = [
  upload.any(),
  (req, res, next) => {
    req.processFile = processFile;
    next();
  },
];

router.post("/license-application", protect, ...withFiles, saveLicenseApplication);
router.post("/license-application-approval", protect, approveLicenseApplication);
router.post("/license-application-receipt", protect, ...withFiles, saveLicenseApplicationReceipt);
router.post("/license-amount-request", protect, ...withFiles, saveLicenseAmountRequest);
router.post("/license-amount-approval", protect, approveLicenseAmountRequest);
router.post("/license-issue", protect, ...withFiles, issueLicense);
router.post("/license-application-list", protect, listLicenseApplications);
router.post("/license-application-detail", protect, getLicenseApplicationDetail);
router.get("/license-application-detail/:id", protect, getLicenseApplicationDetailById); // ✅ NEW — full data of one face

module.exports = router;
