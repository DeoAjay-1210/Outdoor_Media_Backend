// ✅ NEW — module permissions (User Access Management).
// Resolution order for a user's effective access:
//   1. UserPermission  (per-user override, set by CMD / Admin)
//   2. RolePermission  (login-type access, set by CMD / Admin)
//   3. code defaults   (utils/permissions.js DEFAULTS_BY_TYPE)
const mongoose = require("mongoose");
const { nowIST } = require("../../../utils/updatedAt");

const actorSchema = {
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "Users" },
  userName: { type: String, default: "" },
};

const userPermissionSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "Users", required: true, unique: true },
    userType: { type: Number, required: true },
    // permission keys, e.g. ["media", "rental", "rental.newBill"]
    permissions: { type: [String], default: [] },
    assignedBy: actorSchema,
    createdAt: { type: Date, default: nowIST },
    updatedAt: { type: Date, default: nowIST },
  },
  { timestamps: false },
);

// ✅ NEW — one document per login type (overrides the code defaults).
const rolePermissionSchema = new mongoose.Schema(
  {
    userType: { type: Number, required: true, unique: true },
    permissions: { type: [String], default: [] },
    assignedBy: actorSchema,
    createdAt: { type: Date, default: nowIST },
    updatedAt: { type: Date, default: nowIST },
  },
  { timestamps: false },
);

const userAccessHistorySchema = new mongoose.Schema(
  {
    // "user" → per-user change (userId set); "role" → login-type change (userType set)
    scope: { type: String, enum: ["user", "role"], default: "user", index: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "Users", index: true },
    userType: { type: Number, index: true },
    action: { type: String, enum: ["save", "reset"], default: "save" },
    previousPermissions: { type: [String], default: [] },
    updatedPermissions: { type: [String], default: [] },
    note: { type: String, default: "" },
    modifiedBy: {
      ...actorSchema,
      userType: { type: Number },
    },
    modifiedAt: { type: Date, default: nowIST },
  },
  { timestamps: false },
);

module.exports = {
  UserPermission: mongoose.model("UserPermissions", userPermissionSchema),
  RolePermission: mongoose.model("RolePermissions", rolePermissionSchema),
  UserAccessHistory: mongoose.model("UserAccessHistory", userAccessHistorySchema),
};
