const mongoose = require("mongoose");
const { nowIST } = require("../../../utils/updatedAt");

// ── step 1: Site Capture ─────────────────────────────────────
const gpsSchema = new mongoose.Schema(
  {
    latitude: { type: Number, default: 0 },
    longitude: { type: Number, default: 0 },
    accuracy: { type: Number, default: 0 },
    capturedAt: { type: Date, default: null },
  },
  { _id: false }
);

// where the board stands on the front view photo, for a photo drawn 400 wide and 280 high
const overlaySchema = new mongoose.Schema(
  {
    x: { type: Number, default: 40 },
    y: { type: Number, default: 40 },
    width: { type: Number, default: 200 },
    height: { type: Number, default: 160 },
  },
  { _id: false }
);

// nothing is required here: a draft is saved half filled. missingOfSite (controller) checks a complete site.
const recceSiteSchema = new mongoose.Schema(
  {
    siteName: { type: String, default: "" },
    state: { type: String, default: "" },
    city: { type: String, default: "" },
    taluk: { type: String, default: "" },
    address: { type: String, default: "" },
    landmark: { type: String, default: "" },
    gps: { type: gpsSchema, default: () => ({}) },
    boardType: {
      type: String,
      enum: ["Unipole", "Hoarding", "Wall Hoarding", "Wall Graphic", "Digital Hoarding", "Pole Kiosk"],
      default: "Hoarding",
    },
    light: {
      type: String,
      enum: ["Normal", "Frontlit", "Backlit", "Neon Lighting", "LED/LCD Variable Message"],
      default: "Normal",
    },
    widthFt: { type: Number, default: 0, min: 0 },
    heightFt: { type: Number, default: 0, min: 0 },
    areaSqFt: { type: Number, default: 0, min: 0 },
    frontViewUrl: { type: String, default: "" },
    additionalImageUrls: [{ type: String }],
    overlayConfig: { type: overlaySchema, default: () => ({}) },
    remarks: { type: String, default: "" },
  },
  { _id: true }
);

// ── steps 2–5: Landlord, Negotiation, Agreement, Advance ─────
const text = { type: String, trim: true, default: "" };
const amount = { type: Number, default: 0, min: 0 };
const sub = (shape) => new mongoose.Schema(shape, { _id: false });
const file = { type: sub({ originalName: String, fileName: String, filePath: String, mimeType: String, size: Number, uploadedAt: Date }), default: null };

const LANDLORD_STATUSES = ["Interested", "Not Available", "Future", "Not Interested"];
const RENT_PERIODS = ["Monthly", "Quarterly", "Half-yearly", "Yearly"];

// one meeting / call with a landlord; never changed later
const contactSchema = new mongoose.Schema({
  type: { type: String, enum: ["Meeting", "Call"], default: "Meeting" },
  date: { type: Date, required: true },
  status: text, // what the landlord said
  remark: text,
  by: text,
  byUserId: { type: mongoose.Schema.Types.ObjectId, default: null },
});

const landlordSchema = new mongoose.Schema({
  // step 2
  name: text,
  phone: text,
  email: text,
  address: text,
  status: { type: String, enum: ["", ...LANDLORD_STATUSES], default: "" },
  followUpDate: text, // "YYYY-MM-DD"
  followUpRemark: text,
  otherContact: { type: sub({ name: text, phone: text, relation: text }), default: () => ({}) },
  history: { type: [contactSchema], default: [] },
  // step 4
  sharePercent: { type: Number, default: 0, min: 0, max: 100 },
  shareAmount: amount, // of the rent
  aadhaarNumber: text,
  panNumber: text,
  bank: { type: sub({ accountName: text, bankName: text, accountNumber: text, ifsc: text }), default: () => ({}) },
  documents: { type: sub({ aadhaar: file, pan: file, bank: file }), default: () => ({}) }, // bank = passbook or cancelled cheque
});

const offerSchema = new mongoose.Schema({
  date: text, // "YYYY-MM-DD"
  landlordAsked: amount,
  weOffered: amount,
  remark: text,
  by: text,
});

const negotiationSchema = sub({
  offers: { type: [offerSchema], default: [] },
  rentPeriod: { type: String, enum: RENT_PERIODS, default: "Monthly" },
  finalRent: amount, // of one rentPeriod, all landlords together
  advanceAmount: amount,
  depositAmount: amount,
  tenureValue: { type: Number, default: 0, min: 0 },
  tenureUnit: { type: String, enum: ["Years", "Months"], default: "Years" },
  escalationPercent: { type: Number, default: 0, min: 0, max: 100 }, // every year
  remark: text,
});

