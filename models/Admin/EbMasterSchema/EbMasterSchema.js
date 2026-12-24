// ─────────────────────────────────────────────────────────────
// ✅ NEW — EB Master: ONE schema / ONE collection ("ebmasters").
// One document = one EB line. Everything of that line lives inside it:
//   application → receipt → advanceRequest → balanceRequest → connection → bills[]
// A site (mediaId) can have many EB lines; a line covers one or more faces (mediaDetailIds);
// a face can be in more than one line.
// entryType 1 New:      application → CMD → receipt → advance → CMD → balance → CMD → connection (Active)
// entryType 2 Existing: everything entered at once, no approval → Active
// Bills: period billFromDate → billToDate (no fixed cycle, no overlap);
//        amount < 5000 → Rental Manager (2) only, ≥ 5000 → CMD (3) only.
// ─────────────────────────────────────────────────────────────
const mongoose = require("mongoose");

const { ObjectId } = mongoose.Schema.Types;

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

// role 7 (submitter, auto Approved) → approver (3 CMD / 2 Rental Manager)
const approvalStepSchema = new mongoose.Schema(
  {
    role: { type: Number, required: true },
    roleName: { type: String, default: "" },
    status: { type: String, enum: ["Pending", "Approved", "Rejected", "Skipped"], default: "Pending" }, // ✅ + Skipped (CMD decided before the Rental Manager)
    by: { type: String, default: "" },
    byUserId: { type: ObjectId, default: null },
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
    byUserId: { type: ObjectId, default: null },
    at: { type: Date, default: null },
    remark: { type: String, default: "" },
    changedFields: { type: [String], default: undefined },
  },
  { _id: false },
);

// approval block of a stage; Existing = entered without approval
const approvalFields = () => ({
  status: { type: String, enum: ["Pending", "Approved", "Rejected", "Existing"], default: "Pending" },
  approvalSteps: { type: [approvalStepSchema], default: [] },
  approvalHistory: { type: [approvalHistorySchema], default: [] },
  approvedAt: { type: Date, default: null },
  rejectReason: { type: String, default: "" },
  rejectedAt: { type: Date, default: null },
  lastRejectReason: { type: String, default: "" },
  resubmitCount: { type: Number, default: 0 },
  updatedBy: { type: String, default: "" },
  updatedAt: { type: Date, default: null },
});

const requestFields = () => ({
  payeeName: { type: String, trim: true, default: "" },
  payeePhone: { type: String, trim: true, default: "" },
  remark: { type: String, trim: true, default: "" },
  requestedBy: { type: String, default: "" },
  requestedByUserId: { type: ObjectId, default: null },
  requestedAt: { type: Date, default: null },
  ...approvalFields(),
});

