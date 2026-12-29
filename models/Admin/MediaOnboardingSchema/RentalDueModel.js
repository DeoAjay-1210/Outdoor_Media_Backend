const mongoose = require("mongoose");

// ─────────────────────────────────────────────────────────────
// ROLE / FLOW CONSTANTS
// ─────────────────────────────────────────────────────────────
const ROLE = { STAFF: 1, TEAM_LEAD: 2, OWNER: 3 };

const ROLE_LABEL = {
  [ROLE.STAFF]: "Staff",
  [ROLE.TEAM_LEAD]: "Team Lead",
  [ROLE.OWNER]: "Owner",
};

// role number -> key used on the lightweight "current cycle" flag object
const ROLE_FLAG_KEY = {
  [ROLE.STAFF]: "staff",
  [ROLE.TEAM_LEAD]: "teamLead",
  [ROLE.OWNER]: "owner",
};

// approvalFlow → ordered chain of roles that must approve, in order.
//  1 = Full flow:   Staff → TeamLead → Owner
//  2 = Skip Staff:  TeamLead → Owner   (owner-granted TL permission)
//  3 = Owner Only:  Owner directly
const FLOW_CHAIN = {
  1: [ROLE.STAFF, ROLE.TEAM_LEAD, ROLE.OWNER],
  2: [ROLE.TEAM_LEAD, ROLE.OWNER],
  3: [ROLE.OWNER],
};

const approvalStepSchema = new mongoose.Schema(
  {
    role: { type: Number, enum: [1, 2, 3], required: true },
    userId: { type: mongoose.Schema.Types.ObjectId },
    userName: { type: String, trim: true },
    approvedAt: { type: Date, default: null },
    // 1=Pending  2=Approved  3=Skipped (Owner skipped lower roles)
    status: { type: Number, enum: [1, 2, 3], default: 1 },
    docVerified: { type: Boolean, default: false },
    remarks: { type: String, trim: true },
  },
  { _id: false },
);

// ── PERMANENT HISTORY ───────────────────────────────────────
// One immutable record every time a role verifies the agreement doc for a
// given cycle. Never mutated or reset — this is the audit trail.
const agreementDocVerificationSchema = new mongoose.Schema(
  {
    isVerified: { type: Boolean, default: false },
    verifiedBy: { type: String, trim: true },
    verifiedByRole: { type: Number, enum: [1, 2, 3] },
    verifiedAt: { type: Date, default: null },
    rentalDueId: { type: mongoose.Schema.Types.ObjectId, default: null },
    // which billing cycle this snapshot belongs to, so the history stays
    // readable on its own without joining back to rentalDueEntries
    dueMonth: { type: String, trim: true },
    dueDate: { type: Date, default: null },
    agreementPDF: {
      originalName: { type: String },
      fileName: { type: String },
      filePath: { type: String },
      mimeType: { type: String },
      size: { type: Number },
      fileType: { type: String, enum: ["pdf"], default: "pdf" },
      uploadedAt: { type: Date, default: null },
    },
    cycle: { type: Date, default: null }, // ✅ added — this was missing, causing the whole bug
    cycleStartDate: { type: Date, default: null },
    updatedBy: { type: String, trim: true },
    updatedAt: { type: Date, default: null },
  },
  { _id: false },
);

