// ✅ NEW — License Amount Request (Step 4–6): first license (after the application receipt)
// or renewal (from the current license). Pending (CMD) → Approved / Rejected → Licensed.
const mongoose = require("mongoose");
const { licenseFileSchema, approvalStepSchema, approvalHistorySchema, yearAmountSchema, otherAmountSchema } = require("./licenseSchemaParts");

const LicenseAmountRequestSchema = new mongoose.Schema(
  {
    requestType: { type: String, enum: ["First", "Renewal", "Existing"], required: true }, // Existing = applicationType 3 (saved as Licensed)
    licenseApplicationId: { type: mongoose.Schema.Types.ObjectId, ref: "LicenseApplication", default: null, index: true },
    licenseId: { type: mongoose.Schema.Types.ObjectId, ref: "LicenseMaster", default: null }, // renewal: license being renewed
    mediaId: { type: mongoose.Schema.Types.ObjectId, ref: "MediaOnboarding", required: true, index: true },
    mediaDetailId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    mediaCode: { type: String, trim: true, default: "" },
    mediaName: { type: String, trim: true, default: "" },
    city: { type: String, trim: true, default: "" },

    financialYearAmounts: { type: [yearAmountSchema], default: [] }, // sorted by year
    licenseAmount: { type: Number, default: 0 },
    otherAmounts: { type: [otherAmountSchema], default: [] },
    otherAmount: { type: Number, default: 0 },
    flagAmountEnabled: { type: Number, enum: [0, 1], default: 0 },
    flagAmount: { type: Number, default: 0 },
    flagAmountPDF: { type: licenseFileSchema, default: null }, // uploaded at license issue (Step 6)
    totalAmount: { type: Number, default: 0 },

    status: { type: String, enum: ["Pending", "Approved", "Rejected", "Licensed"], default: "Pending", index: true },
    approvalSteps: { type: [approvalStepSchema], default: [] },
    approvalHistory: { type: [approvalHistorySchema], default: [] },
    cmdApprovedAt: { type: Date, default: null },
    rejectReason: { type: String, default: "" },
    rejectedAt: { type: Date, default: null },
    lastRejectReason: { type: String, default: "" },
    resubmitCount: { type: Number, default: 0 },

    issuedLicenseId: { type: mongoose.Schema.Types.ObjectId, default: null },
    issuedLicenseNumber: { type: String, trim: true, default: "" },
    issuedBy: { type: String, default: "" },
    licensedAt: { type: Date, default: null },

    remark: { type: String, trim: true, default: "" },
    requestedBy: { type: String, default: "" },
    requestedByUserId: { type: mongoose.Schema.Types.ObjectId, default: null },
    requestedAt: { type: Date },
    updatedBy: { type: String, default: "" },
    updatedAt: { type: Date },
  },
  { versionKey: false },
);

module.exports = mongoose.model("LicenseAmountRequest", LicenseAmountRequestSchema);
