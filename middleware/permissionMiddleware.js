// ✅ NEW — permission checks for protected APIs. Use AFTER `protect`.
//   router.post("/x", protect, requirePermission("media"), handler)
//   requirePermission(["rental.approve", "rental.newBill"])  → any of these
const { UserPermission, RolePermission } = require("../models/Admin/UserSchema/UserPermissionSchema");
const { defaultsFor, expand, ACCESS_MANAGER_TYPES } = require("../utils/permissions");

/** Login-type access: saved RolePermission doc, else code defaults. */
async function getRolePermissions(userType) {
  let doc = null;
  try {
    doc = await RolePermission.findOne({ userType: Number(userType) }).lean();
  } catch (_) {
    doc = null;
  }
  return doc ? expand(doc.permissions) : defaultsFor(userType);
}

/** Effective permission keys of a user: per-user override → login-type access → defaults. */
async function getEffectivePermissions(userId, userType) {
  let doc = null;
  try {
    doc = userId ? await UserPermission.findOne({ userId }).lean() : null;
  } catch (_) {
    doc = null;
  }
  return doc ? expand(doc.permissions) : getRolePermissions(userType);
}

async function loadPermissions(req) {
  if (!req.permissions) {
    req.permissions = await getEffectivePermissions(req.user?.userId, req.user?.userType);
  }
  return req.permissions;
}

const hasAny = (perms, keys) => keys.some((k) => perms.includes(k));

const requirePermission = (keys, message) => {
  const list = Array.isArray(keys) ? keys : [keys];
  return async (req, res, next) => {
    try {
      const perms = await loadPermissions(req);
      if (hasAny(perms, list)) return next();
      return res.status(403).json({
        success: false,
        message: message || "You do not have access to this action. Contact CMD / Admin.",
      });
    } catch (err) {
      return res.status(500).json({ success: false, message: "Permission check failed" });
    }
  };
};

const requireAccessManager = (req, res, next) => {
  if (ACCESS_MANAGER_TYPES.includes(Number(req.user?.userType))) return next();
  return res.status(403).json({ success: false, message: "Only CMD / Admin can manage user access" });
};

module.exports = {
  requirePermission,
  requireAccessManager,
  getEffectivePermissions,
  getRolePermissions,
  loadPermissions,
  hasAny,
};
