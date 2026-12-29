// Site Excel upload: every new face gets an _id, and a face uploaded again keeps its own. bulkWrite stubbed — no DB.
const test = require("node:test");
const assert = require("node:assert");
const XLSX = require("xlsx");
const Media = require("../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema");
const { uploadExcel } = require("../controllers/Admin/MediaOnboardingController/MediaOnboardingController");

test("uploaded faces carry unique ids into the merge", async () => {
  const row = (code) => ({ State: "TN", City: "Chennai", "Media Name": code, "Media Code": code, "Media Type": "Hoarding", Width: 20, Height: 10, "Site Code": "S1" });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet([row("A"), row("B")]), "S");
  const real = Media.bulkWrite;
  let ops;
  Media.bulkWrite = async (o) => ((ops = o), { upsertedCount: 1, matchedCount: 0 });
  try {
    const res = { status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    await uploadExcel({ file: { buffer: XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) } }, res);
    assert.strictEqual(res.code, 200, JSON.stringify(res.body));
  } finally {
    Media.bulkWrite = real;
  }
  const merged = ops[0].updateOne.update[0].$set._mergedDetails;
  const details = merged.$let.in.$concatArrays[1].$filter.input;
  assert.deepStrictEqual(details.map((d) => d.mediaCode), ["A", "B"]);
  assert.strictEqual(new Set(details.map((d) => String(d._id))).size, 2);
  assert.ok(details.every((d) => d._id._bsontype === "ObjectId"));
  // the existing _id wins over the uploaded one
  assert.match(JSON.stringify(merged), /"_id":\{"\$ifNull":\["\$\$e\._id","\$\$match\._id"\]\}/);
});
