// ✅ NEW — sub-schemas shared by the license flow models
// (LicenseApplication / LicenseAmountRequest / LicenseMaster)
const mongoose = require("mongoose");

const licenseFileSchema = new mongoose.Schema(
  {
    originalName: { type: String, default: null },
    fileName: { type: String, default: null },
    filePath: { type: String, default: null },
    mimeType: { type: String, default: null },
    size: { type: Number, default: null },
    fileType: { type: String, default: null },
    uploadedAt: { type: Date, default: null },
  },
  { _id: false },
);

// approval step: role 7 (License & EB Executive, ✅ CHANGED — "Created" on submit; old records "Approved") → role 3 (CMD)
const approvalStepSchema = new mongoose.Schema(
  {
    role: { type: Number, required: true },
    roleName: { type: String, default: "" },
    status: { type: String, enum: ["Pending", "Created", "Approved", "Rejected", "Skipped"], default: "Pending" }, // ✅ CHANGED — + Created; ✅ + Skipped (Rental Manager step when the CMD decided first)
    by: { type: String, default: "" },
    byUserId: { type: mongoose.Schema.Types.ObjectId, default: null },
    at: { type: Date, default: null },
    remark: { type: String, default: "" },
  },
  { _id: false },
);

// action 1 Approved / 2 Rejected / 3 Resubmitted / 4 Edited
const approvalHistorySchema = new mongoose.Schema(
  {
    action: { type: Number, enum: [1, 2, 3, 4], required: true },
    actionLabel: { type: String, default: "" },
    role: { type: Number, default: null },
    by: { type: String, default: "" },
    byUserId: { type: mongoose.Schema.Types.ObjectId, default: null },
    at: { type: Date, default: null },
    remark: { type: String, default: "" },
    changedFields: { type: [String], default: undefined },
  },
  { _id: false },
);

const yearAmountSchema = new mongoose.Schema(
  {
    year: { type: String, required: true }, // "2026-2027"
    amount: { type: Number, default: 0 },
  },
  { _id: false },
);

const otherAmountSchema = new mongoose.Schema(
  {
    name: { type: String, trim: true, default: "" },
    phoneNumber: { type: String, trim: true, default: "" },
    amount: { type: Number, default: 0 }, // total amount of the entry
    percentage: { type: Number, default: 0 }, // ✅ NEW — person's own share (% of amount)
    personAmount: { type: Number, default: 0 }, // ✅ NEW — person's own share (₹)
    distribution: {
      type: [
        new mongoose.Schema(
          {
            name: { type: String, trim: true, default: "" },
            percentage: { type: Number, default: 0 }, // ✅ NEW — % of the person's amount (0 = entered as amount)
            amount: { type: Number, default: 0 },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    // ✅ NEW — Other Amount fields mode the entry was saved with (env LICENSE_OTHER_AMOUNT_MODE):
    // 1 person share + distribution % / amount, 2 distribution % / amount, 3 distribution names only
    mode: { type: Number, enum: [1, 2, 3], default: 1 },
  },
  { _id: false },
);

// ✅ NEW — Hoarding Boundary Details (Site & App Details step)
const hoardingBoundarySchema = new mongoose.Schema(
  {
    zone: { type: String, trim: true, default: "" },
    zoneCode: { type: String, trim: true, default: "" },
    ward: { type: String, trim: true, default: "" },
    wardCode: { type: String, trim: true, default: "" },
    area: { type: String, trim: true, default: "" },
    areaCode: { type: String, trim: true, default: "" },
    location: { type: String, trim: true, default: "" },
    localityId: { type: String, trim: true, default: "" },
    street: { type: String, trim: true, default: "" },
    roadId: { type: String, trim: true, default: "" },
    streetLocation: { type: String, trim: true, default: "" },
    panchayat: { type: String, trim: true, default: "" }, // ✅ NEW — non-Chennai cities (free text)
  },
  { _id: false },
);

module.exports = { licenseFileSchema, hoardingBoundarySchema, approvalStepSchema, approvalHistorySchema, yearAmountSchema, otherAmountSchema };
