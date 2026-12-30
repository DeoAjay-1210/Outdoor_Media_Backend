// ✅ NEW — License Application (Step 1–3): one per media face.
// type 1: Pending (CMD) → Approved / Rejected → Receipt Uploaded; type 2: Saved; type 3: Existing.
// Next licenses = renewal (LicenseAmountRequest).
// ✅ NEW — type 4 Renewal Application: a later application for a face that already has a license
// (licenseId), with the same CMD approval → receipt → amount → issue as type 1. A face can now
// have several applications (one per license cycle), so mediaDetailId is no longer unique.
const mongoose = require("mongoose");
const { licenseFileSchema, hoardingBoundarySchema, approvalStepSchema, approvalHistorySchema } = require("./licenseSchemaParts");

const LicenseApplicationSchema = new mongoose.Schema(
  {
    mediaId: { type: mongoose.Schema.Types.ObjectId, ref: "MediaOnboarding", required: true, index: true },
    mediaDetailId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true }, // ✅ CHANGED — was unique (type 4 renewals)
    licenseId: { type: mongoose.Schema.Types.ObjectId, ref: "LicenseMaster", default: null, index: true }, // ✅ NEW — type 4: license being renewed
    cycle: { type: Number, default: 1 }, // ✅ NEW — license cycle of this application (1 = first; type 4 = renewalCount + 2)
    mediaCode: { type: String, trim: true, default: "" },
    mediaName: { type: String, trim: true, default: "" },
    city: { type: String, trim: true, default: "" },
    // ✅ NEW — "Chennai" keeps the GCC flow with RM/CMD approvals; "Other" = every other city
    // (no application approval, acknowledgement instead of application no./property id, demand-based amounts)
    cityFlow: { type: String, enum: ["Chennai", "Other"], default: "Chennai", index: true },
    hasElectrical: { type: Boolean, default: false }, // ✅ NEW — site has electrical connection
    // ✅ NEW — Chennai: how the application fee will be paid (DD → beneficiary name in the CMD mail)
    applicationPaymentType: { type: String, enum: ["Online", "DD", ""], default: "" },
    applicationDdBeneficiaryName: { type: String, trim: true, default: "" },

    applicationNumber: { type: String, trim: true, default: "" },
    applicationAmount: { type: Number, default: 0 },
    applicationType: { type: Number, enum: [1, 2, 3, 4], default: 1 }, // 1 New / 2 Renewal (no application approval) / 3 Existing (no approval) / ✅ 4 Renewal Application (with approval)
    propertyId: { type: String, trim: true, default: "" },
    lightingType: { type: String, trim: true, default: "" },
    length: { type: Number, default: 0 },
    breadth: { type: Number, default: 0 },
    width: { type: Number, default: 0 },
    totalSqFt: { type: Number, default: 0 }, // length × breadth
    propertyOwners: { type: [new mongoose.Schema({ name: { type: String, trim: true, default: "" } }, { _id: false })], default: [] },
    noOfYears: { type: Number, enum: [1, 2, 3], default: 1 },
    hoardingBoundary: { type: hoardingBoundarySchema, default: () => ({}) }, // ✅ NEW — zone / ward / area / location / street
    documents: {
      noObjectionPDF: { type: licenseFileSchema, default: null },
      electricalStabilityPDF: { type: licenseFileSchema, default: null },
      topoSketchPDF: { type: licenseFileSchema, default: null },
      siteStabilityPDF: { type: licenseFileSchema, default: null },
      hoardingPlanPDF: { type: licenseFileSchema, default: null },
      settledDuesPropertyTaxPDF: { type: licenseFileSchema, default: null },
      pattaPDF: { type: licenseFileSchema, default: null },
      applicationAckPDF: { type: licenseFileSchema, default: null }, // ✅ NEW — non-Chennai: application acknowledgement (image / PDF)
    },
    // ✅ NEW — non-Chennai: Approved / Cancelled decision of the local body (cancel → remark or letter)
    cityDecision: {
      type: new mongoose.Schema(
        {
          status: { type: String, enum: ["", "Approved", "Cancelled"], default: "" },
          remark: { type: String, trim: true, default: "" },
          letter: { type: licenseFileSchema, default: null },
          by: { type: String, default: "" },
          at: { type: Date, default: null },
        },
        { _id: false },
      ),
      default: () => ({}),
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
          // ✅ NEW — how the application fee was paid: Online → onlineReceiptPDF; DD → ddPDF ("" = older receipts)
          paymentType: { type: String, enum: ["Online", "DD", ""], default: "" },
          onlineReceiptPDF: { type: licenseFileSchema, default: null },
          ddPDF: { type: licenseFileSchema, default: null },
          urnNumber: { type: String, trim: true, default: "" }, // ✅ NEW — URN Number for DD payments
          beneficiaryName: { type: String, trim: true, default: "" }, // ✅ NEW — DD beneficiary
          receiptNumber: { type: String, trim: true, default: "" },
          receiptDate: { type: Date, default: null },
          receiptPDF: { type: licenseFileSchema, default: null }, // application receipt PDF
          remark: { type: String, trim: true, default: "" },
          uploadedBy: { type: String, default: "" },
          uploadedByUserId: { type: mongoose.Schema.Types.ObjectId, default: null },
          uploadedAt: { type: Date, default: null },
        },
        { _id: false },
      ),
      default: null,
    },

    // ✅ NEW — Application Status (Not Uploaded → Zone / Police / Committee / Cancelled): set to
    // "Not Uploaded" when the receipt is saved (type 1 / 4) or the renewal is saved (type 2);
    // "" = not reached yet. Every change (with the user-entered date & time) is in the history.
    applicationStatus: { type: String, enum: ["", "Not Uploaded", "Zone", "Police", "Committee", "Cancelled", "Licensed", "Approved"] /* ✅ + Licensed (system); ✅ + Approved (other cities) */, default: "", index: true },
    // ✅ NEW — Chennai: decision on the current stage (Zone / Police / Committee); the next stage
    // can be picked only after "Approved". Cancelled → applicationStatus "Cancelled".
    applicationStatusDecision: { type: String, enum: ["", "Approved"], default: "" },
    applicationStatusAt: { type: Date, default: null }, // date & time entered for the current status
    applicationStatusBy: { type: String, default: "" },
    applicationStatusHistory: {
      type: [
        new mongoose.Schema(
          {
            status: { type: String, default: "" },
            previousStatus: { type: String, default: "" },
            statusAt: { type: Date, default: null }, // date & time entered by the user
            remark: { type: String, trim: true, default: "" },
            decision: { type: String, default: "" }, // ✅ NEW — "" (stage changed) / Approved / Cancelled
            letter: { type: licenseFileSchema, default: null }, // ✅ NEW — cancel letter (image / PDF)
            by: { type: String, default: "" },
            byUserId: { type: mongoose.Schema.Types.ObjectId, default: null },
            at: { type: Date, default: null }, // saved at
          },
          { _id: false },
        ),
      ],
      default: [],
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
