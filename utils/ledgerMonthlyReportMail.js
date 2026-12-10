// ─────────────────────────────────────────────────────────────
// ✅ NEW — Approved Bills Report mail → PHP (ledger-monthly-report/ledgerMonthlyReport.php,
// mailtype "ledgermonthlyreport"), the Excel attached as base64.
//
// .env:
//   LEDGER_REPORT_TO_EMAIL   to   (comma separated, required — not set → not sent)
//   LEDGER_REPORT_CC_EMAIL   cc   (comma separated, optional)
//   LEDGER_REPORT_MAIL_URL   PHP url (default below)
//   MAIL_MODE=production     sent only in production, as every other mail (otherwise logged + skipped)
// Never throws.
// ─────────────────────────────────────────────────────────────
const axios = require("axios");
const { nowIST } = require("./updatedAt");
const R = require("./ledgerMonthlyReport");

const MAIL_TYPE = "ledgermonthlyreport";
const DEFAULT_URL = "https://adinndigital.com/api/outdoormedia/ledgerMonthlyReport.php";

const emailList = (v) => [...new Set(String(v || "").split(",").map((e) => e.trim()).filter(Boolean))];
const pad = (n) => String(n).padStart(2, "0");
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
// ✅ CHANGED — month in words: 08-December-2026 15:11
const stamp = (d) => `${pad(d.getUTCDate())}-${MONTH_NAMES[d.getUTCMonth()]}-${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;

/** build the Approved Bills report of one month (default: previous month) and mail it */
async function sendLedgerMonthlyReport({ monthKey = null, env = process.env, now = nowIST(), deps = {} } = {}) {
  const k = monthKey ?? R.previousMonthKey(now);
  const base = { mailtype: MAIL_TYPE, sent: false, period: R.monthLabelOfKey(k) };
  try {
    const to = emailList(env.LEDGER_REPORT_TO_EMAIL);
    const cc = emailList(env.LEDGER_REPORT_CC_EMAIL).filter((e) => !to.includes(e));
    if (!to.length) return { ...base, message: "Mail skipped (LEDGER_REPORT_TO_EMAIL not set) — not sent" };

    const report = await R.generateApprovedBillsReport({ monthKey: k }, deps);
    const payload = {
      mailtype: MAIL_TYPE,
      to,
      ...(cc.length ? { cc } : {}),
      data: {
        reportMonth: report.periodLabel,
        periodText: report.periodText,
        groups: report.summary.groups,
        total: report.summary.total,
        generatedAt: stamp(now),
        fileName: report.fileName,
      },
      attachment: {
        name: report.fileName,
        content: report.buffer.toString("base64"),
        mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      },
    };
    const result = { ...base, to, ...(cc.length ? { cc } : {}), fileName: report.fileName, summary: report.summary };

    const mailMode = env.MAIL_MODE || "development";
    if (mailMode !== "production") {
      console.log(`📭 [approved bills report] MAIL_MODE="${mailMode}" — mail not sent:`, JSON.stringify({ ...payload, attachment: { name: report.fileName, bytes: report.buffer.length } }));
      return { ...result, message: `Mail skipped (MAIL_MODE=${mailMode}) — not sent` };
    }

    const url = env.LEDGER_REPORT_MAIL_URL || DEFAULT_URL;
    const post = deps.post || ((u, body) => axios.post(u, body, { headers: { "Content-Type": "application/json" }, maxBodyLength: Infinity, maxContentLength: Infinity }));
    const response = await post(url, payload);
    const sent = !!(response?.data && (response.data.status === "success" || response.data.success === true));
    return { ...result, sent, message: sent ? "Approved bills report mail sent successfully" : response?.data?.message || "Approved bills report mail failed" };
  } catch (err) {
    console.error("❌ [approved bills report] mail error:", err?.response?.data || err?.message || err);
    return { ...base, message: err?.response?.data?.message || err?.message || "Mail error" };
  }
}

/**
 * Cron — 1st of every month 09:00 IST: the previous month's Approved Bills report.
 *   LEDGER_REPORT_CRON_ENABLED  default on; the word false turns it off
 *   LEDGER_REPORT_CRON          schedule override (default "0 9 1 * *", Asia/Kolkata)
 */
function startLedgerMonthlyReportCron(cron, { env = process.env, logger = console, send = sendLedgerMonthlyReport } = {}) {
  if (String(env.LEDGER_REPORT_CRON_ENABLED ?? "true").trim().toLowerCase() === "false") return null;
  const expr = env.LEDGER_REPORT_CRON || "0 9 1 * *";
  const runOnce = async () => {
    try {
      const r = await send({ env });
      logger.log(`[approved bills report cron] ${r.period}: ${r.message}`);
      return r;
    } catch (err) {
      logger.error("[approved bills report cron] failed:", err.message);
      return null;
    }
  };
  cron.schedule(expr, runOnce, { timezone: "Asia/Kolkata" });
  logger.log(`[startup] Approved bills report cron is ON (${expr}, Asia/Kolkata)`);
  return { expr, runOnce };
}

module.exports = { sendLedgerMonthlyReport, startLedgerMonthlyReportCron, MAIL_TYPE };
