const express = require("express");
const router = express.Router();
const protect = require("../../../middleware/authMiddleware");
const C = require("../../../controllers/Admin/ReportAnalyticsController/ReportAnalyticsController");

// Read-only analytics. Role check (1-4) is enforced inside each handler.
router.post("/report-analytics/overview", protect, C.getOverview); // all sections below in one response
router.post("/report-analytics/filters", protect, C.getFilterOptions);
router.post("/report-analytics/payments", protect, C.getPaymentAnalytics);
router.post("/report-analytics/media", protect, C.getMediaAnalytics);
router.post("/report-analytics/appraisal", protect, C.getAppraisalAnalytics);
router.post("/report-analytics/upcoming-bills", protect, C.getBillAnalytics);
router.post("/report-analytics/gst", protect, C.getGstAnalytics);
router.post("/report-analytics/rent", protect, C.getRentAnalytics);
router.post("/report-analytics/tds", protect, C.getTdsAnalytics);
router.post("/report-analytics/agreements", protect, C.getAgreementAnalytics);
router.post("/report-analytics/tds-status", protect, C.getTdsStatusAnalytics);
router.post("/report-analytics/campaign", protect, C.getCampaignAnalytics); // per-bill campaign status; details:true for the popups

// ✅ NEW — separate License report and EB report (roles 1-7)
const LE = require("../../../controllers/Admin/ReportAnalyticsController/LicenseEbReportController");
router.post("/report-analytics/license", protect, LE.getLicenseReport);
router.post("/report-analytics/eb", protect, LE.getEbReport);
router.post("/report-analytics/license-dashboard", protect, LE.getLicenseDashboard); // ✅ NEW — Dashboard → License tab
router.post("/report-analytics/eb-dashboard", protect, LE.getEbDashboard); // ✅ NEW — Dashboard → EB tab

module.exports = router;
