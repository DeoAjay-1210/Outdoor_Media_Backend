const Recce = require("../../../models/Admin/RecceSchema/RecceSchema");
const { successResponse, errorResponse } = require("../../../utils/response");

// GET /admin/recce/list
const getRecceList = async (req, res) => {
  try {
    const {
      tab = "recce_list", // 'recce_list' | 'my_drafts'
      datePeriod = "Current Month",
      status = "All",
      currentStep = "All",
      search = "",
      page = 1,
      limit = 8,
    } = req.body || {};

    const query = {};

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
      const now = new Date();
      if (datePeriod === "Current Month") {
        const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
        const endOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59);
        query.lastUpdated = { $gte: startOfMonth, $lte: endOfMonth };
      } else if (datePeriod === "Previous Month") {
        const startOfPrevMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
        const endOfPrevMonth = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59);
        query.lastUpdated = { $gte: startOfPrevMonth, $lte: endOfPrevMonth };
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
      Recce.countDocuments({ $or: [{ isDraft: true }, { status: "Draft" }] }),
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
