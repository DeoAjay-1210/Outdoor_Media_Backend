// Landowner EB payment bills: every day 00:25 IST, bills of the periods that have started
// (1st of the month; a day missed while the server was down is made up on the next run).
// EB_LANDOWNER_CRON_ENABLED=false turns it off; SKIP_STARTUP_MAINTENANCE=true skips it too.
const startEbLandownerBillCron = (cron, { skipMaintenance = false, env = process.env, generate } = {}) => {
  if (skipMaintenance || String(env.EB_LANDOWNER_CRON_ENABLED).trim().toLowerCase() === "false") return null;
  const run = generate || (() => require("../controllers/Admin/EbMasterController/EbLandownerController").generateLandownerBills());
  return cron.schedule(
    "25 0 * * *",
    async () => {
      try {
        const r = await run();
        if (r.created || r.failed) console.log(`[ebLandownerBills] checked=${r.checked} created=${r.created} failed=${r.failed}`);
      } catch (err) {
        console.error("[ebLandownerBills] failed:", err?.message || err);
      }
    },
    { timezone: "Asia/Kolkata" },
  );
};

module.exports = { startEbLandownerBillCron };
