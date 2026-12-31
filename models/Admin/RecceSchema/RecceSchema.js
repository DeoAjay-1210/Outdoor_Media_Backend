const mongoose = require("mongoose");
const { nowIST } = require("../../../utils/updatedAt");
const recceSiteSchema = require("./RecceSiteSchema");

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

module.exports = mongoose.model("Recce", recceSchema);
