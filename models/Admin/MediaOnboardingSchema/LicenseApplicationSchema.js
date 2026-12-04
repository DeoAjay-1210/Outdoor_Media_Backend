// ✅ NEW — License Application (Step 1–3): one per media face.
// type 1: Pending (CMD) → Approved / Rejected → Receipt Uploaded; type 2: Saved; type 3: Existing.
// Next licenses = renewal (LicenseAmountRequest).
const mongoose = require("mongoose");
const { licenseFileSchema, approvalStepSchema, approvalHistorySchema } = require("./licenseSchemaParts");

const LicenseApplicationSchema = new mongoose.Schema(
  {
    mediaId: { type: mongoose.Schema.Types.ObjectId, ref: "MediaOnboarding", required: true, index: true },
    mediaDetailId: { type: mongoose.Schema.Types.ObjectId, required: true, unique: true },
    mediaCode: { type: String, trim: true, default: "" },
    mediaName: { type: String, trim: true, default: "" },
    city: { type: String, trim: true, default: "" },

    applicationNumber: { type: String, trim: true, default: "" },
    applicationAmount: { type: Number, default: 0 },
    applicationType: { type: Number, enum: [1, 2, 3], default: 1 }, // 1 New / 2 Renewal (no application approval) / 3 Existing (no approval)
    propertyId: { type: String, trim: true, default: "" },
    lightingType: { type: String, trim: true, default: "" },
    length: { type: Number, default: 0 },
    breadth: { type: Number, default: 0 },
    width: { type: Number, default: 0 },
    totalSqFt: { type: Number, default: 0 }, // length × breadth
    propertyOwners: { type: [new mongoose.Schema({ name: { type: String, trim: true, default: "" } }, { _id: false })], default: [] },
    noOfYears: { type: Number, enum: [1, 2, 3], default: 1 },
    documents: {
      noObjectionPDF: { type: licenseFileSchema, default: null },
      electricalStabilityPDF: { type: licenseFileSchema, default: null },
      topoSketchPDF: { type: licenseFileSchema, default: null },
      siteStabilityPDF: { type: licenseFileSchema, default: null },
      hoardingPlanPDF: { type: licenseFileSchema, default: null },
    },

    status: { type: String, enum: ["Pending", "Approved", "Rejected", "Receipt Uploaded", "Saved", "Existing"], default: "Pending", index: true }, // Saved = type 2, Existing = type 3
    approvalSteps: { type: [approvalStepSchema], default: [] },
    approvalHistory: { type: [approvalHistorySchema], default: [] },
    cmdApprovedAt: { type: Date, default: null },
    rejectReason: { type: String, default: "" },
    rejectedAt: { type: Date, default: null },
    lastRejectReason: { type: String, default: "" },
    resubmitCount: { type: Number, default: 0 },

    receipt: {
      type: new mongoose.Schema(
        {
          receiptNumber: { type: String, trim: true, default: "" },
          receiptDate: { type: Date, default: null },
          receiptPDF: { type: licenseFileSchema, default: null },
          remark: { type: String, trim: true, default: "" },
          uploadedBy: { type: String, default: "" },
          uploadedByUserId: { type: mongoose.Schema.Types.ObjectId, default: null },
          uploadedAt: { type: Date, default: null },
        },
        { _id: false },
      ),
      default: null,
    },

    remark: { type: String, trim: true, default: "" },
    createdBy: { type: String, default: "" },
    createdByUserId: { type: mongoose.Schema.Types.ObjectId, default: null },
    createdAt: { type: Date },
    updatedBy: { type: String, default: "" },
    updatedAt: { type: Date },
  },
  { versionKey: false },
);

module.exports = mongoose.model("LicenseApplication", LicenseApplicationSchema);
