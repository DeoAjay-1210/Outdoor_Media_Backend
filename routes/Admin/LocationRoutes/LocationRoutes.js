const express = require("express");
const router = express.Router();
const protect = require("../../../middleware/authMiddleware");
const {
  getZones,
  getWards,
  getAreas,
  getLocalities,
  getStreets,
} = require("../../../controllers/Admin/LocationController/LocationController");

// Location dropdown endpoints (GCC ArcGIS API Integration)
router.get("/zones", protect, getZones);
router.get("/wards", protect, getWards);
router.get("/areas", protect, getAreas);
router.get("/localities", protect, getLocalities);
router.get("/streets", protect, getStreets);

// Public/unprotected fallback routes if required before full auth header
router.get("/public/zones", getZones);
router.get("/public/wards", getWards);
router.get("/public/areas", getAreas);
router.get("/public/localities", getLocalities);
router.get("/public/streets", getStreets);

module.exports = router;
