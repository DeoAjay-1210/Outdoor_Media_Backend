// routes/mediaRoutes.js
const express = require("express");
const multer = require("multer");
const path = require("path");
const router = express.Router();
const {
  mediaOnboarding,
  mediaList,
  uploadExcel,
  updateAgreement,
  getMediaById,
  syncBillingCyclesNow,
  deleteMedia, // ✅ NEW
  checkMediaCode, // ✅ NEW
} = require("../../../controllers/Admin/MediaOnboardingController/MediaOnboardingController");
const { createUploader } = require("../../../middleware/dynamicFileUpload");
const protect = require("../../../middleware/authMiddleware");
const { requirePermission } = require("../../../middleware/permissionMiddleware"); // ✅ NEW
// ✅ CHANGED — create / edit / delete need full access ("View only" users can only read)
const canMedia = requirePermission("media.full", "Media Master is view only for you");
// Create uploader for media images
const { upload, processFile } = createUploader("mediaImages", {
  "agreement[agreementPDF]": "agreementPDF",
  frontView: "mediaImages", // Save in mediaImages folder
  // sideView: "mediaImages",
  // locationView: "mediaImages",
  previousLedger: "previousLedger", // Save in previousLedger folder
  additionalImages: "mediaImages",
  bankPassbook: "mediaImages",
  cancelCheckLeaf: "mediaImages",
  panCardImage: "mediaImages",
  aadharCardImage: "mediaImages",
}, { maxFileSizeMB: 10 }); // ✅ NEW — mobile photos are often 4–8 MB (other uploads stay 3 MB)
// Only TWO routes
router.post(
  "/media-onboarding",
  protect,
  canMedia, // ✅ NEW
  // upload.fields([
  //   { name: "agreementPDF", maxCount: 1 },
  //   { name: "frontView", maxCount: 1 },
  //   { name: "sideView", maxCount: 1 },
  //   { name: "locationView", maxCount: 1 },
  //   { name: "additionalImages", maxCount: 10 },
  //    { name: "bankPassbook", maxCount: 10 }, // All bank passbooks
  //   { name: "cancelCheckLeaf", maxCount: 10 }, // All cancel check leaves
  // ]),
  upload.any(),
  (req, res, next) => {
    req.processFile = processFile; // 👈 pass to controller
    next();
  },
  mediaOnboarding,
);

router.post("/media-list", protect, mediaList);
// ✅ NEW — one row per face (mediaDetails), paged; search mediaCode / mediaName / mediaType
const { mediaDetailList } = require("../../../controllers/Admin/MediaOnboardingController/MediaDetailListController");
router.post("/media-detail-list", protect, mediaDetailList);
// ✅ NEW — Excel download of all sites (Summary, All / Active / Inactive /
// Agreement Expired sites, Land Owners). Optional filters: status, city, mediaType, search
const { exportMediaExcel } = require("../../../controllers/Admin/MediaOnboardingController/MediaExportController");

router.post("/media-export-excel", protect, exportMediaExcel);
// ✅ NEW — permanently delete a media (body: { mediaId })
router.post("/media-delete", protect, canMedia, deleteMedia);
// ✅ NEW — check whether a media code already exists
router.post("/media-check-code", protect, checkMediaCode);
router.post("/sync-billing-cycles", syncBillingCyclesNow);
// router.post("/update-agreement",protect, updateAgreement);
router.post(
  "/update-agreement",
  protect,
  requirePermission("agreement.full", "Agreement Master is view only for you"), // ✅ CHANGED
  upload.fields([{ name: "agreementPDF" }]),
  (req, res, next) => {
    req.processFile = processFile;
    next();
  },
  updateAgreement,
);
router.get("/media-details", protect, getMediaById);
const uploads = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB max
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const allowedExts = [".xlsx", ".xls"];
    const allowedMimeTypes = [
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", // .xlsx
      "application/vnd.ms-excel", // .xls
    ];

    if (allowedMimeTypes.includes(file.mimetype) || allowedExts.includes(ext)) {
      cb(null, true);
    } else {
      cb(new Error("Only .xlsx / .xls files are accepted"), false);
    }
  },
});
router.post(
  "/media-excel-upload",
  protect,
  canMedia, // ✅ NEW
  uploads.single("file"),
  uploadExcel,
);
router.get("/profile", protect, async (req, res) => {
  console.log(req.user.userName);

  res.json({
    success: true,
    userName: req.user.userName,
  });
});
module.exports = router;
