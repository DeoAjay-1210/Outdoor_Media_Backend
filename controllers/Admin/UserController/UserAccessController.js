// ✅ NEW — User Access Management (CMD / Admin assign module permissions)
//   • Login-type access  → RolePermission (applies to every user of that login type)
//   • User access        → UserPermission (override for one user)
// Visibility: CMD manages everyone except CMD / Admin; Admin manages everyone except Admin.
const mongoose = require("mongoose");
const User = require("../../../models/Admin/UserSchema/UserSchema");
const {
  UserPermission,
  RolePermission,
  UserAccessHistory,
} = require("../../../models/Admin/UserSchema/UserPermissionSchema");
const { successResponse, errorResponse } = require("../../../utils/response");
const { nowIST } = require("../../../utils/updatedAt");
const {
  MODULES,
  USER_TYPE_LABELS,
  ALL_KEYS,
  ACCESS_MANAGER_TYPES,
  expand,
  defaultsFor,
  manageableTypes,
} = require("../../../utils/permissions");
const { getEffectivePermissions, getRolePermissions } = require("../../../middleware/permissionMiddleware");

const isValidId = (id) => mongoose.Types.ObjectId.isValid(String(id || ""));
const actorOf = (req) => ({ userId: req.user.userId, userName: req.user.userName || "" });
const historyActor = (req) => ({ ...actorOf(req), userType: req.user.userType });

function validateKeys(permissions) {
  if (!Array.isArray(permissions)) return "permissions must be an array";
  const unknown = permissions.filter((k) => !ALL_KEYS.includes(k));
  return unknown.length ? `Unknown permissions: ${unknown.join(", ")}` : null;
}

function canManageType(actor, userType) {
  if (!manageableTypes(actor.userType).includes(Number(userType))) {
    return `You cannot manage ${USER_TYPE_LABELS[userType] || "this"} login access`;
  }
  return null;
}

// Nobody changes their own access; target's login type must be manageable by the actor.
function canManageTarget(actor, target) {
  if (String(actor.userId) === String(target._id)) return "You cannot change your own access";
  return canManageType(actor, target.userType);
}

/** Login-type access map { [userType]: { permissions, isCustom, updatedAt, assignedBy } } */
async function roleAccessMap(types) {
  const docs = await RolePermission.find({ userType: { $in: types } }).lean();
  const byType = new Map(docs.map((d) => [Number(d.userType), d]));
  const out = {};
  for (const t of types) {
    const doc = byType.get(t);
    out[t] = {
      permissions: doc ? expand(doc.permissions) : defaultsFor(t),
      isCustom: !!doc,
      updatedAt: doc?.updatedAt || null,
      assignedBy: doc?.assignedBy?.userName || "",
    };
  }
  return out;
}

// GET /admin/my-permissions — the logged-in user's effective permissions
exports.getMyPermissions = async (req, res) => {
  try {
    const permissions = await getEffectivePermissions(req.user.userId, req.user.userType);
    return successResponse(res, "Permissions fetched", {
      userId: req.user.userId,
      userType: req.user.userType,
      permissions,
      canManageAccess: ACCESS_MANAGER_TYPES.includes(Number(req.user.userType)),
    });
  } catch (err) {
    console.error("getMyPermissions:", err);
    return errorResponse(res, "Server error", null, 500);
  }
};

// GET /admin/user-access/modules — catalogue + manageable login types (with counts & access)
exports.getModules = async (req, res) => {
  try {
    const types = manageableTypes(req.user.userType);
    const [roles, userCounts, customCounts] = await Promise.all([
      roleAccessMap(types),
      User.aggregate([
        { $match: { userType: { $in: types }, _id: { $ne: new mongoose.Types.ObjectId(String(req.user.userId)) } } },
        { $group: { _id: "$userType", count: { $sum: 1 } } },
      ]),
      UserPermission.aggregate([
        { $match: { userType: { $in: types } } },
        { $group: { _id: "$userType", count: { $sum: 1 } } },
      ]),
    ]);
    const uc = new Map(userCounts.map((r) => [Number(r._id), r.count]));
    const cc = new Map(customCounts.map((r) => [Number(r._id), r.count]));
    return successResponse(res, "Modules fetched", {
      modules: MODULES,
      loginTypes: types.map((t) => ({
        userType: t,
        label: USER_TYPE_LABELS[t],
        userCount: uc.get(t) || 0,
        customCount: cc.get(t) || 0,
        ...roles[t],
      })),
    });
  } catch (err) {
    console.error("getModules:", err);
    return errorResponse(res, "Server error", null, 500);
  }
};

