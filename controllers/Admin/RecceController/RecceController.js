const Recce = require("../../../models/Admin/RecceSchema/RecceSchema");
const { successResponse, errorResponse } = require("../../../utils/response");
const { nowIST } = require("../../../utils/updatedAt");
const Users = require("../../../models/Admin/UserSchema/UserSchema");
const { escapeRegex, isId } = require("../../../utils/licenseFlowHelpers");

/** the dates of a date filter as a query value; null = all time; undefined = custom dates missing or wrong */
const datesOf = ({ datePeriod, fromDate, toDate }) => {
  const now = nowIST(); // the recce dates are stored the same way: the Indian time, in the UTC fields
  const monthStart = (add) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + add, 1));
  if (datePeriod === "Current Month") return { $gte: monthStart(0), $lt: monthStart(1) };
  if (datePeriod === "Previous Month") return { $gte: monthStart(-1), $lt: monthStart(0) };
  if (datePeriod !== "Custom Date Range") return null;
  const from = new Date(`${fromDate}T00:00:00Z`);
  const to = new Date(`${toDate}T00:00:00Z`);
  if (!(to >= from)) return undefined;
  to.setUTCDate(to.getUTCDate() + 1);
  return { $gte: from, $lt: to };
};

// GET /admin/recce/list
const getRecceList = async (req, res) => {
  try {
    const {
      tab = "recce_list", // 'recce_list' | 'my_drafts'
      datePeriod = "Current Month",
      fromDate, // "YYYY-MM-DD", both days included — only for "Custom Date Range"
      toDate,
      status = "All",
      currentStep = "All",
      search = "",
      page = 1,
      limit = 8,
    } = req.body || {};

    const own = Recce.ownedBy(req.user);
    const query = { ...own };

    // Tab filter & Date Period filter rule:
    // If viewing 'my_drafts', show all drafts regardless of date period.
    // If viewing 'recce_list', apply status, currentStep, and datePeriod filters.
    if (tab === "my_drafts") {
      query.$or = [{ isDraft: true }, { status: "Draft" }];
    } else {
      // Status filter
      if (status && status !== "All") {
        query.status = status;
      }

      // Current Step filter
      if (currentStep && currentStep !== "All") {
        query.currentStep = currentStep;
      }

      // Date Period filter
      const dates = datesOf({ datePeriod, fromDate, toDate });
      if (dates === undefined) return errorResponse(res, "Select the from and to date", null, 400);
      if (dates) query.lastUpdated = dates;
    }

    // Search query (applies to both tabs if search text is entered)
    if (search && search.trim() !== "") {
      const searchRegex = new RegExp(search.trim(), "i");
      query.$and = query.$and || [];
      query.$and.push({
        $or: [{ siteName: searchRegex }, { location: searchRegex }],
      });
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.max(1, parseInt(limit, 10) || 8);
    const skip = (pageNum - 1) * limitNum;

    const [totalRecords, items, draftsCount] = await Promise.all([
      Recce.countDocuments(query),
      Recce.find(query)
        .sort({ lastUpdated: -1 })
        .skip(skip)
        .limit(limitNum)
        .lean(),
      Recce.countDocuments({ ...own, $or: [{ isDraft: true }, { status: "Draft" }] }),
    ]);

    const totalPages = Math.ceil(totalRecords / limitNum) || 1;
    const startIndex = totalRecords === 0 ? 0 : skip + 1;
    const endIndex = Math.min(skip + limitNum, totalRecords);

    return successResponse(res, "Recce list retrieved successfully", {
      items,
      pagination: {
        currentPage: pageNum,
        pageSize: limitNum,
        totalPages,
        totalRecords,
        startIndex,
        endIndex,
      },
      draftsCount,
    });
  } catch (err) {
    console.error("Recce List Error:", err);
    return errorResponse(res, "Failed to retrieve Recce list", null, 500);
  }
};

// ─────────────────────────────────────────────────────────────
// POST /admin/recce/master — Recce Master of the Rental Manager (2) and the CMD (3): the recces of every Site Executive.
// Body: executive (user id), datePeriod, fromDate, toDate, dateBy ("created" | "submitted"), status (a stage, see below),
//       currentStep, state, city, boardType, search, page, limit
// data: items, pagination, users (recces of each Site Executive by status: filter and cards), places + boardTypes (for the filters)
// ─────────────────────────────────────────────────────────────
const WAITING_MANAGER = "Waiting for Rental Manager";
const WAITING_CMD = "Waiting for CMD";
const MANAGER_APPROVED = { $elemMatch: { role: 2, status: "Approved" } };

/** the status, and for a submitted recce who has to approve it now */
const stageOf = (r) => {
  if (r.status === "Rejected") return "Not Interested"; // no landlord wants to give the site; an approval has no reject
  if (r.status !== "Pending Approval") return r.status;
  return r.approvalSteps?.some((s) => s.role === 2 && s.status === "Approved") ? WAITING_CMD : WAITING_MANAGER;
};
const stageQuery = (stage) => {
  if (!stage || stage === "All") return {};
  if (stage === WAITING_CMD) return { status: "Pending Approval", approvalSteps: MANAGER_APPROVED };
  if (stage === WAITING_MANAGER) return { status: "Pending Approval", approvalSteps: { $not: MANAGER_APPROVED } };
  return { status: stage };
};

const masterItem = (r, user) => ({
  _id: r._id,
  siteName: r.siteName,
  location: r.location,
  noOfSites: r.noOfSites,
  photo: r.sites?.find((s) => s.frontViewUrl)?.frontViewUrl || "",
  boardTypes: [...new Set((r.sites || []).map((s) => s.boardType).filter(Boolean))],
  areaSqFt: (r.sites || []).reduce((t, s) => t + (s.areaSqFt || 0), 0),
  landlords: (r.landlords || []).map((l) => l.name).filter(Boolean),
  finalRent: r.negotiation?.finalRent || 0,
  rentPeriod: r.negotiation?.rentPeriod || "",
  advanceAmount: r.negotiation?.advanceAmount || 0,
  currentStep: r.currentStep,
  stage: stageOf(r),
  executive: user?.userName || "",
  createdAt: r.createdAt,
  submittedAt: r.advance?.submittedAt || null,
});

const getRecceMaster = async (req, res) => {
  try {
    if (![2, 3].includes(Number(req.user?.userType))) return errorResponse(res, "Only Rental Manager or CMD can open Recce Master", null, 403);
    const { executive, dateBy, status, currentStep, state, city, boardType, search, page = 1, limit = 10 } = req.body || {};
    if (executive && !isId(executive)) return errorResponse(res, "executive is not valid", null, 400);

    // filters of the counts; the list adds the user and the status
    const base = {};
    const dates = datesOf(req.body || {});
    if (dates === undefined) return errorResponse(res, "Select the from and to date", null, 400);
    if (dates) base[dateBy === "submitted" ? "advance.submittedAt" : "createdAt"] = dates;
    if (currentStep && currentStep !== "All") base.currentStep = currentStep;
    const site = Object.fromEntries(Object.entries({ state, city, boardType }).filter(([, v]) => v)); // all of one site
    if (Object.keys(site).length) base.sites = { $elemMatch: site };
    if (String(search || "").trim()) {
      const rx = new RegExp(escapeRegex(String(search).trim()), "i");
      base.$or = ["siteName", "location", "sites.siteName", "sites.address", "sites.landmark", "landlords.name", "landlords.phone"].map((k) => ({ [k]: rx }));
    }
    const query = { ...base, ...(executive ? { createdUser: executive } : {}), ...stageQuery(status) };

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 10));
    const [totalRecords, rows, all, kinds] = await Promise.all([
      Recce.countDocuments(query),
      Recce.find(query).sort({ lastUpdated: -1 }).skip((pageNum - 1) * limitNum).limit(limitNum).lean(),
      Recce.find(base).select("createdUser status noOfSites approvalSteps").lean(),
      Recce.aggregate([{ $unwind: "$sites" }, { $group: { _id: { state: "$sites.state", city: "$sites.city", boardType: "$sites.boardType" } } }]),
    ]);

    // every Site Executive is listed, also one without a recce in these dates
    const people = await Users.find({ $or: [{ userType: 7 }, { _id: { $in: [...rows, ...all].map((r) => r.createdUser).filter(Boolean) } }] }).select("userName").lean();
    const userOf = new Map(people.map((u) => [String(u._id), u]));
    const users = new Map(people.map((u) => [String(u._id), { userId: u._id, name: u.userName, recces: 0, sites: 0, stages: {} }]));
    for (const r of all) {
      const id = String(r.createdUser || "");
      if (!users.has(id)) users.set(id, { userId: id, name: "Deleted user", recces: 0, sites: 0, stages: {} });
      const u = users.get(id);
      const stage = stageOf(r);
      u.recces += 1;
      u.sites += r.noOfSites || 0;
      u.stages[stage] = (u.stages[stage] || 0) + 1;
    }

    const places = [...new Map(kinds.map(({ _id: k }) => [`${k.state}|${k.city}`, { state: k.state || "", city: k.city || "" }])).values()];
    return successResponse(res, "Recce Master", {
      items: rows.map((r) => masterItem(r, userOf.get(String(r.createdUser)))),
      pagination: { currentPage: pageNum, pageSize: limitNum, totalPages: Math.ceil(totalRecords / limitNum) || 1, totalRecords },
      users: [...users.values()].sort((a, b) => b.recces - a.recces || a.name.localeCompare(b.name)),
      places: places.sort((a, b) => a.state.localeCompare(b.state) || a.city.localeCompare(b.city)),
      boardTypes: [...new Set(kinds.map((k) => k._id.boardType).filter(Boolean))].sort(),
    });
  } catch (err) {
    console.error("Recce Master Error:", err);
    return errorResponse(res, "Failed to load Recce Master", null, 500);
  }
};

module.exports = {
  getRecceList,
  getRecceMaster,
};
