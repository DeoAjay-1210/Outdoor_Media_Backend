// ✅ NEW — saved person names of the "Other Amount" distribution (license amount request).
// The Rental Executive picks a name from a searchable list (or adds & picks a new one)
// instead of typing it again. One entry per name (case-insensitive).
const mongoose = require("mongoose");

const LicenseDistributionNameSchema = new mongoose.Schema(
  {
    name: { type: String, trim: true, required: true },
    nameKey: { type: String, trim: true, required: true, unique: true }, // lower-case name (unique / search / sort)
    usageCount: { type: Number, default: 0 }, // times used in an amount request distribution
    lastUsedAt: { type: Date, default: null },
    createdBy: { type: String, default: "" },
    createdByUserId: { type: mongoose.Schema.Types.ObjectId, default: null },
    createdAt: { type: Date },
    updatedBy: { type: String, default: "" },
    updatedAt: { type: Date },
  },
  { versionKey: false },
);

module.exports = mongoose.model("LicenseDistributionName", LicenseDistributionNameSchema);
