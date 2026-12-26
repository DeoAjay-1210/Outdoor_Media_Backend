const express = require("express");
const router = express.Router();
const protect = require("../../../middleware/authMiddleware");
const {
  getZones,
  getWards,
  getAreas,
  getLocations,
  getStreets,
  getGccApplication,
} = require("../../../controllers/Admin/LocationController/LocationController");

// Location dropdown endpoints (official GCC ERP hoardings data)
router.get("/zones", protect, getZones);
router.get("/wards", protect, getWards); // ?zoneId=
router.get("/areas", protect, getAreas); // ?wardId=
router.get("/locations", protect, getLocations); // ?areaId=
router.get("/streets", protect, getStreets); // ?locationId=
router.get("/application", protect, getGccApplication); // ?applicationNo= (protected only: returns owner names / fees from the company's GCC account)

// Public/unprotected fallback routes if required before full auth header
router.get("/public/zones", getZones);
router.get("/public/wards", getWards);
router.get("/public/areas", getAreas);
router.get("/public/locations", getLocations);
router.get("/public/streets", getStreets);

module.exports = router;
