// routes/landOwnerMasterRoutes.js
const express = require("express");
const router = express.Router();
const {
  landOwnerSave,
  landOwnerList,
  landOwnerSiteFilter,
  landOwnerDelete, // ✅ NEW
} = require("../../../controllers/Admin/landOwnerMasterController/landOwnerMasterController");
const { createUploader } = require("../../../middleware/dynamicFileUpload");
const protect = require("../../../middleware/authMiddleware");
const { requirePermission } = require("../../../middleware/permissionMiddleware"); // ✅ NEW
// ✅ CHANGED — add / edit / delete need full access ("View only" users can only read)
const canLandlord = requirePermission("landlord.full", "Landlord Master is view only for you");

// Same folder as mediaRoutes.js — "mediaImages" — not a new folder.
const { upload, processFile } = createUploader("mediaImages", {
  panCardImage: "mediaImages",
  bankPassbook: "mediaImages",
  cancelCheckLeaf: "mediaImages",
  aadharCardImage: "mediaImages",
}, { maxFileSizeMB: 10 }); // ✅ NEW — mobile photos are often 4–8 MB (same as media onboarding)

// Only TWO routes
router.post(
  "/landowner/save",
  protect,
  canLandlord, // ✅ NEW
  upload.any(),
  (req, res, next) => {
    req.processFile = processFile; // 👈 pass to controller
    next();
  },
  landOwnerSave,
);

router.post("/landowner/list", protect, landOwnerList);
router.post("/landowner/site-filter", protect, landOwnerSiteFilter);
// ✅ NEW — permanently delete a landowner (body: { landOwnerMasterId })
router.post("/landowner/delete", protect, canLandlord, landOwnerDelete);

// ✅ NEW — landowner Excel: GET /admin/landowner/download-excel?landOwnerMasterId=&search=
const { downloadLandOwnerExcel } = require("../../../controllers/Admin/landOwnerMasterController/LandOwnerExcelController");
router.get("/landowner/download-excel", protect, downloadLandOwnerExcel);

module.exports = router;