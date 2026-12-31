const express = require("express");
const router = express.Router();
const protect = require("../../../middleware/authMiddleware");
const { getRecceList } = require("../../../controllers/Admin/RecceController/RecceController");
const { saveStep1, getRecceDetails } = require("../../../controllers/Admin/RecceController/RecceCaptureController");
const { createUploader } = require("../../../middleware/dynamicFileUpload");

const { upload, processFile } = createUploader("recceImages", {
  frontView: "recceImages",
  additionalImages: "recceImages",
}, { maxFileSizeMB: 10 });

// Recce list & drafts endpoint
router.post("/list", protect, getRecceList);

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

module.exports = router;
