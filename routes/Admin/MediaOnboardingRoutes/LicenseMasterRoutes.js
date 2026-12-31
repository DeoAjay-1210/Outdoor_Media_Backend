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
  saveLicenseIssueDocs,
} = require("../../../controllers/Admin/MediaOnboardingController/LicenseMaster/LicenseFlowController");
const {
  listLicenseApplications,
  getLicenseApplicationDetail,
  getLicenseApplicationDetailById,
} = require("../../../controllers/Admin/MediaOnboardingController/LicenseMaster/LicenseFlowViewController");
const {
  listDistributionNames,
  saveDistributionName,
} = require("../../../controllers/Admin/MediaOnboardingController/LicenseMaster/LicenseDistributionNameController");

// ✅ CHANGED — PDFs max 2 MB (was 5 MB): application documents → licenseApplication; others → own folders
// ✅ NEW — onlineReceiptPDF (Online payment receipt: application receipt + final license), receiptDdPDF
const { upload, processFile } = createUploader(
  "licenseApplication",
  {
    receiptPDF: "licenseReceipt",
    ddPDF: "licenseDD",
    flagAmountPDF: "licenseFlag",
    flagDdPDF: "licenseDD", // ✅ NEW — flag amount DD
    combinedDdPDF: "licenseDD", // ✅ NEW — several DDs in one PDF (final license step)
    licensePDF: "licensePDF",
    onlineReceiptPDF: "licenseOnlineReceipt",
    receiptOnlineReceiptPDF: "licenseOnlineReceipt",
    receiptDdPDF: "licenseDD",
  },
  { maxFileSizeMB: 2 },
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
router.post("/license-issue-docs", protect, ...withFiles, saveLicenseIssueDocs); // ✅ NEW — DDs + URNs, then DD acknowledgement
router.post("/license-application-list", protect, listLicenseApplications);
router.post("/license-application-detail", protect, getLicenseApplicationDetail);
router.get("/license-application-detail/:id", protect, getLicenseApplicationDetailById); // ✅ NEW — full data of one face
// ✅ NEW — License Excel: License Details + Year-wise Amounts (fromYear / toYear "2026-2027")
const { downloadLicenseExcel } = require("../../../controllers/Admin/MediaOnboardingController/LicenseMaster/LicenseExcelController");
router.get("/license-excel", protect, downloadLicenseExcel);
router.post("/license-excel", protect, downloadLicenseExcel);
// ✅ NEW — saved person names of the "Other Amount" distribution
router.post("/license-distribution-name-list", protect, listDistributionNames);
router.post("/license-distribution-name", protect, saveDistributionName);
// ✅ NEW — Other Amounts step (after the Payment Receipt, before the License Amount Request)
const {
  saveLicenseOtherAmountRequest,
  approveLicenseOtherAmountRequest,
  updateLicenseOtherAmountStatus,
  withdrawLicenseOtherAmountRequest,
  listLicenseOtherAmountRequests,
  getLicenseOtherAmountRequest,
} = require("../../../controllers/Admin/MediaOnboardingController/LicenseMaster/LicenseOtherAmountController");
router.post("/license-other-amount-request", protect, saveLicenseOtherAmountRequest);
router.post("/license-other-amount-approval", protect, approveLicenseOtherAmountRequest);
router.post("/license-other-amount-status", protect, updateLicenseOtherAmountStatus);
router.post("/license-other-amount-withdraw", protect, withdrawLicenseOtherAmountRequest);
router.post("/license-other-amount-list", protect, listLicenseOtherAmountRequests);
router.get("/license-other-amount-request/:id", protect, getLicenseOtherAmountRequest);
// ✅ NEW — Application Status (Not Uploaded / Zone / Police / Committee / Cancelled) + activity
const {
  getApplicationStatusOptions,
  getApplicationStatus,
  updateApplicationStatus,
} = require("../../../controllers/Admin/MediaOnboardingController/LicenseMaster/LicenseApplicationStatusController");
router.get("/license-application-status-options", protect, getApplicationStatusOptions);
router.get("/license-application-status/:id", protect, getApplicationStatus);
router.post("/license-application-status", protect, ...withFiles, updateApplicationStatus); // ✅ + cancelLetterPDF

module.exports = router;
