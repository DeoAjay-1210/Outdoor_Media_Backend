// ✅ NEW — per-user module permissions (User Access Management).
// One document per user. No document → login-type defaults (utils/permissions.js).
const mongoose = require("mongoose");
const { nowIST } = require("../../../utils/updatedAt");

const userPermissionSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "Users", required: true, unique: true },
    userType: { type: Number, required: true },
    // permission keys, e.g. ["media", "rental", "rental.newBill"]
    permissions: { type: [String], default: [] },
    assignedBy: {
      userId: { type: mongoose.Schema.Types.ObjectId, ref: "Users" },
      userName: { type: String, default: "" },
    },
    createdAt: { type: Date, default: nowIST },
    updatedAt: { type: Date, default: nowIST },
  },
  { timestamps: false },
);

const userAccessHistorySchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "Users", required: true, index: true },
    action: { type: String, enum: ["save", "reset"], default: "save" },
    previousPermissions: { type: [String], default: [] },
    updatedPermissions: { type: [String], default: [] },
    modifiedBy: {
      userId: { type: mongoose.Schema.Types.ObjectId, ref: "Users" },
      userName: { type: String, default: "" },
      userType: { type: Number },
    },
    modifiedAt: { type: Date, default: nowIST },
  },
  { timestamps: false },
);

module.exports = {
  UserPermission: mongoose.model("UserPermissions", userPermissionSchema),
  UserAccessHistory: mongoose.model("UserAccessHistory", userAccessHistorySchema),
};
