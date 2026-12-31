const Recce = require("../../../models/Admin/RecceSchema/RecceSchema");
const { successResponse, errorResponse } = require("../../../utils/response");

// Seed initial sample dataset matching reference screenshot if collection is empty
const seedInitialRecceData = async (userId) => {
  const count = await Recce.countDocuments();
  if (count > 0) return;

  const now = new Date();
  const sampleItems = [
    {
      siteName: "Anna Salai – Hoarding",
      location: "Chennai",
      noOfSites: 2,
      currentStep: "Agreement",
      status: "In Progress",
      isDraft: false,
      lastUpdated: new Date("2026-12-29T11:20:00"),
    },
    {
      siteName: "RK Nagar – Wall",
      location: "Madurai",
      noOfSites: 1,
      currentStep: "Negotiation",
      status: "In Progress",
      isDraft: false,
      lastUpdated: new Date("2026-12-28T17:40:00"),
    },
    {
      siteName: "Velachery – Unipole",
      location: "Chennai",
      noOfSites: 1,
      currentStep: "Landlord",
      status: "Follow-up",
      isDraft: false,
      lastUpdated: new Date("2026-12-28T14:15:00"),
    },
    {
      siteName: "BS Periyar – Digital",
      location: "Coimbatore",
      noOfSites: 1,
      currentStep: "Site Capture",
      status: "Draft",
      isDraft: true,
      lastUpdated: new Date("2026-12-27T09:30:00"),
    },
    {
      siteName: "Gandhipuram – Hoarding",
      location: "Coimbatore",
      noOfSites: 3,
      currentStep: "Advance Request",
      status: "In Progress",
      isDraft: false,
      lastUpdated: new Date("2026-12-27T16:10:00"),
    },
    {
      siteName: "KK Nagar – Wall Graphic",
      location: "Madurai",
      noOfSites: 1,
      currentStep: "Agreement",
      status: "In Progress",
      isDraft: false,
      lastUpdated: new Date("2026-12-26T11:00:00"),
    },
    {
      siteName: "Avinashi Road – Hoarding",
      location: "Coimbatore",
      noOfSites: 2,
      currentStep: "Negotiation",
      status: "In Progress",
      isDraft: false,
      lastUpdated: new Date("2026-12-26T09:45:00"),
    },
    {
      siteName: "T. Nagar – Hoarding",
      location: "Chennai",
      noOfSites: 1,
      currentStep: "Landlord",
      status: "Follow-up",
      isDraft: false,
      lastUpdated: new Date("2026-12-25T15:20:00"),
    },
    // Page 2 samples
    {
      siteName: "OMR Expressway – Gantry",
      location: "Chennai",
      noOfSites: 2,
      currentStep: "Site Capture",
      status: "Draft",
      isDraft: true,
      lastUpdated: new Date("2026-12-24T18:10:00"),
    },
    {
      siteName: "Mount Road – Pillar Wrap",
      location: "Chennai",
      noOfSites: 4,
      currentStep: "Advance Request",
      status: "Pending Approval",
      isDraft: false,
      lastUpdated: new Date("2026-12-24T14:30:00"),
    },
    {
      siteName: "Trichy Road – Bus Shelter",
      location: "Coimbatore",
      noOfSites: 1,
      currentStep: "Agreement",
      status: "Approved",
      isDraft: false,
      lastUpdated: new Date("2026-12-23T11:15:00"),
    },
    {
      siteName: "Bypass Junction – Billboard",
      location: "Madurai",
      noOfSites: 2,
      currentStep: "Negotiation",
      status: "Rejected",
      isDraft: false,
      lastUpdated: new Date("2026-12-22T16:40:00"),
    },
    {
      siteName: "Adyar Signal – LED Screen",
      location: "Chennai",
      noOfSites: 1,
      currentStep: "Landlord",
      status: "In Progress",
      isDraft: false,
      lastUpdated: new Date("2026-12-21T10:00:00"),
    },
    {
      siteName: "RSPuram Main – Arch",
      location: "Coimbatore",
      noOfSites: 1,
      currentStep: "Agreement",
      status: "Pending Approval",
      isDraft: false,
      lastUpdated: new Date("2026-12-20T12:30:00"),
    },
    {
      siteName: "Mattuthavani – Pole Kiosk",
      location: "Madurai",
      noOfSites: 5,
      currentStep: "Advance Request",
      status: "Approved",
      isDraft: false,
      lastUpdated: new Date("2026-12-19T09:20:00"),
    },
    {
      siteName: "ECR Tollgate – Branding",
      location: "Chennai",
      noOfSites: 2,
      currentStep: "Negotiation",
      status: "Follow-up",
      isDraft: false,
      lastUpdated: new Date("2026-12-18T17:00:00"),
    },
    // Page 3 samples
    {
      siteName: "Airport Flyover – Unipole",
      location: "Chennai",
      noOfSites: 1,
      currentStep: "Agreement",
      status: "Approved",
      isDraft: false,
      lastUpdated: new Date("2026-12-17T15:45:00"),
    },
    {
      siteName: "Saravanampatti – Hoarding",
      location: "Coimbatore",
      noOfSites: 2,
      currentStep: "Landlord",
      status: "In Progress",
      isDraft: false,
      lastUpdated: new Date("2026-12-16T14:10:00"),
    },
    {
      siteName: "Anna Nagar Tower – Wall",
      location: "Madurai",
      noOfSites: 1,
      currentStep: "Site Capture",
      status: "In Progress",
      isDraft: false,
      lastUpdated: new Date("2026-12-15T11:50:00"),
    },
    {
      siteName: "Guindy Industrial – Bridge",
      location: "Chennai",
      noOfSites: 3,
      currentStep: "Advance Request",
      status: "In Progress",
      isDraft: false,
      lastUpdated: new Date("2026-12-14T16:25:00"),
    },
    {
      siteName: "Singanallur – Digital Kiosk",
      location: "Coimbatore",
      noOfSites: 1,
      currentStep: "Negotiation",
      status: "Follow-up",
      isDraft: false,
      lastUpdated: new Date("2026-12-13T10:15:00"),
    },
    {
      siteName: "Simmakkal – Wall Painting",
      location: "Madurai",
      noOfSites: 2,
      currentStep: "Agreement",
      status: "In Progress",
      isDraft: false,
      lastUpdated: new Date("2026-12-12T13:40:00"),
    },
    {
      siteName: "Porur Junction – Gantry",
      location: "Chennai",
      noOfSites: 1,
      currentStep: "Landlord",
      status: "In Progress",
      isDraft: false,
      lastUpdated: new Date("2026-12-11T09:05:00"),
    },
    {
      siteName: "Peelamedu – Hoarding",
      location: "Coimbatore",
      noOfSites: 2,
      currentStep: "Advance Request",
      status: "Approved",
      isDraft: false,
      lastUpdated: new Date("2026-12-10T17:30:00"),
    },
  ];

  await Recce.insertMany(
    sampleItems.map((item) => ({ ...item, createdUser: userId || null }))
  );
};

// GET /admin/recce/list
const getRecceList = async (req, res) => {
  try {
    await seedInitialRecceData(req.user?.userId);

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

    // Tab filter
    if (tab === "my_drafts") {
      query.$or = [{ isDraft: true }, { status: "Draft" }];
    }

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

    // Search query
    if (search && search.trim().isNotEmpty !== false && search.trim() !== "") {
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
