// ✅ NEW — User Access Management (CMD / Admin assign module permissions per user)
const mongoose = require("mongoose");
const User = require("../../../models/Admin/UserSchema/UserSchema");
const { UserPermission, UserAccessHistory } = require("../../../models/Admin/UserSchema/UserPermissionSchema");
const { successResponse, errorResponse } = require("../../../utils/response");
const { nowIST } = require("../../../utils/updatedAt");
const { MODULES, USER_TYPE_LABELS, ALL_KEYS, expand, defaultsFor } = require("../../../utils/permissions");
const { getEffectivePermissions } = require("../../../middleware/permissionMiddleware");

const CMD = 3;

const isValidId = (id) => mongoose.Types.ObjectId.isValid(String(id || ""));

// Admin cannot change CMD users; nobody changes their own access.
function canManageTarget(actor, target) {
  if (String(actor.userId) === String(target._id)) {
    return "You cannot change your own access";
  }
  if (Number(actor.userType) !== CMD && Number(target.userType) === CMD) {
    return "Only CMD can change a CMD user's access";
  }
  return null;
}

// GET /admin/my-permissions — the logged-in user's effective permissions
exports.getMyPermissions = async (req, res) => {
  try {
    const permissions = await getEffectivePermissions(req.user.userId, req.user.userType);
    return successResponse(res, "Permissions fetched", {
      userId: req.user.userId,
      userType: req.user.userType,
      permissions,
      canManageAccess: [3, 6].includes(Number(req.user.userType)),
    });
  } catch (err) {
    console.error("getMyPermissions:", err);
    return errorResponse(res, "Server error", null, 500);
  }
};

// GET /admin/user-access/modules — catalogue + login types
exports.getModules = async (_req, res) => {
  return successResponse(res, "Modules fetched", {
    modules: MODULES,
    loginTypes: Object.entries(USER_TYPE_LABELS).map(([id, label]) => ({ userType: Number(id), label })),
  });
};

// GET /admin/user-access/users?userType=1 — users of a login type with their access
exports.listUsers = async (req, res) => {
  try {
    const filter = {};
    if (req.query.userType) filter.userType = Number(req.query.userType);
    const users = await User.find(filter, "userName userPhone userEmail userType").sort({ userName: 1 }).lean();
    const docs = await UserPermission.find({ userId: { $in: users.map((u) => u._id) } }).lean();
    const byUser = new Map(docs.map((d) => [String(d.userId), d]));
    const data = users.map((u) => {
      const doc = byUser.get(String(u._id));
      return {
        ...u,
        userTypeLabel: USER_TYPE_LABELS[u.userType] || "",
        isCustom: !!doc,
        permissions: doc ? expand(doc.permissions) : defaultsFor(u.userType),
        updatedAt: doc?.updatedAt || null,
        assignedBy: doc?.assignedBy?.userName || "",
      };
    });
    return successResponse(res, "Users fetched", data);
  } catch (err) {
    console.error("listUsers:", err);
    return errorResponse(res, "Server error", null, 500);
  }
};

// GET /admin/user-access/user/:userId
exports.getUserAccess = async (req, res) => {
  try {
    const { userId } = req.params;
    if (!isValidId(userId)) return errorResponse(res, "Invalid userId", null, 400);
    const user = await User.findById(userId, "userName userType userPhone").lean();
    if (!user) return errorResponse(res, "User not found", null, 404);
    const doc = await UserPermission.findOne({ userId }).lean();
    return successResponse(res, "Access fetched", {
      user,
      isCustom: !!doc,
      permissions: doc ? expand(doc.permissions) : defaultsFor(user.userType),
      defaults: defaultsFor(user.userType),
      updatedAt: doc?.updatedAt || null,
      assignedBy: doc?.assignedBy?.userName || "",
    });
  } catch (err) {
    console.error("getUserAccess:", err);
    return errorResponse(res, "Server error", null, 500);
  }
};

// POST /admin/user-access/save { userId, permissions: [keys] }
exports.saveUserAccess = async (req, res) => {
  try {
    const { userId, permissions } = req.body || {};
    if (!isValidId(userId)) return errorResponse(res, "Invalid userId", null, 400);
    if (!Array.isArray(permissions)) return errorResponse(res, "permissions must be an array", null, 400);
    const unknown = permissions.filter((k) => !ALL_KEYS.includes(k));
    if (unknown.length) return errorResponse(res, `Unknown permissions: ${unknown.join(", ")}`, null, 400);

    const user = await User.findById(userId, "userName userType").lean();
    if (!user) return errorResponse(res, "User not found", null, 404);
    const denied = canManageTarget(req.user, user);
    if (denied) return errorResponse(res, denied, null, 403);

    const previous = await getEffectivePermissions(userId, user.userType);
    const updated = expand(permissions);
    const now = nowIST();
    await UserPermission.findOneAndUpdate(
      { userId },
      {
        $set: {
          userType: user.userType,
          permissions: updated,
          assignedBy: { userId: req.user.userId, userName: req.user.userName || "" },
          updatedAt: now,
        },
        $setOnInsert: { createdAt: now },
      },
      { upsert: true },
    );
    await UserAccessHistory.create({
      userId,
      action: "save",
      previousPermissions: previous,
      updatedPermissions: updated,
      modifiedBy: { userId: req.user.userId, userName: req.user.userName || "", userType: req.user.userType },
      modifiedAt: now,
    });
    return successResponse(res, `Access saved for ${user.userName}`, { userId, permissions: updated, isCustom: true });
  } catch (err) {
    console.error("saveUserAccess:", err);
    return errorResponse(res, "Server error", null, 500);
  }
};

// POST /admin/user-access/reset { userId } — remove custom access → login-type defaults
exports.resetUserAccess = async (req, res) => {
  try {
    const { userId } = req.body || {};
    if (!isValidId(userId)) return errorResponse(res, "Invalid userId", null, 400);
    const user = await User.findById(userId, "userName userType").lean();
    if (!user) return errorResponse(res, "User not found", null, 404);
    const denied = canManageTarget(req.user, user);
    if (denied) return errorResponse(res, denied, null, 403);

    const previous = await getEffectivePermissions(userId, user.userType);
    await UserPermission.deleteOne({ userId });
    const defaults = defaultsFor(user.userType);
    await UserAccessHistory.create({
      userId,
      action: "reset",
      previousPermissions: previous,
      updatedPermissions: defaults,
      modifiedBy: { userId: req.user.userId, userName: req.user.userName || "", userType: req.user.userType },
      modifiedAt: nowIST(),
    });
    return successResponse(res, `Access reset to ${USER_TYPE_LABELS[user.userType] || "login"} defaults`, {
      userId,
      permissions: defaults,
      isCustom: false,
    });
  } catch (err) {
    console.error("resetUserAccess:", err);
    return errorResponse(res, "Server error", null, 500);
  }
};

// GET /admin/user-access/history/:userId
exports.getUserAccessHistory = async (req, res) => {
  try {
    const { userId } = req.params;
    if (!isValidId(userId)) return errorResponse(res, "Invalid userId", null, 400);
    const rows = await UserAccessHistory.find({ userId }).sort({ modifiedAt: -1 }).limit(50).lean();
    return successResponse(res, "History fetched", rows);
  } catch (err) {
    console.error("getUserAccessHistory:", err);
    return errorResponse(res, "Server error", null, 500);
  }
};
