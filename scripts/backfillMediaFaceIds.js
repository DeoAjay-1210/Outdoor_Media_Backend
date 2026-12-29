// Gives an _id to the site faces (mediaonboardings.mediaDetails[]) that the old Excel upload saved without one.
// Such a face cannot be selected in the EB application ("Select at least one face (mediaDetailIds)").
//   node scripts/backfillMediaFaceIds.js           → dry run: lists them, changes nothing
//   node scripts/backfillMediaFaceIds.js --apply   → adds the ids (only the missing _id; nothing else changes)
require("dotenv").config({ quiet: true });
const mongoose = require("mongoose");
const Media = require("../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema");

const APPLY = process.argv.includes("--apply");

(async () => {
  await mongoose.connect(process.env.MONGO_URI || process.env.MONGODB_URI || process.env.DB_URL || process.env.MONGO_URL);
  const sites = await Media.collection
    .find({ mediaDetails: { $elemMatch: { _id: null } } }, { projection: { siteCode: 1, "mediaDetails._id": 1, "mediaDetails.mediaCode": 1, "mediaDetails.mediaName": 1 } })
    .toArray();
  let found = 0;
  let fixed = 0;
  for (const site of sites) {
    for (const [i, face] of site.mediaDetails.entries()) {
      if (face._id != null) continue;
      found++;
      console.log(`${site._id}  ${face.mediaCode}  ${face.mediaName}`);
      if (!APPLY) continue;
      // same position, same face, still without an id → never touches a face changed meanwhile
      const r = await Media.collection.updateOne(
        { _id: site._id, [`mediaDetails.${i}.mediaCode`]: face.mediaCode, [`mediaDetails.${i}._id`]: null },
        { $set: { [`mediaDetails.${i}._id`]: new mongoose.Types.ObjectId() } },
      );
      fixed += r.modifiedCount;
    }
  }
  console.log(APPLY ? `Faces without id: ${found}, fixed: ${fixed}` : `Faces without id: ${found} (dry run, nothing changed; use --apply)`);
})()
  .catch((e) => {
    console.error("Failed:", e.message.replace(/\/\/[^@]*@/, "//***@"));
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
