// ─────────────────────────────────────────────────────────────
// ✅ NEW — EB balance charge names (master list, collection "ebchargenames").
// The Charge Name dropdown of the balance request picks from this list, so the same charge
// (e.g. "Wireman", "AE") is written the same way on every EB line. New names are added from the popup.
// nameKey = lower-case name with single spaces → no duplicates like "Wireman" / "wireman ".
// ─────────────────────────────────────────────────────────────
const mongoose = require("mongoose");

const EbChargeNameSchema = new mongoose.Schema(
  {
    name: { type: String, trim: true, required: true },
    nameKey: { type: String, trim: true, required: true, unique: true },
    createdBy: { type: String, default: "" },
    createdByUserId: { type: mongoose.Schema.Types.ObjectId, default: null },
    createdAt: { type: Date, default: null },
  },
  { versionKey: false, collection: "ebchargenames" },
);

module.exports = mongoose.model("EbChargeName", EbChargeNameSchema);
