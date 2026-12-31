// ─────────────────────────────────────────────────────────────
// ✅ NEW — EB balance charge names (Charge Name dropdown of the balance request)
//  14  POST /admin/eb-charge-name-list   saved names + names already used in balance requests (no duplicates)
//  15  POST /admin/eb-charge-name        add a name (License & EB Executive / Rental Executive);
//                                        already there (any case / spacing) → that name is returned
// ─────────────────────────────────────────────────────────────
const EbChargeName = require("../../../models/Admin/EbMasterSchema/EbChargeNameSchema");
const EbMaster = require("../../../models/Admin/EbMasterSchema/EbMasterSchema");
const { successResponse, errorResponse } = require("../../../utils/response");
const H = require("../../../utils/licenseFlowHelpers");
const E = require("./ebHelpers");

const { nowIST, badRequest, forbidden, userIdOf } = H;
const fail = (res, error) => errorResponse(res, error.message, null, error.statusCode || 500);
const MAX_LEN = 60;

/** "  Wire  man " → "Wire man"; key → "wire man" */
const cleanName = (v) => String(v ?? "").trim().replace(/\s+/g, " ");
const keyOf = (v) => cleanName(v).toLowerCase();

/** saved names first, then names used in balance requests that are not saved yet; A → Z */
const allNames = async () => {
  const saved = await EbChargeName.find({}, "name nameKey").lean();
  const lines = await EbMaster.find({ balanceRequest: { $ne: null } }, "balanceRequest.items.name earlierBalances.items.name").lean();
  const byKey = new Map();
  (saved || []).forEach((s) => {
    const k = keyOf(s.name); // not nameKey: it stays old when a name is changed in the DB (AE was listed twice)
    if (k && !byKey.has(k)) byKey.set(k, { name: cleanName(s.name), saved: true });
  });
  (lines || []).forEach((l) =>
    [...(l.earlierBalances || []), l.balanceRequest].flatMap((b) => b?.items || []).forEach((it) => {
      const k = keyOf(it?.name);
      if (k && !byKey.has(k)) byKey.set(k, { name: cleanName(it.name), saved: false });
    }),
  );
  return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }));
};

const listEbChargeNames = async (req, res) => {
  try {
    const search = keyOf(req.body?.search);
    const list = (await allNames()).filter((n) => !search || n.name.toLowerCase().includes(search));
    return successResponse(res, "EB charge names", { list, totalCount: list.length }, 200);
  } catch (error) {
    return fail(res, error);
  }
};

const saveEbChargeName = async (req, res) => {
  try {
    if (!E.EB_EDITOR_ROLES.includes(Number(req.user?.userType))) throw forbidden("Only License & EB Executive or Rental Executive can do this");
    const name = cleanName(req.body?.name);
    if (!name) throw badRequest("name is required");
    if (name.length > MAX_LEN) throw badRequest(`name must be at most ${MAX_LEN} characters`);
    const nameKey = name.toLowerCase();
    const existing = (await allNames()).find((n) => n.name.toLowerCase() === nameKey);
    if (existing?.saved) return successResponse(res, "Charge name already exists", { name: existing.name, created: false }, 200);
    // used before but not saved yet → save it with the spelling already in use
    const finalName = existing ? existing.name : name;
    const user = req.user;
    await EbChargeName.create({ name: finalName, nameKey, createdBy: user?.userName || "", createdByUserId: userIdOf(user), createdAt: nowIST() });
    return successResponse(res, "Charge name saved", { name: finalName, created: true }, 200);
  } catch (error) {
    if (error?.code === 11000) return successResponse(res, "Charge name already exists", { name: cleanName(req.body?.name), created: false }, 200);
    return fail(res, error);
  }
};

module.exports = { listEbChargeNames, saveEbChargeName, cleanName, keyOf };