const EbMasterSchema = new mongoose.Schema(
  {
    entryType: { type: Number, enum: [1, 2], required: true }, // 1 New / 2 Existing
    mediaId: { type: ObjectId, ref: "MediaOnboarding", required: true, index: true },
    mediaName: { type: String, trim: true, default: "" },
    city: { type: String, trim: true, default: "" },
    mediaDetailIds: { type: [ObjectId], default: [], index: true },
    faces: {
      type: [
        new mongoose.Schema(
          {
            mediaDetailId: { type: ObjectId, required: true },
            mediaCode: { type: String, trim: true, default: "" },
            mediaName: { type: String, trim: true, default: "" },
            mediaType: { type: String, trim: true, default: "" },
            location: { type: String, trim: true, default: "" },
            district: { type: String, trim: true, default: "" },
            city: { type: String, trim: true, default: "" },
            state: { type: String, trim: true, default: "" },
          },
          { _id: false },
        ),
      ],
      default: [],
    },

    // Step 1–2 — application (CMD approval)
    application: {
      type: new mongoose.Schema(
        {
          applicantName: { type: String, trim: true, default: "" },
          address: { type: String, trim: true, default: "" },
          applicationDate: { type: Date, default: null },
          applicationReferenceNo: { type: String, trim: true, default: "" },
          // ✅ NEW — Connection / Supply Type (Temporary Connection / Permanent Connection / Commercial Supply /
          // Industrial Supply / Construction Purpose / Other) — replaces Category of Supply + Tariff Applied
          supplyType: { type: String, trim: true, default: "" },
          // old fields — no longer used by the app; kept only so the saved values of older lines are not lost
          categoryOfSupply: { type: String, trim: true, default: "" },
          tariffApplied: { type: String, trim: true, default: "" },
          loadApplied: { type: String, trim: true, default: "" },
          phase: { type: Number, enum: [1, 3, null], default: null }, // 1 Single / 3 Three phase
          applicationFee: { type: Number, default: 0 },
          documents: {
            applicationPDF: { type: fileSchema, default: null }, // ✅ NEW — TNPDCL application PDF
            saleDeedPDF: { type: fileSchema, default: null },
            consentLetterPDF: { type: fileSchema, default: null },
            applicantPhoto: { type: fileSchema, default: null }, // image
            applicantIdCopyPDF: { type: fileSchema, default: null },
            gstCertificatePDF: { type: fileSchema, default: null },
          },
          ...approvalFields(),
          remark: { type: String, trim: true, default: "" },
          createdBy: { type: String, default: "" },
          createdByUserId: { type: ObjectId, default: null },
          createdAt: { type: Date, default: null },
        },
        { _id: false },
      ),
      default: () => ({}),
    },

    // Step 3 — receipt
    receipt: {
      type: new mongoose.Schema(
        {
          receiptNo: { type: String, trim: true, default: "" },
          receiptDate: { type: Date, default: null },
          receiptAmount: { type: Number, default: 0 },
          receiptPDF: { type: fileSchema, default: null },
          // ✅ NEW — Payment Type (Online / DD); DD → DD PDF + URN Number + Beneficiary Name
          paymentType: { type: String, trim: true, default: "" },
          ddPDF: { type: fileSchema, default: null },
          urnNumber: { type: String, trim: true, default: "" },
          beneficiaryName: { type: String, trim: true, default: "" },
          remark: { type: String, trim: true, default: "" },
          uploadedBy: { type: String, default: "" },
          uploadedByUserId: { type: ObjectId, default: null },
          uploadedAt: { type: Date, default: null },
        },
        { _id: false },
      ),
      default: null,
    },

    // Step 4–5 — advance (one person) → CMD
    advanceRequest: {
      // ✅ CHANGED — + totalAmount (full EB amount known at advance time; amount = the advance part of it)
      type: new mongoose.Schema({ ...requestFields(), amount: { type: Number, default: 0 }, totalAmount: { type: Number, default: 0 } }, { _id: false }),
      default: null,
    },

    // Step 6–7 — balance: dynamic items (any name), all paid to one person → CMD
    balanceRequest: {
      type: new mongoose.Schema(
        {
          ...requestFields(),
          items: {
            // ✅ CHANGED — + percent (share of the balance when it is split by percentage; 0 = amount entered directly)
            // ✅ NEW — fixed: the amount was entered directly (₹) instead of a percentage (then percent = 0)
            type: [new mongoose.Schema({ name: { type: String, trim: true, default: "" }, amount: { type: Number, default: 0 }, percent: { type: Number, default: 0 }, fixed: { type: Boolean, default: false } }, { _id: false })],
            default: [],
          },
          totalAmount: { type: Number, default: 0 }, // Σ items
          advancePaid: { type: Number, default: 0 },
          balanceAmount: { type: Number, default: 0 }, // total − advance
          // ✅ NEW — Payment Receiver's own share of the balance (percentage split only; 0 = none)
          payeePercent: { type: Number, default: 0 },
          payeeAmount: { type: Number, default: 0 },
          payeeFixed: { type: Boolean, default: false }, // ✅ NEW — receiver's share entered as a fixed amount (₹)
        },
        { _id: false },
      ),
      default: null,
    },

    // Step 8 — connection details → line Active
    connection: {
      type: new mongoose.Schema(
        {
          serviceConnectionNumber: { type: String, trim: true, default: "" },
          meterNumber: { type: String, trim: true, default: "" },
          registeredMobileNumber: { type: String, trim: true, default: "" }, // registered with TNPDCL — used to fetch the EB bill
          accountHolderName: { type: String, trim: true, default: "" },
          bankName: { type: String, trim: true, default: "" },
          accountNumber: { type: String, trim: true, default: "" },
          ifsc: { type: String, trim: true, default: "" },
          // ✅ NEW — how the balance was paid (Step 8, New lines): "Online" (no file) / "DD" (DD PDF required)
          paymentType: { type: String, enum: ["", "Online", "DD"], default: "" },
          ddPDF: { type: fileSchema, default: null },
          savedBy: { type: String, default: "" },
          savedByUserId: { type: ObjectId, default: null },
          activatedAt: { type: Date, default: null },
          updatedAt: { type: Date, default: null },
        },
        { _id: false },
      ),
      default: null,
    },

    // EB bills of this line (_id = ebBillId)
    bills: {
      type: [
        new mongoose.Schema(
          {
            billFromDate: { type: Date, required: true },
            billToDate: { type: Date, required: true },
            billDays: { type: Number, default: 0 },
            units: { type: Number, default: 0 },
            amount: { type: Number, default: 0 },
            tnpdclBillId: { type: ObjectId, ref: "EbTnpdclBill", default: null }, // fetched TNPDCL bill: its summary PDF goes with the approval mail
            meterPhoto: { type: fileSchema, default: null }, // image of older bills; no longer asked for
            remark: { type: String, trim: true, default: "" },
            approvalRole: { type: Number, enum: [2, 3], required: true }, // 2 Rental Manager / 3 CMD
            ...approvalFields(),
            createdBy: { type: String, default: "" },
            createdByUserId: { type: ObjectId, default: null },
            createdAt: { type: Date, default: null },
          },
          { _id: true },
        ),
      ],
      default: [],
    },

    lineStatus: { type: String, enum: ["In Progress", "Active"], default: "In Progress", index: true },
    ebStatusType: { type: Number, enum: [1, 2, 3, 4, 5, 6, 7, 8], default: 1, index: true },

    createdBy: { type: String, default: "" },
    createdByUserId: { type: ObjectId, default: null },
    createdAt: { type: Date },
    updatedBy: { type: String, default: "" },
    updatedAt: { type: Date },
  },
  { versionKey: false },
);
EbMasterSchema.index({ "bills._id": 1 });

module.exports = mongoose.model("EbMaster", EbMasterSchema);