const agreementTextSchema = sub({ title: text, dateLine: text, parties: text, subject: text, clauses: { type: [String], default: [] }, closing: text });

const agreementSchema = sub({
  language: { type: String, enum: ["ta", "en"], default: "ta" },
  startDate: text, // "YYYY-MM-DD"
  endDate: text,
  shareMode: { type: String, enum: ["percentage", "amount"], default: "percentage" },
  stampSpace: { type: Boolean, default: true }, // page 1 starts low, for stamp paper
  // the saved agreement
  source: { type: String, enum: ["", "generated", "uploaded"], default: "" },
  file,
  text: { type: agreementTextSchema, default: null },
  dataKey: text, // details the PDF was made from; another key now = generate again
  savedBy: text,
  savedAt: { type: Date, default: null },
});

const advanceSchema = sub({
  items: { type: [sub({ landlordId: mongoose.Schema.Types.ObjectId, amount })], default: [] },
  remark: text,
  submittedBy: text,
  submittedAt: { type: Date, default: null },
});

// Site Executive (7) submits → Rental Manager (2) → CMD (3); they only approve, there is no reject.
// The CMD can also approve first: the Manager step is then Skipped.
const approvalStepSchema = sub({
  role: Number,
  roleName: text,
  status: { type: String, enum: ["Pending", "Approved", "Skipped"], default: "Pending" },
  by: text,
  byUserId: { type: mongoose.Schema.Types.ObjectId, default: null },
  at: { type: Date, default: null },
  remark: text,
});

const recceSchema = new mongoose.Schema(
  {
    siteName: { type: String, default: "" }, // Primary/first site name for list display
    location: { type: String, default: "" }, // Primary/first location for list display
    noOfSites: { type: Number, default: 1 },
    currentStepNumber: { type: Number, default: 1, min: 1, max: 5 }, // 1: Site Capture, 2: Landlord, 3: Negotiation, 4: Agreement, 5: Advance
    currentStep: {
      type: String,
      enum: ["Site Capture", "Landlord", "Negotiation", "Agreement", "Advance Request"],
      default: "Site Capture",
    },
    recceStatus: {
      type: String,
      enum: ["Draft", "In Progress", "Follow-up", "Pending Approval", "Approved", "Rejected"],
      default: "Draft",
    },
    status: {
      type: String,
      enum: ["Draft", "In Progress", "Follow-up", "Pending Approval", "Approved", "Rejected"],
      default: "Draft",
    },
    isDraft: { type: Boolean, default: true },
    sites: [recceSiteSchema],
    landlords: { type: [landlordSchema], default: [] }, // step 2 (+ KYC and share of step 4)
    negotiation: { type: negotiationSchema, default: () => ({}) }, // step 3
    agreement: { type: agreementSchema, default: () => ({}) }, // step 4
    advance: { type: advanceSchema, default: () => ({}) }, // step 5
    approvalSteps: { type: [approvalStepSchema], default: [] }, // filled on submit
    resubmitCount: { type: Number, default: 0 }, // how often it was changed after a submit
    lastUpdated: { type: Date, default: nowIST },
    createdUser: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Users",
    },
    createdAt: { type: Date, default: nowIST },
    updatedAt: { type: Date, default: nowIST },
  },
  {
    timestamps: false,
    optimisticConcurrency: true, // Rental Manager and CMD approving at the same moment: the second one is refused
  }
);

recceSchema.pre("save", function () {
  const now = nowIST();
  this.updatedAt = now;
  this.lastUpdated = now;
  if (this.isNew && !this.createdAt) {
    this.createdAt = now;
  }
  if (this.sites && this.sites.length > 0) {
    this.noOfSites = this.sites.length;
    this.siteName = this.sites[0].siteName || this.siteName;
    this.location = this.sites[0].city || this.sites[0].state || this.location;
  }
});

/** query part: a Site Executive (7) sees and edits only the recces they created; the other roles see all */
const ownedBy = (user) => (Number(user?.userType) === 7 ? { createdUser: user.userId } : {});

Object.assign(recceSchema.statics, { LANDLORD_STATUSES, RENT_PERIODS, ownedBy });

module.exports = mongoose.model("Recce", recceSchema);
