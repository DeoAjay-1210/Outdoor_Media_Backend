// ✅ NEW — License Master status (1 Active / 2 Expiring Soon / 3 Expired / null no date),
// from licenseValidTill only. Saved on license save and refreshed by the daily
// cron (server.js, same pattern as agreementStatusSync): only changed licenses are written.
const IST_OFFSET_MS = 330 * 60000;
const nowIST = () => new Date(Date.now() + IST_OFFSET_MS);
const EXPIRING_SOON_DAYS = 60; // ✅ CHANGED — was 30
const LICENSE_STATUS_NAMES = { 1: "Active", 2: "Expiring Soon", 3: "Expired" };

/** days left = validTill date − today (IST, date only): < 0 → 3, 0..60 → 2, > 60 → 1; no date → null */
const licenseStatusOf = (validTill, today = nowIST()) => {
  if (!validTill) return null;
  const end = new Date(validTill);
  if (Number.isNaN(end.getTime())) return null;
  const day = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  const days = Math.floor((Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()) - day) / 86400000);
  if (days < 0) return 3;
  return days <= EXPIRING_SOON_DAYS ? 2 : 1;
};

/** Refreshes licenseStatus of every license. Returns { checked, updated }. */
async function syncLicenseStatuses(LicenseMaster, today = nowIST()) {
  const docs = await LicenseMaster.find({}, "licenseValidTill licenseStatus").lean();
  const ops = [];
  for (const d of docs) {
    const status = licenseStatusOf(d.licenseValidTill, today);
    if ((d.licenseStatus ?? null) !== status) {
      ops.push({ updateOne: { filter: { _id: d._id }, update: { $set: { licenseStatus: status, licenseStatusUpdatedAt: nowIST() } } } });
    }
  }
  if (ops.length) await LicenseMaster.collection.bulkWrite(ops, { ordered: false });
  return { checked: docs.length, updated: ops.length };
}

module.exports = { licenseStatusOf, syncLicenseStatuses, LICENSE_STATUS_NAMES, EXPIRING_SOON_DAYS };
