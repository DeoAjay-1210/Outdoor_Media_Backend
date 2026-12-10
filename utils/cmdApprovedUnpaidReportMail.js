// ─────────────────────────────────────────────────────────────
// ✅ NEW — CMD Approved – UTR Pending Report mail → PHP
// (cmd-approved-unpaid-report/cmdApprovedUnpaidReport.php, mailtype "cmdapprovedunpaidreport"),
// the Excel (Rent Pending / GST Pending sheets) attached as base64.
//
// .env:
//   CMD_UNPAID_REPORT_TO_EMAIL      to   (comma separated, required — not set → not sent)
//   CMD_UNPAID_REPORT_CC_EMAIL      cc   (comma separated, optional)
//   CMD_UNPAID_REPORT_MAIL_URL      PHP url (default below)
//   CMD_UNPAID_REPORT_CRON_ENABLED  default on; the word false turns the cron off
//   CMD_UNPAID_REPORT_CRON          schedule override (default "0 9 5 * *" = 5th of every month 09:00 IST)
//   MAIL_MODE=production            sent only in production, as every other mail (otherwise logged + skipped)
// Never throws.
// ─────────────────────────────────────────────────────────────
const axios = require("axios");
const { nowIST } = require("./updatedAt");
const R = require("./cmdApprovedUnpaidReport");

const MAIL_TYPE = "cmdapprovedunpaidreport";
const DEFAULT_URL = "https://adinndigital.com/api/outdoormedia/cmdApprovedUnpaidReport.php";
const DEFAULT_CRON = "0 9 5 * *";

const emailList = (v) => [...new Set(String(v || "").split(",").map((e) => e.trim()).filter(Boolean))];
const pad = (n) => String(n).padStart(2, "0");
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
// ✅ CHANGED — month in words: 08-December-2026 15:11
const stamp = (d) => `${pad(d.getUTCDate())}-${MONTH_NAMES[d.getUTCMonth()]}-${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;

/** build the CMD Approved – UTR Pending report (as on now) and mail it */
async function sendCmdApprovedUnpaidReport({ env = process.env, now = nowIST(), deps = {} } = {}) {
  const base = { mailtype: MAIL_TYPE, sent: false };
  try {
    const to = emailList(env.CMD_UNPAID_REPORT_TO_EMAIL);
    const cc = emailList(env.CMD_UNPAID_REPORT_CC_EMAIL).filter((e) => !to.includes(e));
    if (!to.length) return { ...base, message: "Mail skipped (CMD_UNPAID_REPORT_TO_EMAIL not set) — not sent" };

    const report = await R.generateCmdApprovedUnpaidReport({ now }, deps);
    const payload = {
      mailtype: MAIL_TYPE,
      to,
      ...(cc.length ? { cc } : {}),
      data: {
        asOn: report.asOnText,
        rent: report.summary.rent,
        gst: report.summary.gst,
        landlords: report.summary.landlords,
        sites: report.summary.sites,
        months: report.summary.months,
        generatedAt: stamp(now),
        fileName: report.fileName,
      },
      attachment: {
        name: report.fileName,
        content: report.buffer.toString("base64"),
        mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      },
    };
    const result = { ...base, asOn: report.asOnText, to, ...(cc.length ? { cc } : {}), fileName: report.fileName, summary: report.summary };

    const mailMode = env.MAIL_MODE || "development";
    if (mailMode !== "production") {
      console.log(`📭 [cmd approved utr pending report] MAIL_MODE="${mailMode}" — mail not sent:`, JSON.stringify({ ...payload, attachment: { name: report.fileName, bytes: report.buffer.length } }));
      return { ...result, message: `Mail skipped (MAIL_MODE=${mailMode}) — not sent` };
    }

    const url = env.CMD_UNPAID_REPORT_MAIL_URL || DEFAULT_URL;
    const post = deps.post || ((u, body) => axios.post(u, body, { headers: { "Content-Type": "application/json" }, maxBodyLength: Infinity, maxContentLength: Infinity }));
    const response = await post(url, payload);
    const sent = !!(response?.data && (response.data.status === "success" || response.data.success === true));
    return { ...result, sent, message: sent ? "CMD approved UTR pending report mail sent successfully" : response?.data?.message || "CMD approved UTR pending report mail failed" };
  } catch (err) {
    console.error("❌ [cmd approved utr pending report] mail error:", err?.response?.data || err?.message || err);
    return { ...base, message: err?.response?.data?.message || err?.message || "Mail error" };
  }
}

/** Cron — 5th of every month 09:00 IST (CMD_UNPAID_REPORT_CRON to change, CMD_UNPAID_REPORT_CRON_ENABLED=false to turn off) */
function startCmdApprovedUnpaidReportCron(cron, { env = process.env, logger = console, send = sendCmdApprovedUnpaidReport } = {}) {
  if (String(env.CMD_UNPAID_REPORT_CRON_ENABLED ?? "true").trim().toLowerCase() === "false") return null;
  const expr = env.CMD_UNPAID_REPORT_CRON || DEFAULT_CRON;
  const runOnce = async () => {
    try {
      const r = await send({ env });
      logger.log(`[cmd approved utr pending report cron] ${r.asOn || ""}: ${r.message}`);
      return r;
    } catch (err) {
      logger.error("[cmd approved utr pending report cron] failed:", err.message);
      return null;
    }
  };
  cron.schedule(expr, runOnce, { timezone: "Asia/Kolkata" });
  logger.log(`[startup] CMD approved UTR pending report cron is ON (${expr}, Asia/Kolkata)`);
  return { expr, runOnce };
}

module.exports = { sendCmdApprovedUnpaidReport, startCmdApprovedUnpaidReportCron, MAIL_TYPE };
