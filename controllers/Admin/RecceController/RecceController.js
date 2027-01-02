const Recce = require("../../../models/Admin/RecceSchema/RecceSchema");
const { successResponse, errorResponse } = require("../../../utils/response");
const { nowIST } = require("../../../utils/updatedAt");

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
      const now = nowIST(); // lastUpdated is stored the same way: the Indian time, in the UTC fields
      const monthStart = (add) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + add, 1));
      if (datePeriod === "Current Month") {
        query.lastUpdated = { $gte: monthStart(0), $lt: monthStart(1) };
      } else if (datePeriod === "Previous Month") {
        query.lastUpdated = { $gte: monthStart(-1), $lt: monthStart(0) };
      } else if (datePeriod === "Custom Date Range") {
        const from = new Date(`${fromDate}T00:00:00Z`);
        const to = new Date(`${toDate}T00:00:00Z`);
        if (!(to >= from)) return errorResponse(res, "Select the from and to date", null, 400);
        to.setUTCDate(to.getUTCDate() + 1);
        query.lastUpdated = { $gte: from, $lt: to };
      }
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

module.exports = {
  getRecceList,
};
