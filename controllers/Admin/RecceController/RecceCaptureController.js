const Recce = require("../../../models/Admin/RecceSchema/RecceSchema");
const { successResponse, errorResponse } = require("../../../utils/response");
const { nowIST } = require("../../../utils/updatedAt");

// SAVE STEP 01: SITE CAPTURE
const saveStep1 = async (req, res) => {
  try {
    let sitesData = [];
    const rawSites = req.body.sites || req.body.data;

    if (typeof rawSites === "string") {
      try {
        sitesData = JSON.parse(rawSites);
      } catch (e) {
        return errorResponse(res, "Invalid sites JSON format", null, 400);
      }
    } else if (Array.isArray(rawSites)) {
      sitesData = rawSites;
    }

    if (!sitesData || sitesData.length === 0) {
      return errorResponse(res, "At least one site is required for Step 01 Site Capture", null, 400);
    }

    const processFileFn = req.processFile;
    const files = req.files || [];

    // Process files for each site index if uploaded via multipart
    for (let i = 0; i < sitesData.length; i++) {
      const site = sitesData[i];

      // Check for frontView file for index i
      const frontFile = files.find((f) => f.fieldname === `frontView_${i}` || f.fieldname === `frontView[${i}]`);
      if (frontFile && processFileFn) {
        try {
          const processed = await processFileFn(frontFile);
          if (processed && processed.url) {
            site.frontViewUrl = processed.url;
          }
        } catch (err) {
          console.error(`Failed to process frontView for site ${i}:`, err);
        }
      }

      // Check for additional images for index i
      const addFiles = files.filter(
        (f) =>
          f.fieldname === `additionalImages_${i}` ||
          f.fieldname === `additionalImages[${i}]` ||
          f.fieldname.startsWith(`additionalImages_${i}_`) ||
          f.fieldname.startsWith(`additionalImages[${i}]`)
      );

      if (addFiles.length > 0 && processFileFn) {
        site.additionalImageUrls = site.additionalImageUrls || [];
        for (const af of addFiles) {
          try {
            const processed = await processFileFn(af);
            if (processed && processed.url) {
              site.additionalImageUrls.push(processed.url);
            }
          } catch (err) {
            console.error(`Failed to process additional image for site ${i}:`, err);
          }
        }
      }

      // Validate mandatory fields for each site
      if (!site.siteName) return errorResponse(res, `Site Name is required for Site ${i + 1}`, null, 400);
      if (!site.state) return errorResponse(res, `State is required for Site ${i + 1}`, null, 400);
      if (!site.city) return errorResponse(res, `City is required for Site ${i + 1}`, null, 400);
      if (!site.address) return errorResponse(res, `Address is required for Site ${i + 1}`, null, 400);
      if (!site.boardType) return errorResponse(res, `Board Type is required for Site ${i + 1}`, null, 400);
      if (!site.light) return errorResponse(res, `Light is required for Site ${i + 1}`, null, 400);
      if (Number(site.widthFt) <= 0 || Number(site.heightFt) <= 0) {
        return errorResponse(res, `Valid dimensions (width and height) are required for Site ${i + 1}`, null, 400);
      }
      if (!site.frontViewUrl) {
        return errorResponse(res, `Front View photo is mandatory for Site ${i + 1}`, null, 400);
      }

      // Calculate area
      const w = Number(site.widthFt) || 0;
      const h = Number(site.heightFt) || 0;
      site.areaSqFt = w * h;
    }

    const recceId = req.body.recceId || req.body.id;
    let recceDoc = null;

    if (recceId && recceId !== "new" && recceId.length === 24) {
      recceDoc = await Recce.findById(recceId);
    }

    if (recceDoc) {
      recceDoc.sites = sitesData;
      recceDoc.currentStepNumber = 1;
      recceDoc.currentStep = "Site Capture";
      recceDoc.recceStatus = "Draft";
      recceDoc.status = "Draft";
      recceDoc.isDraft = true;
      recceDoc.lastUpdated = nowIST();
      await recceDoc.save();
    } else {
      recceDoc = new Recce({
        sites: sitesData,
        currentStepNumber: 1,
        currentStep: "Site Capture",
        recceStatus: "Draft",
        status: "Draft",
        isDraft: true,
        createdUser: req.user?.userId || null,
        lastUpdated: nowIST(),
      });
      await recceDoc.save();
    }

    return successResponse(res, "Step 01 Site Capture saved successfully as draft", {
      recceId: recceDoc._id,
      recce: recceDoc,
    }, 200);
  } catch (err) {
    console.error("Save Step 1 Error:", err);
    return errorResponse(res, "Server error while saving Step 01", null, 500);
  }
};

// GET RECCE DETAILS
const getRecceDetails = async (req, res) => {
  try {
    const recceId = req.query.id || req.query.recceId;
    if (!recceId || recceId === "new") {
      return successResponse(res, "New Recce session", { recce: null });
    }

    const recce = await Recce.findById(recceId).lean();
    if (!recce) {
      return errorResponse(res, "Recce application not found", null, 404);
    }

    return successResponse(res, "Recce details retrieved successfully", { recce });
  } catch (err) {
    console.error("Get Recce Details Error:", err);
    return errorResponse(res, "Server error while retrieving Recce details", null, 500);
  }
};

module.exports = {
  saveStep1,
  getRecceDetails,
};
