// ─────────────────────────────────────────────────────────────
// ✅ NEW — Approved Bills Report (bills CMD-approved in a month = Dashboard "Approved" card, row by row)
//   GET  /admin/ledger-payments-excel?month=11-2026        download the Excel (no month → previous month)
//   POST /admin/ledger-payments-report-mail { month? }     send the report mail now
//        (same mail the cron sends on the 1st; .env LEDGER_REPORT_TO_EMAIL / LEDGER_REPORT_CC_EMAIL)
// Read only — nothing is written to the database.
// ─────────────────────────────────────────────────────────────
const { successResponse, errorResponse } = require("../../../utils/response");
const { nowIST } = require("../../../utils/updatedAt");
const R = require("../../../utils/ledgerMonthlyReport");
const { sendLedgerMonthlyReport } = require("../../../utils/ledgerMonthlyReportMail");

/** month (MM-YYYY; fromMonth accepted too) → month key; none → previous month; error text when invalid */
function periodOf(input = {}) {
  const raw = input.month ?? input.fromMonth;
  if (!raw) return { monthKey: R.previousMonthKey(nowIST()) };
  const monthKey = R.parseMonthYear(raw);
  if (monthKey === null) return { error: "month must be MM-YYYY (e.g. 11-2026)" };
  return { monthKey };
}

const downloadLedgerPaymentsExcel = async (req, res) => {
  try {
    const p = periodOf(req.query || {});
    if (p.error) return errorResponse(res, p.error, null, 400);
    const report = await R.generateApprovedBillsReport(p);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename=${report.fileName}`);
    res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
    return res.send(report.buffer);
  } catch (error) {
    console.error("Approved bills Excel error:", error);
    return errorResponse(res, "Failed to generate the approved bills Excel", error.message, 500);
  }
};

const sendLedgerPaymentsReportMail = async (req, res) => {
  try {
    const p = periodOf(req.body || {});
    if (p.error) return errorResponse(res, p.error, null, 400);
    const result = await sendLedgerMonthlyReport(p);
    return successResponse(res, result.message, result, 200);
  } catch (error) {
    return errorResponse(res, "Failed to send the approved bills report mail", error.message, 500);
  }
};

module.exports = { downloadLedgerPaymentsExcel, sendLedgerPaymentsReportMail, periodOf };
