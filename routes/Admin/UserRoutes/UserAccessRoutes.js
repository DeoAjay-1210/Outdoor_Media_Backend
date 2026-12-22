// ✅ NEW — User Access Management APIs
const express = require("express");
const router = express.Router();
const protect = require("../../../middleware/authMiddleware");
const { requireAccessManager } = require("../../../middleware/permissionMiddleware");
const C = require("../../../controllers/Admin/UserController/UserAccessController");

router.get("/my-permissions", protect, C.getMyPermissions); // any logged-in user
router.get("/user-access/modules", protect, requireAccessManager, C.getModules);
router.get("/user-access/users", protect, requireAccessManager, C.listUsers);
router.get("/user-access/user/:userId", protect, requireAccessManager, C.getUserAccess);
router.get("/user-access/history/:userId", protect, requireAccessManager, C.getUserAccessHistory);
router.post("/user-access/save", protect, requireAccessManager, C.saveUserAccess);
router.post("/user-access/reset", protect, requireAccessManager, C.resetUserAccess);

module.exports = router;
