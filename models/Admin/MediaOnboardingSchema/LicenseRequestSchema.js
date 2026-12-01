const mongoose = require("mongoose");

// ─────────────────────────────────────────────────────────────
// ✅ NEW — License request (new site license / renewal) with approval
//   POST /admin/license-request          → create (status Pending, waiting on Rental Executive)
//   POST /admin/license-request/approve  → Rental Executive → Rental Manager → CMD
//                                          (CMD can approve directly; earlier pending steps → Skipped)
//   ledger-list / ledger-history          → CMD approved request shows as a licenseLedger row
//   POST /admin/ledger-save (entryType "license", Accounts) → payment → Paid
//   POST /admin/license-master-save + licenseRequestId     → license saved → Completed
// Amounts: GST (gstApplicable 1) on totalAmount only, inside grandTotal (no GST hold).
// ─────────────────────────────────────────────────────────────
const stepSchema = new mongoose.Schema(
  {
    role: { type: Number, enum: [1, 2, 3, 7], required: true }, // ✅ CHANGED — + 7 License & EB Executive (1 / 2 = old requests)
    roleName: { type: String, default: "" },
    status: { type: String, enum: ["Pending", "Approved", "Skipped"], default: "Pending" },
    by: { type: String, default: "" },
    byUserId: { type: mongoose.Schema.Types.ObjectId, default: null },
    at: { type: Date, default: null },
    remark: { type: String, trim: true, default: "" },
  },
  { _id: false },
);

const fileSchema = new mongoose.Schema(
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

const paymentSchema = new mongoose.Schema(
  {
    paymentMode: { type: String, enum: ["Online", "Cash"], required: true },
    utrNumber: { type: String, trim: true, default: "" },
    bankRefNo: { type: String, trim: true, default: "" },
    paidAmount: { type: Number, default: 0 },
    paidDate: { type: Date, default: null },
    remark: { type: String, trim: true, default: "" },
    paidBy: { type: String, default: "" },
    paidByUserId: { type: mongoose.Schema.Types.ObjectId, default: null },
    paidAt: { type: Date, default: null },
  },
  { _id: false },
);

// ✅ NEW — one entry per edit (POST /admin/license-request with requestId, Pending only)
const editHistorySchema = new mongoose.Schema(
  {
    changedFields: { type: [String], default: [] },
    old: { type: mongoose.Schema.Types.Mixed, default: {} }, // values before the edit
    new: { type: mongoose.Schema.Types.Mixed, default: {} }, // values after the edit
    approvalsReset: { type: Boolean, default: false },
    previousApprovalSteps: { type: [stepSchema], default: [] }, // steps as they were, when reset
    editedBy: { type: String, default: "" },
    editedByUserId: { type: mongoose.Schema.Types.ObjectId, default: null },
    editedByRole: { type: Number, default: null },
    editedAt: { type: Date, default: null },
  },
  { _id: false },
);

const LicenseRequestSchema = new mongoose.Schema(
  {
    requestSeq: { type: Number, required: true, unique: true },
    requestNo: { type: String, required: true, unique: true }, // LICREQ-0001
    requestType: { type: String, enum: ["NEW", "RENEWAL"], required: true, index: true },
    mediaId: { type: mongoose.Schema.Types.ObjectId, ref: "MediaOnboarding", required: true, index: true },
    mediaDetailId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    mediaCode: { type: String, trim: true, default: "" },
    mediaName: { type: String, trim: true, default: "" },
    city: { type: String, trim: true, default: "" },
    licenseMasterId: { type: mongoose.Schema.Types.ObjectId, ref: "LicenseMaster", default: null }, // RENEWAL: license renewed; NEW: set when completed

    length: { type: Number, default: 0 },
    width: { type: Number, default: 0 },
    totalSqFt: { type: Number, default: 0 },
    lightingType: { type: String, trim: true, default: "" },
    applicationAmount: { type: Number, default: 0 },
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
    quotationPDF: { type: fileSchema, default: null },

    status: { type: String, enum: ["Pending", "Approved", "Paid", "Completed"], default: "Pending", index: true },
    currentPendingRole: { type: Number, enum: [1, 2, 3, 7, null], default: 7 }, // ✅ CHANGED — new requests start at 7
    approvalSteps: { type: [stepSchema], default: [] },
    cmdApprovedAt: { type: Date, default: null },
    // ✅ NEW — ADINN OOH bill number (ADNOOHBILL + DDMMYYYY + serial), given on CMD approval
    adinn_ooh_bills: { type: String, trim: true, default: null },
    paymentStatus: { type: String, enum: ["Pending", "Paid", null], default: null },
    payment: { type: paymentSchema, default: null },
    completedAt: { type: Date, default: null },

    // ✅ NEW — requester's remark at create (body "requestRemark"); never overwritten by approvals
    requestRemark: { type: String, trim: true, default: "" },
    requestRemarkBy: { type: String, default: "" },
    requestRemarkByRole: { type: Number, default: null },
    requestRemarkByRoleName: { type: String, default: "" },
    requestRemarkAt: { type: Date, default: null },

    // common remark: latest approver remark (Executive / Manager / CMD) + who wrote it
    remark: { type: String, trim: true, default: "" },
    remarkBy: { type: String, default: "" },
    remarkByRole: { type: Number, default: null },
    remarkByRoleName: { type: String, default: "" },
    remarkAt: { type: Date, default: null },

    requestedBy: { type: String, default: "" },
    requestedByUserId: { type: mongoose.Schema.Types.ObjectId, default: null },
    requestedByRole: { type: Number, default: null },
    requestedAt: { type: Date, default: null },
    editHistory: { type: [editHistorySchema], default: [] }, // ✅ NEW
    updatedAt: { type: Date, default: null },
  },
  { versionKey: false },
);

module.exports = mongoose.model("LicenseRequest", LicenseRequestSchema);
