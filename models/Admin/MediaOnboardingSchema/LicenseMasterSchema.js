const mongoose = require("mongoose");
const { licenseFileSchema, hoardingBoundarySchema, yearAmountSchema, otherAmountSchema } = require("./licenseSchemaParts");

// ─────────────────────────────────────────────────────────────
// ✅ CHANGED — License Master: the current license of a media face (one per
// mediaDetailId), written only by POST /admin/license-issue (Step 6).
// A renewal moves the current license into licenseHistory.
// licenseStatus (1 Active / 2 Expiring Soon / 3 Expired) from licenseValidTill —
// set on issue, refreshed daily (utils/licenseStatusSync).
// Old records (previous license flow) stay readable; their extra fields are ignored.
// ─────────────────────────────────────────────────────────────
const licenseFields = {
  licenseApplicationId: { type: mongoose.Schema.Types.ObjectId, ref: "LicenseApplication", default: null },
  amountRequestId: { type: mongoose.Schema.Types.ObjectId, ref: "LicenseAmountRequest", default: null },
  requestType: { type: String, default: "" }, // First / Renewal

  // application snapshot
  applicationNumber: { type: String, trim: true, default: "" },
  propertyId: { type: String, trim: true, default: "" },
  lightingType: { type: String, trim: true, default: "" },
  length: { type: Number, default: 0 },
  breadth: { type: Number, default: 0 },
  width: { type: Number, default: 0 },
  totalSqFt: { type: Number, default: 0 },
  hoardingBoundary: { type: hoardingBoundarySchema, default: () => ({}) }, // ✅ NEW

  licenseNumber: { type: String, trim: true, default: "" },
  licenseDate: { type: Date, default: null }, // ✅ NEW — License Issue Date
  paymentType: { type: String, enum: ["Online", "DD", ""], default: "" },
  ddPDF: { type: licenseFileSchema, default: null },
  onlineReceiptPDF: { type: licenseFileSchema, default: null }, // ✅ NEW — paymentType Online
  // ✅ NEW — other cities, DD: ddPDF = financial year + LWF DD; + application fee DD (new only), GST DD,
  // DD acknowledgement; ddVerification = amount / DD-number checks (warnings only, never blocking)
  appFeeDdPDF: { type: licenseFileSchema, default: null },
  gstDdPDF: { type: licenseFileSchema, default: null },
  ddAcknowledgementPDF: { type: licenseFileSchema, default: null },
  ddVerification: { type: mongoose.Schema.Types.Mixed, default: null },
  urnNumber: { type: String, trim: true, default: "" }, // ✅ NEW
  beneficiaryName: { type: String, trim: true, default: "" }, // ✅ NEW
  validFrom: { type: Date, default: null },
  licenseValidTill: { type: Date, default: null },

  financialYearAmounts: { type: [yearAmountSchema], default: [] },
  licenseAmount: { type: Number, default: 0 },
  otherAmounts: { type: [otherAmountSchema], default: [] },
  otherAmount: { type: Number, default: 0 },
  flagAmountEnabled: { type: Number, enum: [0, 1], default: 0 },
  flagAmount: { type: Number, default: 0 },
  flagAmountPDF: { type: licenseFileSchema, default: null },
  flagPaymentType: { type: String, default: "" }, // ✅ NEW — Online / DD
  flagDdPDF: { type: licenseFileSchema, default: null }, // ✅ NEW
  gstEnabled: { type: Number, default: 0 }, // ✅ NEW
  gstAmount: { type: Number, default: 0 },
  lwfAmount: { type: Number, default: 0 },
  applicationFeeAmount: { type: Number, default: 0 },
  totalAmount: { type: Number, default: 0 },

  licensePDF: { type: licenseFileSchema, default: null },
  remark: { type: String, trim: true, default: "" },
  issuedBy: { type: String, default: "" },
  issuedByUserId: { type: mongoose.Schema.Types.ObjectId, default: null },
  issuedAt: { type: Date, default: null },
};

const licenseHistorySchema = new mongoose.Schema(
  {
    ...licenseFields,
    version: { type: Number, default: 1 },
    licenseStatus: { type: Number, default: null },
    movedToHistoryAt: { type: Date, default: null },
    movedToHistoryBy: { type: String, default: "" },
  },
  { _id: true, strict: false }, // old-flow licenses keep their own fields in history
);

const LicenseMasterSchema = new mongoose.Schema(
  {
    mediaId: { type: mongoose.Schema.Types.ObjectId, ref: "MediaOnboarding", required: true, index: true },
    mediaDetailId: { type: mongoose.Schema.Types.ObjectId, required: true, unique: true },
    mediaCode: { type: String, trim: true, default: "" },
    mediaName: { type: String, trim: true, default: "" },
    city: { type: String, trim: true, default: "" },

    ...licenseFields,
    licenseStatus: { type: Number, enum: [1, 2, 3, null], default: null, index: true },
    licenseStatusUpdatedAt: { type: Date, default: null },

    renewalCount: { type: Number, default: 0 },
    licenseHistory: { type: [licenseHistorySchema], default: [] },

    createdAt: { type: Date },
    updatedAt: { type: Date },
  },
  { versionKey: false },
);

module.exports = mongoose.model("LicenseMaster", LicenseMasterSchema);