// ── LIVE / CURRENT-CYCLE FLAGS ──────────────────────────────
// Quick-access flags for whichever billing cycle is currently open.
// Reset to false/false/false the moment a cycle closes (Owner's final
// approval), at the same time the closing snapshot is pushed to history.
const agreementDocVerifiedSchema = new mongoose.Schema(
  {
    staff: { type: Boolean, default: false },
    teamLead: { type: Boolean, default: false },
    owner: { type: Boolean, default: false },
  },
  { _id: false },
);
const verificationProgressSchema = new mongoose.Schema(
  {
    cycle: { type: Date, required: true },
    currentCycleLabel: { type: String, trim: true }, // e.g. "July 12, 2026"
    staffVerified: { type: Boolean, default: false },
    teamLeadVerified: { type: Boolean, default: false },
    ownerVerified: { type: Boolean, default: false },
    verifiedCount: { type: Number, default: 0 },
    isComplete: { type: Boolean, default: false },
    highestVerifiedRole: { type: Number, enum: [1, 2, 3], default: null },
    updatedAt: { type: Date, default: null },
    updatedBy: { type: String, trim: true },
  },
  { _id: false },
);
const rentalDueEntrySchema = new mongoose.Schema(
  {
    // ── Billing Info ──────────────────────────────────────────
    dueMonth: { type: String, trim: true }, // e.g. "June 2026"
    dueDate: { type: Date, required: true }, // actual due date
    // ✅ NEW — bill number, given when the bill is created (utils/billNo.js)
    billNo: { type: String, trim: true, default: null },
    // ✅ NEW — rent revision BILL decrease (CMD approved bill went down once)
    originalAmount: { type: Number, default: undefined },
    decreasedAmount: { type: Number, default: undefined },
    decreaseRevisionId: { type: mongoose.Schema.Types.ObjectId, default: undefined },
    decreasedAt: { type: Date, default: undefined },
    // ✅ NEW — rent revision CANCEL: every cancelled approval (old steps, old
    // ADINN OOH number, amount before / after, reason, who / when)
    approvalResetHistory: { type: [mongoose.Schema.Types.Mixed], default: undefined },
    // ✅ NEW — lifetime ADINN OOH bill number (utils/adinnOohBills.js), given when
    // the bill is fully approved: "ADNOOHBILL" + DDMMYYYY (bill date) + lifetime
    // serial, e.g. ADNOOHBILL05112026367. Never changed once set. Authoritative
    // copy + uniqueness: AdinnOohBillRegistry collection.
    adinn_ooh_bills: { type: String, trim: true, default: null },
    // ✅ NEW — separate-landlord bills only (multiple landlords, landOwnerBillMode 2):
    // one number per landlord; adinn_ooh_bills above = the first landlord's number.
    adinn_ooh_bills_landOwners: {
      type: [
        {
          _id: false,
          landOwnerId: { type: mongoose.Schema.Types.ObjectId, default: null },
          landOwnerMasterId: { type: mongoose.Schema.Types.ObjectId, default: null },
          landOwnerName: { type: String, trim: true, default: "" },
          adinn_ooh_bills: { type: String, trim: true, default: null },
        },
      ],
      default: undefined,
    },

    netPayable: { type: Number, default: 0, min: 0 },
    withGst: { type: Number, enum: [0,1, 2], default: 0 }, // 1 withGST 2. withOutGST

    // ✅ NEW — snapshot of the GST amount for THIS cycle (only relevant
    // when withGst === 1). Stored on the entry itself so the historical
    // record stays accurate even if rentalPayment.gstAmount changes later.
    gstAmount: { type: Number, default: 0, min: 0 },

    // ✅ NEW — snapshot of the base (pre-GST) amount actually billed to
    // the client this cycle.
    baseAmount: { type: Number, default: 0, min: 0 },
    gstAddedToBalance: { type: Boolean, default: false }, // ✅ added
    ownerGstAddedToBalance: { type: Boolean, default: false },
    paymentFrequency: {
      type: Number,
      enum: [1, 2, 3, 4, 5, 6,7], // 1=Monthly 2=2M 3=3M 4=6M 5=1Y 6=2Y
    },
      customPaymentFrequency: { // ✅ added — mirrors onboarding schema
      type: Number,
      min: 1,
      required: function () {
        return this.paymentFrequency === 7;
      },
    },
    ownerApprovalDate: { type: Date, default: null },
    // ✅ NEW — cycle-based mail status for this entry's approval mail
    mailSent: { type: Boolean, default: false },

    // ✅ NEW — "Save as Draft" (POST /admin/rental-due-save-draft): values kept
    // aside without approving / changing the bill. Cleared (isDraft 0) when the
    // bill is saved with /admin/rental-due-save.
    draft: {
      isDraft: { type: Number, enum: [0, 1], default: 0 }, // 0 = no draft, 1 = draft saved
      campaignName: { type: String, trim: true, default: "" },
      campaignStatus: { type: Number, enum: [0, 1, null], default: null }, // ✅ NEW — 0 / 1, null = not set
      reason: { type: String, trim: true, default: "" },
      withGst: { type: Number, default: null },
      gstApplicableFlag: { type: Number, default: null },
      pastgstApplicableFlag: { type: Number, default: null },
      proofOfCampaign: { type: mongoose.Schema.Types.Mixed, default: null },
      invoice: { type: mongoose.Schema.Types.Mixed, default: null },
      savedBy: {
        userId: { type: mongoose.Schema.Types.ObjectId, default: null },
        userName: { type: String, trim: true, default: "" },
        role: { type: Number, default: null },
      },
      savedAt: { type: Date, default: null },
    },

    // ✅ NEW — CMD-only appraisal hold for THIS bill (POST /admin/appraisal-hold).
    // hold 1 → the CMD approval mail is sent at the rent WITHOUT this month's
    // appraisal and without the appraisal block. Ledger / rent are unchanged.
    appraisalHold: {
      hold: { type: Number, enum: [0, 1], default: 0 }, // 0 = no hold, 1 = appraisal amount on hold
      appraisalAmount: { type: Number, default: 0 },
      rentWithAppraisal: { type: Number, default: 0 },
      rentWithoutAppraisal: { type: Number, default: 0 },
      remark: { type: String, trim: true, default: "" },
      heldBy: { type: String, trim: true, default: "" },
      heldByUserId: { type: mongoose.Schema.Types.ObjectId, default: null },
      heldAt: { type: Date, default: null },
      releasedBy: { type: String, trim: true, default: "" },
      releasedAt: { type: Date, default: null },
      releaseReason: { type: String, trim: true, default: "" }, // ✅ NEW — e.g. re-applied from media onboarding
      // ✅ NEW — every hold / release with its reason, oldest first (never deleted)
      // [{ action: "hold" | "release", reason, by, byUserId, at }]
      history: { type: [mongoose.Schema.Types.Mixed], default: undefined },
      // ✅ NEW — site amounts reduced by THIS hold (restored on release):
      // { before: {...}, after: {...} } — rentalPayment + landOwners + this bill
      siteReduced: { type: Boolean, default: false },
      // ✅ NEW — site appraisal.applicable before the hold (restored on release)
      appraisalApplicableBefore: { type: Number, default: null },
      amountsSnapshot: { type: mongoose.Schema.Types.Mixed, default: null },
      // ✅ NEW — site rent set by a rent revision while on hold (later bills use it)
      revisedRent: { type: Number, default: null },
    },

    // ✅ NEW — identifies which face this entry belongs to (Separate Bill mode)
    mediaDetailId: { type: mongoose.Schema.Types.ObjectId, default: null },

    // ── Campaign ──────────────────────────────────────────────
    campaignName: { type: String, trim: true },
    // ✅ NEW — campaign status of this bill: 0 / 1 (null = not set yet).
    // Sent as campaignStatus in /admin/rental-due-save.
    campaignStatus: { type: Number, enum: [0, 1, null], default: null },
    reason: { type: String, trim: true },
    proofOfCampaign: {
      originalName: { type: String },
      fileName: { type: String },
      filePath: { type: String },
      mimeType: { type: String },
      size: { type: Number },
      fileType: { type: String, enum: ["image"], default: "image" },
      uploadedAt: { type: Date, default: null },
    },
    invoice: {
      originalName: { type: String },
      fileName: { type: String },
      filePath: { type: String },
      mimeType: { type: String },
      size: { type: Number },
      fileType: { type: String, enum: ["pdf"], default: "pdf" },
      uploadedAt: { type: Date, default: null },
    },

    // ── Who Saved This Entry ──────────────────────────────────
    savedBy: {
      userId: { type: mongoose.Schema.Types.ObjectId },
      userName: { type: String, trim: true },
      role: { type: Number, enum: [1, 2, 3] },
      savedAt: { type: Date, default: null },
    },

    // ── Approval Chain ────────────────────────────────────────
    approvalFlow: { type: Number, enum: [1, 2, 3], default: 1 },
    approvalSteps: [approvalStepSchema],

    // 1=Pending  2=PartiallyApproved  3=Approved  4=Overdue
    approvalStatus: { type: Number, enum: [1, 2, 3, 4], default: 1 },
    currentPendingRole: { type: Number, enum: [1, 2, 3], default: 1 },
    agreementDocVerified: { type: Boolean, default: false },

    // 1=Pending  2=PartiallyApproved  3=Approved  4=Overdue
    status: { type: Number, enum: [1, 2, 3, 4], default: 1 },
    withGst: { type: Number, enum: [0,1, 2], default: 0 },
    gstAmount: { type: Number, default: 0, min: 0 },
    baseAmount: { type: Number, default: 0, min: 0 },
    gstAddedToBalance: { type: Boolean, default: false },
    gstApplicableFlag: { type: Number, default: 0 },
pastgstApplicableFlag: { type: Number, default: 0 },

    // ✅ NEW — bill fully covered by a CMD approved advance: created approved
    // ("advance") with the advance's RE / RM / CMD steps; advanceApproval =
    // { revisionId, advanceRentalDueId, advanceMonth, advanceAmount, approvedAt }
    approvedVia: { type: String, default: undefined },
    advanceApproval: { type: mongoose.Schema.Types.Mixed, default: undefined },

    remarks: { type: String, trim: true },
    updatedBy: { type: String, trim: true },
    updatedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

// ─────────────────────────────────────────────────────────────
// RENTAL DUE HISTORY (Year → Month bucketing, unchanged)
// ─────────────────────────────────────────────────────────────
const rentalDueHistoryEntrySchema = new mongoose.Schema(
  {
    rentalDueId: { type: mongoose.Schema.Types.ObjectId },
    siteName: { type: String, trim: true },
    campaignName: { type: String, trim: true },
    reason: { type: String, trim: true },
    dueDate: { type: Date },
    netPayable: { type: Number },
    approvalStatus: { type: Number, enum: [1, 2, 3, 4] },
    savedBy: { type: String, trim: true },
    savedByRole: { type: Number, enum: [1, 2, 3] },
    updatedAt: { type: Date, default: null },
    updatedBy: { type: String, trim: true },
  },
  { _id: false },
);

const rentalDueHistoryMonthSchema = new mongoose.Schema(
  { month: { type: String }, entries: [rentalDueHistoryEntrySchema] },
  { _id: false },
);

const rentalDueHistoryYearSchema = new mongoose.Schema(
  { year: { type: String }, months: [rentalDueHistoryMonthSchema] },
  { _id: false },
);
// One record PER CYCLE where GST was applicable (withGst === 1).
// Tracks whether that cycle's GST has been remitted to the government
// yet. balanceGstAmount (on rentalPayment) becomes the SUM of unpaid
// entries here, instead of a single ever-incrementing number.
const gstBalanceSchema = new mongoose.Schema(
  {
    rentalDueId: { type: mongoose.Schema.Types.ObjectId, required: true }, // links back to the rentalDue entry
    dueMonth: { type: String, trim: true }, // e.g. "July 2026"
    cycle: { type: Date, required: true }, // the entry's dueDate
    gstAmount: { type: Number, required: true, min: 0 },
    isPaid: { type: Boolean, default: false }, // has this GST been remitted to govt?
    paidAmount: { type: Number, default: 0 }, // supports partial payment if needed
    paidAt: { type: Date, default: null },
    paidBy: { type: String, trim: true },
    createdAt: { type: Date, default: null },
    createdBy: { type: String, trim: true },
        // ✅ NEW — optional owner fields. null/undefined = rental-level GST
    // record (existing behavior, unchanged). Populated = owner-level
    // GST record (from landOwners[].gstAmount).
    source: {
      type: String,
      enum: ["rental", "owner"],
      default: "rental",
    },
    ownerId: { type: mongoose.Schema.Types.ObjectId, default: null },
    ownerName: { type: String, trim: true, default: "" },
     utrNumber: { type: String, trim: true, default: "" },
    date: { type: Date, default: null },
    isUtrEntry: { type: Boolean, default: false },
    remark: { type: String, trim: true, default: "" }, // ✅ NEW — ledger-save remark
    bankRefNo: { type: String, trim: true, default: "" }, // Bank Reference of the Finance payment mail (unique per bank row)
    updatedBy: { type: String, trim: true, default: null },   // ← ADDED
    updatedAt: { type: Date, default: null },                 
  },
  { _id: true }, // needs its own _id so it can be targeted by the new API
);
// ─────────────────────────────────────────────────────────────
// EXPORTS — attach these to your MediaSchema, e.g.:
//
//   agreementDocVerified: { type: agreementDocVerifiedSchema, default: () => ({}) },
//   agreementDocVerificationHistory: [agreementDocVerificationSchema],
rentalDueEntries: ([rentalDueEntrySchema],
  //   rentalStatus: { type: Number, enum: [0, 1, 2, 3], default: 0 },
  //   rentalDueHistory: [rentalDueHistoryYearSchema],
  // ─────────────────────────────────────────────────────────────
  (module.exports = {
    ROLE,
    ROLE_LABEL,
    ROLE_FLAG_KEY,
    FLOW_CHAIN,
    approvalStepSchema,
    agreementDocVerificationSchema,
    agreementDocVerifiedSchema,
    rentalDueEntrySchema,
    rentalDueHistoryYearSchema,
    verificationProgressSchema,
    gstBalanceSchema,
  }));
