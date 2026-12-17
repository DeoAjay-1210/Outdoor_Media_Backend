// ─────────────────────────────────────────────────────────────
// ✅ NEW — POST /admin/media-detail-list
// One row per face (mediaDetails item), paged. search → mediaCode / mediaName /
// mediaType (case-insensitive, part match). Sorted by mediaCode A → Z.
// Read only; /media-list is unchanged.
// ✅ NEW — excludeEbLines: 1 → faces that already have an EB line (any status) are left out (EB line create form).
// ─────────────────────────────────────────────────────────────
const MediaOnboarding = require("../../../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema");
const LicenseMaster = require("../../../models/Admin/MediaOnboardingSchema/LicenseMasterSchema"); // ✅ NEW — licensePDF
const EbMaster = require("../../../models/Admin/EbMasterSchema/EbMasterSchema"); // ✅ NEW — excludeEbLines
const { successResponse, errorResponse } = require("../../../utils/response");

const escapeRegex = (str) => String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const MAX_COUNT = 500;
const isOn = (v) => v === true || v === 1 || v === "1" || v === "true";

const mediaDetailList = async (req, res) => {
  try {
    const body = { ...(req.query || {}), ...(req.body || {}) };
    const pageIn = parseInt(body.pageNumber, 10);
    const countIn = parseInt(body.count, 10);
    const pageNumber = pageIn > 0 ? pageIn : 1; // missing / 0 / negative → 1
    const count = countIn > 0 ? Math.min(countIn, MAX_COUNT) : 10; // missing / 0 / negative → 10
    const search = String(body.search ?? "").trim();

    const pipeline = [{ $unwind: "$mediaDetails" }];
    // ✅ NEW — EB line create form: hide faces already on an EB line
    if (isOn(body.excludeEbLines)) {
      const taken = await EbMaster.distinct("mediaDetailIds");
      if (taken.length) pipeline.push({ $match: { "mediaDetails._id": { $nin: taken } } });
    }
    if (search) {
      const rx = new RegExp(escapeRegex(search), "i");
      pipeline.push({
        $match: { $or: [{ "mediaDetails.mediaCode": rx }, { "mediaDetails.mediaName": rx }, { "mediaDetails.mediaType": rx }] },
      });
    }
    pipeline.push(
      { $sort: { "mediaDetails.mediaCode": 1, "mediaDetails._id": 1 } },
      {
        $facet: {
          total: [{ $count: "n" }],
          rows: [
            { $skip: (pageNumber - 1) * count },
            { $limit: count },
            // ✅ NEW — face's license PDF (LicenseMaster, one per mediaDetailId); null when none
            {
              $lookup: {
                from: LicenseMaster.collection.name,
                let: { fid: "$mediaDetails._id" },
                pipeline: [{ $match: { $expr: { $eq: ["$mediaDetailId", "$$fid"] } } }, { $project: { _id: 0, licensePDF: 1 } }, { $limit: 1 }],
                as: "licenseDoc",
              },
            },
            {
              $replaceRoot: {
                newRoot: {
                  $mergeObjects: [
                    { mediaId: "$_id", mediaDetailId: "$mediaDetails._id" },
                    "$mediaDetails",
                    { licensePDF: { $ifNull: [{ $arrayElemAt: ["$licenseDoc.licensePDF", 0] }, null] } },
                  ],
                },
              },
            },
            { $project: { _id: 0 } },
          ],
        },
      },
    );

    const [out] = await MediaOnboarding.aggregate(pipeline).collation({ locale: "en", numericOrdering: true });
    const totalCount = out?.total?.[0]?.n || 0;
    return successResponse(
      res,
      "Media detail list fetched successfully",
      {
        pagination: { pageNumber, count, totalCount, totalPages: Math.ceil(totalCount / count) },
        list: out?.rows || [],
      },
      200,
    );
  } catch (error) {
    console.error("mediaDetailList error:", error);
    return errorResponse(res, "Something went wrong while fetching media details", { error: error.message }, 500);
  }
};

module.exports = { mediaDetailList };
