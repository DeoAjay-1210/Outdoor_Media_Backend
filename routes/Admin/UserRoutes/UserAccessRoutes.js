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
// login-type (role) access
router.get("/user-access/role/:userType", protect, requireAccessManager, C.getRoleAccess);
router.get("/user-access/role-history/:userType", protect, requireAccessManager, C.getRoleAccessHistory);
router.post("/user-access/role/save", protect, requireAccessManager, C.saveRoleAccess);
router.post("/user-access/role/reset", protect, requireAccessManager, C.resetRoleAccess);

module.exports = router;
