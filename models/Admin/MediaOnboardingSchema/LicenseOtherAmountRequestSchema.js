// ✅ NEW — License Other Amount Request: the "Other Amounts" step between the Payment Receipt and the
// License Amount Request (New / Renewal Application / Renewal / Existing). One request per license cycle of a face.
//   Pending (CMD) → Approved / Rejected (edit & resubmit) / Withdrawn (executive switched Other Amounts off)
// After CMD approval the executive tracks which person the file is with (workStatus = one of the persons)
// with a dated history; once the License Amount Request is sent (amountRequestId set) the status is locked.
const mongoose = require("mongoose");
const { approvalStepSchema, approvalHistorySchema } = require("./licenseSchemaParts");

const personSchema = new mongoose.Schema(
  {
    name: { type: String, trim: true, required: true }, // AE, AEE, EE, ZO, RI, AC, DC, ADDITIONAL or an added person
    amount: { type: Number, default: 0 },
    isDefault: { type: Boolean, default: false }, // one of the mandatory default persons
  },
  { _id: false },
);

const workStatusSchema = new mongoose.Schema(
  {
    status: { type: String, trim: true, default: "" }, // person name
    remark: { type: String, trim: true, default: "" },
    by: { type: String, default: "" },
    byUserId: { type: mongoose.Schema.Types.ObjectId, default: null },
    at: { type: Date, default: null },
  },
  { _id: false },
);

const LicenseOtherAmountRequestSchema = new mongoose.Schema(
  {
    licenseApplicationId: { type: mongoose.Schema.Types.ObjectId, ref: "LicenseApplication", required: true, index: true },
    licenseId: { type: mongoose.Schema.Types.ObjectId, ref: "LicenseMaster", default: null },
    applicationType: { type: Number, default: 1 },
    mediaId: { type: mongoose.Schema.Types.ObjectId, ref: "MediaOnboarding", required: true, index: true },
    mediaDetailId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    mediaCode: { type: String, trim: true, default: "" },
    mediaName: { type: String, trim: true, default: "" },
    city: { type: String, trim: true, default: "" },

    // ✅ additional (extra) request: raised after the main request is CMD approved, for extra amounts.
    // Own CMD approval; the person status is tracked on the main request only.
    parentRequestId: { type: mongoose.Schema.Types.ObjectId, ref: "LicenseOtherAmountRequest", default: null, index: true },
    sequence: { type: Number, default: 0 }, // 1, 2, … for additional requests

    persons: { type: [personSchema], default: [] },
    totalAmount: { type: Number, default: 0 },

    status: { type: String, enum: ["Pending", "Approved", "Rejected", "Withdrawn"], default: "Pending", index: true },
    approvalSteps: { type: [approvalStepSchema], default: [] },
    approvalHistory: { type: [approvalHistorySchema], default: [] },
    cmdApprovedAt: { type: Date, default: null },
    rejectReason: { type: String, default: "" },
    rejectedAt: { type: Date, default: null },
    lastRejectReason: { type: String, default: "" },
    resubmitCount: { type: Number, default: 0 },

    // person-wise progress after CMD approval (dated history; workStatus = latest)
    workStatus: { type: String, trim: true, default: "", index: true },
    workStatusAt: { type: Date, default: null },
    workStatusBy: { type: String, default: "" },
    workStatusHistory: { type: [workStatusSchema], default: [] },

    // License Amount Request sent after this request → status can no longer be changed
    amountRequestId: { type: mongoose.Schema.Types.ObjectId, ref: "LicenseAmountRequest", default: null, index: true },
    lockedAt: { type: Date, default: null },

    remark: { type: String, trim: true, default: "" },
    requestedBy: { type: String, default: "" },
    requestedByUserId: { type: mongoose.Schema.Types.ObjectId, default: null },
    requestedAt: { type: Date },
    withdrawnAt: { type: Date, default: null },
    updatedBy: { type: String, default: "" },
    updatedAt: { type: Date },
  },
  { versionKey: false },
);

module.exports = mongoose.model("LicenseOtherAmountRequest", LicenseOtherAmountRequestSchema);
