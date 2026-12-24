// ─────────────────────────────────────────────────────────────
// ✅ NEW — TNPDCL bill fetch: connections + fetched bills (collections "ebtnpdclconnections", "ebtnpdclbills").
// One bill per connection + billing period (unique); a later fetch of the same period updates it,
// earlier periods stay as history. The registered mobile number is stored only encrypted
// (TNPDCL_MOBILE_KEY), never in plain text.
// ─────────────────────────────────────────────────────────────
const mongoose = require("mongoose");

const { ObjectId } = mongoose.Schema.Types;

const EbTnpdclConnectionSchema = new mongoose.Schema(
  {
    serviceConnectionNumber: { type: String, required: true, trim: true, unique: true },
    mobileEnc: { type: String, default: "", select: false }, // AES-256-GCM (TNPDCL_MOBILE_KEY); "" when no key is set
    mobileLast4: { type: String, default: "" },
    connectionName: { type: String, trim: true, default: "" }, // consumer name from TNPDCL
    ebLineId: { type: ObjectId, ref: "EbMaster", default: null }, // linked EB line (same SC No)
    mediaId: { type: ObjectId, default: null }, // linked site
    mediaName: { type: String, default: "" },
    status: { type: String, enum: ["Active", "Inactive"], default: "Active" },
    lastFetchedAt: { type: Date, default: null },
    createdBy: { type: String, default: "" },
    createdByUserId: { type: ObjectId, default: null },
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now },
  },
  { versionKey: false },
);

const consumerSchema = new mongoose.Schema(
  {
    name: String, consumerNumber: String, serviceNumber: String, region: String, circle: String, section: String,
    distribution: String, address: String, meterNumber: String, serviceStatus: String, serviceCategory: String,
    tariffCode: String, sanctionedLoad: String,
  },
  { _id: false },
);

const EbTnpdclBillSchema = new mongoose.Schema(
  {
    connectionId: { type: ObjectId, ref: "EbTnpdclConnection", required: true, index: true },
    serviceConnectionNumber: { type: String, required: true, trim: true, index: true },
    ebLineId: { type: ObjectId, default: null },
    periodKey: { type: String, required: true }, // "YYYY-MM" when known, else "<year>-<month text>"
    billMonth: { type: String, default: "" },
    billYear: { type: String, default: "" },
    billDate: { type: String, default: "" }, // as shown by TNPDCL
    billFromDate: { type: String, default: "" }, // YYYY-MM-DD, from the meter assessment dates
    billToDate: { type: String, default: "" },
    units: { type: Number, default: null },
    billAmount: { type: Number, required: true },
    amountSource: { type: String, default: "" }, // duesTotal | duesRow | duesLatestRow
    dueDateText: { type: String, default: "" }, // as shown by TNPDCL
    dueDate: { type: Date, default: null }, // parsed when the format is known
    accountDescription: { type: String, default: "" },
    description: { type: String, default: "" },
    consumer: { type: consumerSchema, default: () => ({}) },
    duesRows: { type: [mongoose.Schema.Types.Mixed], default: [] },
    latestConsumption: { type: mongoose.Schema.Types.Mixed, default: null },
    verification: {
      status: { type: String, enum: ["verified", "warning"], default: "verified" },
      warnings: { type: [String], default: [] },
    },
    source: { type: String, default: "TNPDCL" },
    // original TNPDCL PDF (only when the website links one); kept private in the DB, served via an authenticated API
    pdf: {
      kind: { type: String, enum: ["none", "original"], default: "none" },
      data: { type: Buffer, select: false },
      size: { type: Number, default: 0 },
    },
    fetchStatus: { type: String, enum: ["Fetched"], default: "Fetched" },
    fetchCount: { type: Number, default: 0 }, // $inc on every fetch (1 after the first)
    fetchedAt: { type: Date, default: null },
    fetchedBy: { type: String, default: "" },
    fetchedByUserId: { type: ObjectId, default: null },
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now },
  },
  { versionKey: false },
);
EbTnpdclBillSchema.index({ connectionId: 1, periodKey: 1 }, { unique: true }); // no duplicate bill per period

const EbTnpdclConnection = mongoose.models.EbTnpdclConnection || mongoose.model("EbTnpdclConnection", EbTnpdclConnectionSchema);
const EbTnpdclBill = mongoose.models.EbTnpdclBill || mongoose.model("EbTnpdclBill", EbTnpdclBillSchema);

module.exports = { EbTnpdclConnection, EbTnpdclBill };
