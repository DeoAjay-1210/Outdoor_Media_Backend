const express = require("express");
const router = express.Router();
const protect = require("../../../middleware/authMiddleware");
const { getRecceList, getRecceMaster } = require("../../../controllers/Admin/RecceController/RecceController");
const {
  saveStep1, getRecceDetails, getFlow, saveStep2, saveStep3, saveStep4, previewAgreement, saveAgreement, uploadAgreement, saveStep5, approveRecce,
} = require("../../../controllers/Admin/RecceController/RecceCaptureController");
const { createUploader } = require("../../../middleware/dynamicFileUpload");

const { upload, processFile } = createUploader("recceImages", {
  frontView: "recceImages",
  additionalImages: "recceImages",
}, { maxFileSizeMB: 10, uniqueNames: true });

// Recce list & drafts endpoint
router.post("/list", protect, getRecceList);

// Recce Master: Rental Manager (2) and CMD (3)
router.post("/master", protect, getRecceMaster);
router.post("/approve", protect, approveRecce);

// Step 01: Site Capture save & details
router.post(
  "/save-step1",
  protect,
  upload.any(),
  (req, res, next) => {
    req.processFile = processFile;
    next();
  },
  saveStep1
);

router.get("/details", protect, getRecceDetails);

// Steps 2–5: Landlord, Negotiation, Agreement, Advance
const docs = createUploader("recceDocuments", {}, { maxFileSizeMB: 5, uniqueNames: true });
const withFiles = [docs.upload.any(), (req, res, next) => { req.fileOf = docs.processFile; next(); }];
router.get("/flow", protect, getFlow);
router.post("/save-step2", protect, saveStep2);
router.post("/save-step3", protect, saveStep3);
router.post("/save-step4", protect, withFiles, saveStep4);
router.post("/agreement/preview", protect, previewAgreement);
router.post("/agreement/save", protect, saveAgreement);
router.post("/agreement/upload", protect, withFiles, uploadAgreement);
router.post("/save-step5", protect, saveStep5);

module.exports = router;
