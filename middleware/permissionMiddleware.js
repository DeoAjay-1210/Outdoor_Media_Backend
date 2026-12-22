// ✅ NEW — permission checks for protected APIs. Use AFTER `protect`.
//   router.post("/x", protect, requirePermission("media"), handler)
//   requirePermission(["rental.approve", "rental.newBill"])  → any of these
const { UserPermission } = require("../models/Admin/UserSchema/UserPermissionSchema");
const { defaultsFor, expand, ACCESS_MANAGER_TYPES } = require("../utils/permissions");

/** Effective permission keys of a user (saved per-user doc, else login-type defaults). */
async function getEffectivePermissions(userId, userType) {
  let doc = null;
  try {
    doc = userId ? await UserPermission.findOne({ userId }).lean() : null;
  } catch (_) {
    doc = null;
  }
  return doc ? expand(doc.permissions) : defaultsFor(userType);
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

module.exports = { requirePermission, requireAccessManager, getEffectivePermissions, loadPermissions, hasAny };
