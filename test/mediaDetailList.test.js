// ✅ NEW — POST /admin/media-detail-list: face rows, paging, search (mediaCode / mediaName / mediaType). No DB.
const test = require("node:test");
const assert = require("node:assert");
const MediaOnboarding = require("../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema");
const { mediaDetailList } = require("../controllers/Admin/MediaOnboardingController/MediaDetailListController");

const mockRes = () => {
  const r = { status(c) { r.code = c; return r; }, json(j) { r.body = j; return r; } };
  return r;
};
const run = async (body, result = [{ total: [{ n: 23 }], rows: [{ mediaId: "m1", mediaDetailId: "d1", mediaCode: "ADINMDU050" }] }]) => {
  let pipeline = null;
  const orig = MediaOnboarding.aggregate;
  MediaOnboarding.aggregate = (p) => { pipeline = p; return { collation: async () => result }; };
  try {
    const res = mockRes();
    await mediaDetailList({ body }, res);
    return { res, pipeline };
  } finally { MediaOnboarding.aggregate = orig; }
};

test("MD1 paging + face rows; no search → no $match", async () => {
  const { res, pipeline } = await run({ pageNumber: 3, count: 10 });
  assert.strictEqual(res.code, 200);
  assert.deepStrictEqual(res.body.data.pagination, { pageNumber: 3, count: 10, totalCount: 23, totalPages: 3 });
  assert.strictEqual(res.body.data.list[0].mediaDetailId, "d1");
  assert.deepStrictEqual(pipeline[0], { $unwind: "$mediaDetails" });
  assert.ok(!pipeline.some((s) => s.$match));
  const rows = pipeline.find((s) => s.$facet).$facet.rows;
  assert.deepStrictEqual(rows.slice(0, 2), [{ $skip: 20 }, { $limit: 10 }]);
});

test("MD2 search → mediaCode / mediaName / mediaType only, regex escaped, case-insensitive", async () => {
  const { pipeline } = await run({ search: "  mdu(1  " });
  const or = pipeline.find((s) => s.$match).$match.$or;
  assert.deepStrictEqual(or.map((c) => Object.keys(c)[0]), ["mediaDetails.mediaCode", "mediaDetails.mediaName", "mediaDetails.mediaType"]);
  const rx = or[0]["mediaDetails.mediaCode"];
  assert.ok(rx.flags.includes("i"));
  assert.ok(rx.test("ADIN-MDU(1)"));
});

test("MD4 licensePDF from LicenseMaster by mediaDetailId (null when none), after paging", async () => {
  const { pipeline } = await run({ pageNumber: 1, count: 10 });
  const rows = pipeline.find((s) => s.$facet).$facet.rows;
  const lk = rows[2].$lookup;
  assert.strictEqual(lk.from, require("../models/Admin/MediaOnboardingSchema/LicenseMasterSchema").collection.name);
  assert.deepStrictEqual(lk.let, { fid: "$mediaDetails._id" });
  const merge = rows[3].$replaceRoot.newRoot.$mergeObjects;
  assert.deepStrictEqual(merge[2], { licensePDF: { $ifNull: [{ $arrayElemAt: ["$licenseDoc.licensePDF", 0] }, null] } });
});

test("MD3 defaults, bad values, empty result", async () => {
  let { res } = await run({ pageNumber: "x", count: -4 }, [{ total: [], rows: [] }]);
  assert.deepStrictEqual(res.body.data, { pagination: { pageNumber: 1, count: 10, totalCount: 0, totalPages: 0 }, list: [] });
  ({ res } = await run({ count: 100000 }));
  assert.strictEqual(res.body.data.pagination.count, 500);
});

// ✅ NEW — EB line create form: excludeEbLines hides faces already on an EB line
test("MD5 excludeEbLines → $nin of EB line faces right after $unwind; off by default", async () => {
  const EbMaster = require("../models/Admin/EbMasterSchema/EbMasterSchema");
  const orig = EbMaster.distinct;
  let asked = null;
  EbMaster.distinct = async (field) => { asked = field; return ["f1", "f2"]; };
  try {
    let { pipeline } = await run({ search: "gem", excludeEbLines: 1 });
    assert.strictEqual(asked, "mediaDetailIds");
    assert.deepStrictEqual(pipeline[1], { $match: { "mediaDetails._id": { $nin: ["f1", "f2"] } } });
    asked = null;
    ({ pipeline } = await run({ search: "gem" }));
    assert.strictEqual(asked, null); // not asked when the flag is off (License search unchanged)
    assert.ok(!pipeline.some((s) => s.$match && s.$match["mediaDetails._id"]));
    EbMaster.distinct = async () => [];
    ({ pipeline } = await run({ excludeEbLines: "true" }));
    assert.ok(!pipeline.some((s) => s.$match)); // no EB lines yet → nothing to exclude
  } finally { EbMaster.distinct = orig; }
});
