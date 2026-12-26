// ─────────────────────────────────────────────────────────────
// ✅ NEW — saved person names of the "Other Amount" distribution (license amount request)
//   POST /admin/license-distribution-name-list  { search?, pageNumber?, count? }      → { list, pagination }
//   POST /admin/license-distribution-name       { name, licenseDistributionNameId? } → create / rename
// Names used in a saved amount request distribution are also remembered automatically
// (see rememberDistributionNames, called from LicenseFlowController).
// ─────────────────────────────────────────────────────────────
const LicenseDistributionName = require("../../../../models/Admin/MediaOnboardingSchema/LicenseDistributionNameSchema");
const { successResponse, errorResponse } = require("../../../../utils/response");
const H = require("../../../../utils/licenseFlowHelpers");

const { nowIST, badRequest, notFound, isId, isSent, userIdOf, escapeRegex } = H;

const fail = (res, error) => errorResponse(res, error.message, null, error.statusCode || 500);
const cleanName = (v) => String(v ?? "").trim().replace(/\s+/g, " ");

const toNameResponse = (doc) => {
  const n = doc && doc.toObject ? doc.toObject() : doc;
  if (!n) return null;
  return {
    licenseDistributionNameId: n._id,
    name: n.name || "",
    usageCount: n.usageCount || 0,
    lastUsedAt: n.lastUsedAt || null,
    createdBy: n.createdBy || "",
    createdAt: n.createdAt || null,
    updatedAt: n.updatedAt || null,
  };
};

// ─────────────────────────────────────────────────────────────
// POST /admin/license-distribution-name-list
// ─────────────────────────────────────────────────────────────
const listDistributionNames = async (req, res) => {
  try {
    const body = req.body || {};
    const pageNumber = Math.max(1, Number(body.pageNumber) || 1);
    const count = Math.min(100, Math.max(1, Number(body.count) || 50));
    const search = cleanName(body.search);
    const filter = search ? { name: new RegExp(escapeRegex(search), "i") } : {};

    const [list, total] = await Promise.all([
      LicenseDistributionName.find(filter)
        .sort({ lastUsedAt: -1, updatedAt: -1, nameKey: 1 })
        .skip((pageNumber - 1) * count)
        .limit(count)
        .lean(),
      LicenseDistributionName.countDocuments(filter),
    ]);

    return successResponse(
      res,
      "Distribution names",
      {
        list: list.map(toNameResponse),
        pagination: { pageNumber, count, total, totalPages: Math.ceil(total / count) || 0 },
      },
      200,
    );
  } catch (error) {
    return fail(res, error);
  }
};

// ─────────────────────────────────────────────────────────────
// POST /admin/license-distribution-name (create / rename)
// ─────────────────────────────────────────────────────────────
const saveDistributionName = async (req, res) => {
  try {
    const body = req.body || {};
    const name = cleanName(body.name);
    if (!name) throw badRequest("name is required");
    if (name.length > 100) throw badRequest("name must be 100 characters or less");
    const nameKey = name.toLowerCase();
    const user = req.user;
    const now = nowIST();

    // ── rename ──
    if (isSent(body.licenseDistributionNameId)) {
      if (!isId(body.licenseDistributionNameId)) throw badRequest("licenseDistributionNameId is invalid");
      const doc = await LicenseDistributionName.findById(body.licenseDistributionNameId);
      if (!doc) throw notFound("Name not found");
      if (await LicenseDistributionName.exists({ nameKey, _id: { $ne: doc._id } })) throw badRequest("This name is already saved");
      Object.assign(doc, { name, nameKey, updatedBy: user?.userName || "", updatedAt: now });
      await doc.save();
      return successResponse(res, "Name updated", toNameResponse(doc), 200);
    }

    // ── create (same name, any case → returns the saved one) ──
    const existing = await LicenseDistributionName.findOne({ nameKey });
    if (existing) return successResponse(res, "Name already saved", toNameResponse(existing), 200);

    let doc;
    try {
      doc = await LicenseDistributionName.create({
        name,
        nameKey,
        createdBy: user?.userName || "",
        createdByUserId: userIdOf(user),
        createdAt: now,
        updatedBy: user?.userName || "",
        updatedAt: now,
      });
    } catch (e) {
      if (e?.code === 11000) {
        const dup = await LicenseDistributionName.findOne({ nameKey });
        if (dup) return successResponse(res, "Name already saved", toNameResponse(dup), 200);
      }
      throw e;
    }
    return successResponse(res, "Name saved", toNameResponse(doc), 200);
  } catch (error) {
    return fail(res, error);
  }
};

/**
 * Remembers the distribution person names of saved otherAmounts
 * ([{ distribution: [{ name }] }]) so they can be picked next time.
 * Best effort: never fails the amount request.
 */
const rememberDistributionNames = async (otherAmounts, user) =>
  rememberNames(
    (otherAmounts || []).flatMap((p) => (p?.distribution || []).map((d) => d?.name)),
    user,
  );

/**
 * ✅ NEW — remembers the added persons of an Other Amounts request (common for every site),
 * so they can be picked in the "Add Person" dialog of any other site. Default persons
 * (AE, AEE, …) are not stored. Best effort: never fails the request.
 */
const rememberOtherAmountPersons = async (persons, user) =>
  rememberNames((persons || []).filter((p) => p && !p.isDefault).map((p) => p.name), user);

const rememberNames = async (rawNames, user) => {
  try {
    const now = nowIST();
    const names = new Map();
    (rawNames || []).forEach((n) => {
      const name = cleanName(n);
      if (name) names.set(name.toLowerCase(), name);
    });
    const ops = [...names.entries()].map(([nameKey, name]) => ({
      updateOne: {
        filter: { nameKey },
        update: {
          $set: { lastUsedAt: now, updatedBy: user?.userName || "", updatedAt: now },
          $inc: { usageCount: 1 },
          $setOnInsert: { name, createdBy: user?.userName || "", createdByUserId: userIdOf(user), createdAt: now },
        },
        upsert: true,
      },
    }));
    if (ops.length) await LicenseDistributionName.bulkWrite(ops, { ordered: false });
  } catch (e) {
    console.error("rememberNames failed:", e?.message || e);
  }
};

module.exports = { listDistributionNames, saveDistributionName, rememberDistributionNames, rememberOtherAmountPersons };
