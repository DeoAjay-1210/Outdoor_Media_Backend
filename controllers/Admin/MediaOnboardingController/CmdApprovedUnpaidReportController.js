// ─────────────────────────────────────────────────────────────
// ✅ NEW — CMD Approved – UTR Pending Report (= Ledger "CMD Approved" filter, Rent / GST sheets)
//   GET  /admin/cmd-approved-unpaid-excel        download the Excel (as on today)
//   POST /admin/cmd-approved-unpaid-report-mail  send the report mail now
//        (same mail the cron sends on the 5th; .env CMD_UNPAID_REPORT_TO_EMAIL / CMD_UNPAID_REPORT_CC_EMAIL)
// Read only — nothing is written to the database.
// ─────────────────────────────────────────────────────────────
const { successResponse, errorResponse } = require("../../../utils/response");
const { nowIST } = require("../../../utils/updatedAt");
const R = require("../../../utils/cmdApprovedUnpaidReport");
const { sendCmdApprovedUnpaidReport } = require("../../../utils/cmdApprovedUnpaidReportMail");

const downloadCmdApprovedUnpaidExcel = async (req, res) => {
  try {
    const report = await R.generateCmdApprovedUnpaidReport({ now: nowIST() });
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename=${report.fileName}`);
    res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
    return res.send(report.buffer);
  } catch (error) {
    console.error("CMD approved UTR pending Excel error:", error);
    return errorResponse(res, "Failed to generate the CMD approved UTR pending Excel", error.message, 500);
  }
};

const sendCmdApprovedUnpaidReportMail = async (req, res) => {
  try {
    const result = await sendCmdApprovedUnpaidReport();
    return successResponse(res, result.message, result, 200);
  } catch (error) {
    return errorResponse(res, "Failed to send the CMD approved UTR pending report mail", error.message, 500);
  }
};

module.exports = { downloadCmdApprovedUnpaidExcel, sendCmdApprovedUnpaidReportMail };
