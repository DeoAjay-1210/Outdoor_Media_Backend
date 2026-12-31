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
    flagPaymentType: { type: String, enum: ["Online", "DD", ""], default: "" }, // ✅ NEW
    flagDdPDF: { type: licenseFileSchema, default: null }, // ✅ NEW — flag paid by DD (license issue)
    // ✅ NEW — GST (CGST + SGST 18% of licenseAmount), LWF, application fee (other cities: from the demand)
    gstEnabled: { type: Number, enum: [0, 1], default: 0 },
    gstAmount: { type: Number, default: 0 },
    gstManualAmount: { type: Number, default: 0 }, // user-entered GST (0 = auto 18%)
    lwfAmount: { type: Number, default: 0 },
    applicationFeeAmount: { type: Number, default: 0 },
    // ✅ NEW — other cities, new license: the local body's demand notice + the amounts read from it
    demandPDF: { type: licenseFileSchema, default: null },
    demandExtracted: { type: mongoose.Schema.Types.Mixed, default: null },
    // ✅ NEW — how the license amount will be paid; DD → beneficiary of each DD
    paymentType: { type: String, enum: ["Online", "DD", ""], default: "" },
    ddBeneficiaries: {
      type: new mongoose.Schema(
        {
          applicationFee: { type: String, trim: true, default: "" }, // other cities, new license only
          licenseLwf: { type: String, trim: true, default: "" }, // financial year amount + LWF
          gst: { type: String, trim: true, default: "" },
          flag: { type: String, trim: true, default: "" }, // ✅ NEW — flag amount DD
        },
        { _id: false },
      ),
      default: () => ({}),
    },
    // ✅ NEW — final license step, saved one part at a time before the license PDF:
    // DD PDFs + URN of each DD, then the DD acknowledgement
    issueDocs: {
      type: new mongoose.Schema(
        {
          ddPDF: { type: licenseFileSchema, default: null }, // financial year + LWF
          gstDdPDF: { type: licenseFileSchema, default: null },
          appFeeDdPDF: { type: licenseFileSchema, default: null },
          // ✅ NEW — DDs uploaded as one PDF: the file (stored once) + which DDs it holds
          // (licenseLwf / gst / applicationFee); those DDs' own fields point to the same file
          combinedDdPDF: { type: licenseFileSchema, default: null },
          combinedDds: { type: [String], default: [] },
          urns: {
            type: new mongoose.Schema(
              {
                licenseLwf: { type: String, trim: true, default: "" },
                gst: { type: String, trim: true, default: "" },
                applicationFee: { type: String, trim: true, default: "" },
              },
              { _id: false },
            ),
            default: () => ({}),
          },
          ddSavedAt: { type: Date, default: null },
          ddAcknowledgementPDF: { type: licenseFileSchema, default: null },
          ackSavedAt: { type: Date, default: null },
        },
        { _id: false },
      ),
      default: null,
    },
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