// GET /admin/user-access/users[?userType=1] — employees (all manageable login types when omitted)
exports.listUsers = async (req, res) => {
  try {
    const allowed = manageableTypes(req.user.userType);
    const qType = req.query.userType ? Number(req.query.userType) : null;
    if (qType && !allowed.includes(qType)) return successResponse(res, "Users fetched", []);
    const types = qType ? [qType] : allowed;

    const users = await User.find(
      { userType: { $in: types }, _id: { $ne: req.user.userId } },
      "userName userPhone userEmail userType lastLogin",
    )
      .sort({ userName: 1 })
      .lean();
    const [docs, roles] = await Promise.all([
      UserPermission.find({ userId: { $in: users.map((u) => u._id) } }).lean(),
      roleAccessMap(types),
    ]);
    const byUser = new Map(docs.map((d) => [String(d.userId), d]));
    const data = users.map((u) => {
      const doc = byUser.get(String(u._id));
      const role = roles[u.userType] || { permissions: defaultsFor(u.userType) };
      return {
        ...u,
        userTypeLabel: USER_TYPE_LABELS[u.userType] || "",
        isCustom: !!doc,
        source: doc ? "user" : "role", // user override, else follows login-type access
        permissions: doc ? expand(doc.permissions) : role.permissions,
        roleAccess: role.permissions,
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
    const denied = canManageType(req.user, user.userType);
    if (denied) return errorResponse(res, denied, null, 403);
    const [doc, roleAccess] = await Promise.all([
      UserPermission.findOne({ userId }).lean(),
      getRolePermissions(user.userType),
    ]);
    return successResponse(res, "Access fetched", {
      user,
      isCustom: !!doc,
      permissions: doc ? expand(doc.permissions) : roleAccess,
      roleAccess,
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
    const bad = validateKeys(permissions);
    if (bad) return errorResponse(res, bad, null, 400);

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
        $set: { userType: user.userType, permissions: updated, assignedBy: actorOf(req), updatedAt: now },
        $setOnInsert: { createdAt: now },
      },
      { upsert: true },
    );
    await UserAccessHistory.create({
      scope: "user",
      userId,
      userType: user.userType,
      action: "save",
      previousPermissions: previous,
      updatedPermissions: updated,
      modifiedBy: historyActor(req),
      modifiedAt: now,
    });
    return successResponse(res, `Access saved for ${user.userName}`, { userId, permissions: updated, isCustom: true });
  } catch (err) {
    console.error("saveUserAccess:", err);
    return errorResponse(res, "Server error", null, 500);
  }
};

// POST /admin/user-access/reset { userId } — remove user override → follows login-type access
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
    const roleAccess = await getRolePermissions(user.userType);
    await UserAccessHistory.create({
      scope: "user",
      userId,
      userType: user.userType,
      action: "reset",
      previousPermissions: previous,
      updatedPermissions: roleAccess,
      modifiedBy: historyActor(req),
      modifiedAt: nowIST(),
    });
    return successResponse(res, `${user.userName} now follows ${USER_TYPE_LABELS[user.userType] || "login"} access`, {
      userId,
      permissions: roleAccess,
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
    const user = await User.findById(userId, "userType").lean();
    if (!user) return errorResponse(res, "User not found", null, 404);
    const denied = canManageType(req.user, user.userType);
    if (denied) return errorResponse(res, denied, null, 403);
    const rows = await UserAccessHistory.find({ userId, scope: { $ne: "role" } })
      .sort({ modifiedAt: -1 })
      .limit(50)
      .lean();
    return successResponse(res, "History fetched", rows);
  } catch (err) {
    console.error("getUserAccessHistory:", err);
    return errorResponse(res, "Server error", null, 500);
  }
};

// ─────────────── Login-type (role) access ───────────────

// GET /admin/user-access/role/:userType
exports.getRoleAccess = async (req, res) => {
  try {
    const userType = Number(req.params.userType);
    const denied = canManageType(req.user, userType);
    if (denied) return errorResponse(res, denied, null, 403);
    const roles = await roleAccessMap([userType]);
    return successResponse(res, "Login access fetched", {
      userType,
      label: USER_TYPE_LABELS[userType],
      defaults: defaultsFor(userType),
      ...roles[userType],
    });
  } catch (err) {
    console.error("getRoleAccess:", err);
    return errorResponse(res, "Server error", null, 500);
  }
};

// POST /admin/user-access/role/save { userType, permissions, resetUsers? }
//   resetUsers = true → also remove every user override of this login type
exports.saveRoleAccess = async (req, res) => {
  try {
    const { permissions, resetUsers } = req.body || {};
    const userType = Number(req.body?.userType);
    const denied = canManageType(req.user, userType);
    if (denied) return errorResponse(res, denied, null, 403);
    const bad = validateKeys(permissions);
    if (bad) return errorResponse(res, bad, null, 400);

    const previous = await getRolePermissions(userType);
    const updated = expand(permissions);
    const now = nowIST();
    await RolePermission.findOneAndUpdate(
      { userType },
      { $set: { permissions: updated, assignedBy: actorOf(req), updatedAt: now }, $setOnInsert: { createdAt: now } },
      { upsert: true },
    );

    let cleared = 0;
    if (resetUsers === true) {
      // never touch the actor's own override
      const ids = (await User.find({ userType, _id: { $ne: req.user.userId } }, "_id").lean()).map((u) => u._id);
      cleared = (await UserPermission.deleteMany({ userId: { $in: ids } })).deletedCount || 0;
    }

    await UserAccessHistory.create({
      scope: "role",
      userType,
      action: "save",
      previousPermissions: previous,
      updatedPermissions: updated,
      note: cleared ? `${cleared} user override(s) removed` : "",
      modifiedBy: historyActor(req),
      modifiedAt: now,
    });
    const label = USER_TYPE_LABELS[userType] || "Login";
    return successResponse(
      res,
      `${label} access saved${cleared ? ` • ${cleared} user override(s) removed` : ""}`,
      { userType, permissions: updated, isCustom: true, clearedUsers: cleared },
    );
  } catch (err) {
    console.error("saveRoleAccess:", err);
    return errorResponse(res, "Server error", null, 500);
  }
};

// POST /admin/user-access/role/reset { userType } — back to system defaults
exports.resetRoleAccess = async (req, res) => {
  try {
    const userType = Number(req.body?.userType);
    const denied = canManageType(req.user, userType);
    if (denied) return errorResponse(res, denied, null, 403);
    const previous = await getRolePermissions(userType);
    await RolePermission.deleteOne({ userType });
    const defaults = defaultsFor(userType);
    await UserAccessHistory.create({
      scope: "role",
      userType,
      action: "reset",
      previousPermissions: previous,
      updatedPermissions: defaults,
      modifiedBy: historyActor(req),
      modifiedAt: nowIST(),
    });
    return successResponse(res, `${USER_TYPE_LABELS[userType] || "Login"} access reset to system defaults`, {
      userType,
      permissions: defaults,
      isCustom: false,
    });
  } catch (err) {
    console.error("resetRoleAccess:", err);
    return errorResponse(res, "Server error", null, 500);
  }
};

// GET /admin/user-access/role-history/:userType
exports.getRoleAccessHistory = async (req, res) => {
  try {
    const userType = Number(req.params.userType);
    const denied = canManageType(req.user, userType);
    if (denied) return errorResponse(res, denied, null, 403);
    const rows = await UserAccessHistory.find({ scope: "role", userType })
      .sort({ modifiedAt: -1 })
      .limit(50)
      .lean();
    return successResponse(res, "History fetched", rows);
  } catch (err) {
    console.error("getRoleAccessHistory:", err);
    return errorResponse(res, "Server error", null, 500);
  }
};
