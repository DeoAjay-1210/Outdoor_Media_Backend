#!/usr/bin/env node
// One-time (License Renewal Application, applicationType 4): a face can now have several
// license applications (one per license cycle), so the old UNIQUE index on
// licenseapplications.mediaDetailId must go. Replaces it with a normal index and adds the
// licenseId index. No document is changed.
//
// Take a backup of the licenseapplications collection first.
//
// Usage:
//   node scripts/migrateLicenseRenewalIndex.js            → dry run (lists the indexes, changes nothing)
//   node scripts/migrateLicenseRenewalIndex.js --apply    → drops the unique index, creates the new ones
require("dotenv").config();
const mongoose = require("mongoose");
const LicenseApplication = require("../models/Admin/MediaOnboardingSchema/LicenseApplicationSchema");

const APPLY = process.argv.includes("--apply");

(async () => {
  await mongoose.connect(process.env.MONGODB_URI);
  const col = LicenseApplication.collection;
  const indexes = await col.indexes();
  console.log("Current indexes:");
  indexes.forEach((i) => console.log(`  ${i.name}  ${JSON.stringify(i.key)}${i.unique ? "  UNIQUE" : ""}`));

  const uniqueFace = indexes.find((i) => i.unique && Object.keys(i.key).length === 1 && i.key.mediaDetailId);
  if (!uniqueFace) {
    console.log("No unique mediaDetailId index — nothing to drop.");
  } else if (!APPLY) {
    console.log(`Dry run: would drop ${uniqueFace.name} and create { mediaDetailId: 1 } + { licenseId: 1 }.`);
  } else {
    await col.dropIndex(uniqueFace.name);
    console.log(`Dropped ${uniqueFace.name}`);
  }
  if (APPLY) {
    await col.createIndex({ mediaDetailId: 1 });
    await col.createIndex({ licenseId: 1 });
    console.log("Created { mediaDetailId: 1 } and { licenseId: 1 }");
    (await col.indexes()).forEach((i) => console.log(`  ${i.name}  ${JSON.stringify(i.key)}${i.unique ? "  UNIQUE" : ""}`));
  }
  await mongoose.disconnect();
})().catch(async (e) => {
  console.error(e.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
