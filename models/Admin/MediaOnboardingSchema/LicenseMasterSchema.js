const mongoose = require("mongoose");

// ─────────────────────────────────────────────────────────────
// ✅ NEW — License Master: one license record per media face
// (mediaOnboarding.mediaDetails[]._id). Saved / listed by
//   POST /admin/license-master-save
//   POST /admin/license-master-list
// totalAmount = year1 + year2 + year3; GST (gstApplicable 1) on totalAmount only;
// grandTotal = totalAmountWithGst + applicationAmount + bribeAmount.
// ─────────────────────────────────────────────────────────────
// ✅ NEW — uploaded license PDF (same shape as agreementPDF / processFile)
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

// ✅ NEW — payment copied from the license request (ledger-save entryType "license")
const licensePaymentSchema = new mongoose.Schema(
  {
    paymentMode: { type: String, default: "" },
    utrNumber: { type: String, default: "" },
    bankRefNo: { type: String, default: "" },
    paidAmount: { type: Number, default: 0 },
    paidDate: { type: Date, default: null },
    remark: { type: String, default: "" },
    paidBy: { type: String, default: "" },
    paidAt: { type: Date, default: null },
  },
  { _id: false },
);

// ✅ NEW — license renewal history: on a save with isRenewal 1, the license as it
// was (all fields + its remark) is copied here before the new details are saved.
// Normal edits (no isRenewal) never write history.
const licenseHistorySchema = new mongoose.Schema(
  {
    version: { type: Number, required: true }, // 1 = first license, 2, 3 …
    applicationAmount: { type: Number, default: 0 },
    licenseNumber: { type: String, trim: true, default: "" },
    propertyId: { type: String, trim: true, default: "" },
    length: { type: Number, default: 0 },
    width: { type: Number, default: 0 },
    totalSqFt: { type: Number, default: 0 },
    lightingType: { type: String, trim: true, default: "" },
    licenseValidTill: { type: Date, default: null },
    licenseStatus: { type: Number, enum: [1, 2, 3, null], default: null }, // status when it was renewed
    yearAmounts: {
      year1: { type: Number, default: 0 },
      year2: { type: Number, default: 0 },
      year3: { type: Number, default: 0 },
    },
    // ✅ NEW — financial year of each amount ("2025-2026"; "" = not given)
    financialYears: {
      year1: { type: String, trim: true, default: "" },
      year2: { type: String, trim: true, default: "" },
      year3: { type: String, trim: true, default: "" },
    },
    totalAmount: { type: Number, default: 0 },
    gstApplicable: { type: Number, enum: [0, 1], default: 0 },
    gstPercentage: { type: Number, default: 0 },
    gstAmount: { type: Number, default: 0 },
    totalAmountWithGst: { type: Number, default: 0 },
    bribeAmount: { type: Number, default: 0 },
    grandTotal: { type: Number, default: 0 },
    remark: { type: String, trim: true, default: "" },
    licensePDF: { type: licenseFileSchema, default: null }, // ✅ NEW — that license's PDF
    licenseRequestId: { type: mongoose.Schema.Types.ObjectId, default: null }, // ✅ NEW — request it came from
    payment: { type: licensePaymentSchema, default: null }, // ✅ NEW — its payment
    savedBy: { type: String, trim: true, default: "" }, // last saved this license
    savedAt: { type: Date, default: null },
    movedToHistoryAt: { type: Date, default: null }, // renewal time
    movedToHistoryBy: { type: String, trim: true, default: "" },
    movedToHistoryByUserId: { type: mongoose.Schema.Types.ObjectId, default: null },
  },
  { _id: true },
);

const LicenseMasterSchema = new mongoose.Schema(
  {
    mediaId: { type: mongoose.Schema.Types.ObjectId, ref: "MediaOnboarding", required: true, index: true },
    mediaDetailId: { type: mongoose.Schema.Types.ObjectId, required: true, unique: true },
    // face snapshot (for list / search)
    mediaCode: { type: String, trim: true, default: "" },
    mediaName: { type: String, trim: true, default: "" },
    city: { type: String, trim: true, default: "" },

    applicationAmount: { type: Number, default: 0 },
    licenseNumber: { type: String, trim: true, default: "" },
    propertyId: { type: String, trim: true, default: "" },
    length: { type: Number, default: 0 },
    width: { type: Number, default: 0 },
    totalSqFt: { type: Number, default: 0 },
    lightingType: { type: String, trim: true, default: "" },
    licenseValidTill: { type: Date, default: null },
    // ✅ NEW — 1 Active / 2 Expiring Soon (≤ 30 days) / 3 Expired / null (no date);
    // set on save + refreshed daily by the cron (utils/licenseStatusSync)
    licenseStatus: { type: Number, enum: [1, 2, 3, null], default: null, index: true },
    licenseStatusUpdatedAt: { type: Date, default: null },

    yearAmounts: {
      year1: { type: Number, default: 0 },
      year2: { type: Number, default: 0 },
      year3: { type: Number, default: 0 },
    },

    // ✅ NEW — financial year of each amount ("2025-2026"; "" = not given)

    financialYears: {

      year1: { type: String, trim: true, default: "" },

      year2: { type: String, trim: true, default: "" },

      year3: { type: String, trim: true, default: "" },

    },
    totalAmount: { type: Number, default: 0 },
    gstApplicable: { type: Number, enum: [0, 1], default: 0 },
    gstPercentage: { type: Number, default: 0 },
    gstAmount: { type: Number, default: 0 },
    totalAmountWithGst: { type: Number, default: 0 },
    bribeAmount: { type: Number, default: 0 },
    grandTotal: { type: Number, default: 0 },
    remark: { type: String, trim: true, default: "" },
    // ✅ NEW — license PDF (form-data key "licensePDF"); folder Rental-OOH/licensePDF
    licensePDF: { type: licenseFileSchema, default: null },
    // ✅ NEW — license request this license came from (null = direct entry) + its payment
    licenseRequestId: { type: mongoose.Schema.Types.ObjectId, ref: "LicenseRequest", default: null },
    payment: { type: licensePaymentSchema, default: null },
    // ✅ NEW — renewal history (oldest first) + number of renewals
    licenseHistory: { type: [licenseHistorySchema], default: [] },
    renewalCount: { type: Number, default: 0 },

    createdBy: { type: String, trim: true, default: "" },
    createdByUserId: { type: mongoose.Schema.Types.ObjectId, default: null },
    updatedBy: { type: String, trim: true, default: "" },
    updatedByUserId: { type: mongoose.Schema.Types.ObjectId, default: null },
    createdAt: { type: Date },
    updatedAt: { type: Date },
  },
  { versionKey: false },
);

module.exports = mongoose.model("LicenseMaster", LicenseMasterSchema);
