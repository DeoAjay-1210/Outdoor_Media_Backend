const dns = require("dns");
dns.setServers(["8.8.8.8", "1.1.1.1"]);
const cron = require("node-cron");

require("dotenv").config();
const path = require("path");   
const express = require("express");
const cors = require("cors");
const connectDB = require("./config/db");
const authRoutes = require("./routes/Admin/UserRoutes/UserRoutes");
const mediaRoutes = require("./routes/Admin/MediaOnboardingRoutes/MediaOnboardingRoutes");
const ledgerRoutes = require("./routes/Admin/MediaOnboardingRoutes/LedgerRoutes");
const RentalDue = require("./routes/Admin/MediaOnboardingRoutes/rentalDueRoutes");
const RentalOOHExcelRoutes = require("./routes/Admin/MediaOnboardingRoutes/RentalOOHExcelRoutes");
const gstDetailRoutes = require('./routes/Admin/GstDetailRoutes/gstDetailRoutes');
const LandownerMasterRoutes = require("./routes/Admin/landOwnerMasterRoutes/landOwnerMasterRoutes");
const dashboardRoutes = require("./routes/Admin/DashboardRoutes/DashboardRoutes");
const reportAnalyticsRoutes = require("./routes/Admin/ReportAnalyticsRoutes/ReportAnalyticsRoutes");
const cmdNotificationRoutes = require("./routes/Admin/NotificationRoutes/CmdNotificationRoutes");
const fcmRoutes = require("./routes/Admin/NotificationRoutes/FcmRoutes");
const billingDateRevertRoutes = require("./routes/Admin/MediaOnboardingRoutes/BillingDateRevertRoutes");
const rentRevisionRoutes = require("./routes/Admin/MediaOnboardingRoutes/RentRevisionRoutes"); // ✅ NEW — rent revision + arrears
const licenseMasterRoutes = require("./routes/Admin/MediaOnboardingRoutes/LicenseMasterRoutes"); // ✅ NEW — license master (save / list)
const locationRoutes = require("./routes/Admin/LocationRoutes/LocationRoutes"); // ✅ NEW — GCC location dropdowns
const ebMasterRoutes = require("./routes/Admin/EbMasterRoutes/EbMasterRoutes"); // ✅ NEW — EB Master
const tnpdclRoutes = require("./routes/Admin/EbMasterRoutes/TnpdclRoutes"); // ✅ NEW — TNPDCL bill fetch (feature flag)
const appUpdateRoutes = require("./routes/Admin/AppUpdateRoutes/AppUpdateRoutes");
const recceRoutes = require("./routes/Admin/RecceRoutes/RecceRoutes"); // ✅ NEW — Site Executive Recce Module
const gmailRoutes = require("./routes/Admin/GmailRoutes/GmailRoutes"); // Gmail UTR integration (read-only OAuth)
const Media = require("./models/Admin/MediaOnboardingSchema/MediaOnboardingSchema")
// SKIP_STARTUP_MAINTENANCE=true skips the five database maintenance routines below
// (startup run AND their cron schedules). Default (unset/false): unchanged behaviour.
const SKIP_STARTUP_MAINTENANCE = require("./utils/startupFlags").skipStartupMaintenance();
if (SKIP_STARTUP_MAINTENANCE) console.log("[startup] SKIP_STARTUP_MAINTENANCE is on: billing sync, appraisal apply, notification purge, bank-account seed and overdue fix are disabled");
connectDB();
if (!SKIP_STARTUP_MAINTENANCE) (async () => {
  try {
    const result = await Media.syncBillingCycles();
    // console.log(`[syncBillingCycles startup] checked=${result.checked} updated=${result.updated}`);
  } catch (err) {
    // console.error("[syncBillingCycles startup] failed:", err.message);
  }
})();

if (!SKIP_STARTUP_MAINTENANCE) cron.schedule("5 0 * * *", async () => {
  try {
    const result = await Media.syncBillingCycles();
    console.log(`[syncBillingCycles] checked=${result.checked} updated=${result.updated}`);
  } catch (err) {
    console.error("[syncBillingCycles] failed:", err.message);
  }
});

// Auto-apply current-month appraisals to totalRentalAmount (startup + daily 00:10)
const { applyDueAppraisals } = require("./controllers/Admin/MediaOnboardingController/MediaOnboardingController");
const runApplyDueAppraisals = async () => {
  try {
    const result = await applyDueAppraisals();
    // console.log(`[applyDueAppraisals] checked=${result.checked} applied=${result.applied} failed=${result.failed}`);
    if (result.failed) console.error("[applyDueAppraisals] errors:", result.details.filter((d) => d.error));
  } catch (err) {
    console.error("[applyDueAppraisals] failed:", err.message);
  }
};
if (!SKIP_STARTUP_MAINTENANCE) {
  runApplyDueAppraisals();
  cron.schedule("10 0 * * *", runApplyDueAppraisals);
}

// Refresh agreement.status (Active / Expire soon / Expired) of every site — otherwise it changes only when a site is saved (startup + daily 00:15)
const { syncAgreementStatuses } = require("./utils/agreementStatusSync");
const runSyncAgreementStatuses = async () => {
  try {
    const result = await syncAgreementStatuses(Media);
    if (result.updated) console.log(`[syncAgreementStatuses] checked=${result.checked} updated=${result.updated}`);
  } catch (err) {
    console.error("[syncAgreementStatuses] failed:", err.message);
  }
};
if (!SKIP_STARTUP_MAINTENANCE) {
  runSyncAgreementStatuses();
  cron.schedule("15 0 * * *", runSyncAgreementStatuses);
}

// ✅ NEW — Refresh License Master licenseStatus (Active / Expiring Soon / Expired) from licenseValidTill (startup + daily 00:20)
const { syncLicenseStatuses } = require("./utils/licenseStatusSync");
const LicenseMaster = require("./models/Admin/MediaOnboardingSchema/LicenseMasterSchema");
const runSyncLicenseStatuses = async () => {
  try {
    const result = await syncLicenseStatuses(LicenseMaster);
    if (result.updated) console.log(`[syncLicenseStatuses] checked=${result.checked} updated=${result.updated}`);
  } catch (err) {
    console.error("[syncLicenseStatuses] failed:", err.message);
  }
};
if (!SKIP_STARTUP_MAINTENANCE) {
  runSyncLicenseStatuses();
  cron.schedule("20 0 * * *", runSyncLicenseStatuses);
}

// Delete Executive / Manager / CMD notifications read more than
// CMD_NOTIFICATION_READ_RETENTION_MINUTES (.env, default 1 day) ago;
// unread ones are kept. Also removes CMD's copies of billing date revert
// requests the CMD already approved / rejected (startup + hourly at :15). For testing, set in .env:
// CMD_NOTIFICATION_READ_RETENTION_MINUTES=1 and CMD_NOTIFICATION_PURGE_CRON="* * * * *"
const { purgeOldCmdNotifications } = require("./controllers/Admin/NotificationController/CmdNotificationController");
const runPurgeCmdNotifications = async () => {
  try {
    await purgeOldCmdNotifications();
  } catch (err) {
    console.error("[purgeOldCmdNotifications] failed:", err.message);
  }
};
if (!SKIP_STARTUP_MAINTENANCE) runPurgeCmdNotifications();

// One-time / repeatable fix: overdue rows of single-bill multi-face sites store
// the whole bill (site rent + GST), not one face's share. Only changed rows are
// written; once fixed, later restarts change nothing.
const { fixSingleBillOverdueAmounts } = require("./controllers/Admin/MediaOnboardingController/RentalDueNew2Controller");
if (!SKIP_STARTUP_MAINTENANCE) fixSingleBillOverdueAmounts()
  .then((r) => r.fixed && console.log(`[fixSingleBillOverdueAmounts] fixed=${r.fixed} of ${r.checked}`))
  .catch((err) => console.error("[fixSingleBillOverdueAmounts] failed:", err.message));

// One-time backfill: landowners without bankAccounts[] get their current
// bank details as the primary account (no-op once every owner has one)
const { seedLandOwnerBankAccounts } = require("./controllers/Admin/landOwnerMasterController/landOwnerMasterController");
if (!SKIP_STARTUP_MAINTENANCE) seedLandOwnerBankAccounts()
  .then((r) => r.seeded && console.log(`[seedLandOwnerBankAccounts] seeded=${r.seeded}`))
  .catch((err) => console.error("[seedLandOwnerBankAccounts] failed:", err.message));
if (!SKIP_STARTUP_MAINTENANCE) cron.schedule(process.env.CMD_NOTIFICATION_PURGE_CRON || "15 * * * *", runPurgeCmdNotifications);
const app = express();

app.use(cors());
app.use(express.json());
app.use("/public", express.static(path.join(__dirname, "public")));
// In-app update APK download (only .apk files from release/apk)
app.use("/release/apk", (req, res, next) => (/^\/[\w.-]+\.apk$/i.test(req.path) ? next() : res.sendStatus(404)), express.static(path.join(__dirname, "release", "apk"), { index: false }));
// Admin route
// Initialize Firebase Admin SDK & Overdue Notification Scheduler
const { initFirebase } = require("./config/firebase");
const { startOverdueScheduler } = require("./utils/overdueScheduler");
initFirebase();
startOverdueScheduler();

app.use("/admin", authRoutes);
app.use("/admin", mediaRoutes);
app.use("/admin", ledgerRoutes);
app.use("/admin", RentalDue);
app.use("/admin", RentalOOHExcelRoutes);
app.use("/admin", require("./routes/Admin/MediaOnboardingRoutes/LedgerMonthlyReportRoutes")); // ✅ NEW — ledger payments Excel + monthly mail
app.use("/admin", require("./routes/Admin/MediaOnboardingRoutes/CmdApprovedUnpaidReportRoutes")); // ✅ NEW — CMD approved, UTR pending Excel + monthly mail
app.use("/admin", LandownerMasterRoutes);
app.use("/admin", dashboardRoutes);
app.use("/admin", reportAnalyticsRoutes);
app.use("/admin", cmdNotificationRoutes);
app.use("/admin", fcmRoutes);
app.use("/admin", billingDateRevertRoutes);
app.use("/admin", rentRevisionRoutes); // ✅ NEW
app.use("/admin", licenseMasterRoutes); // ✅ NEW — license master
app.use("/api/location", locationRoutes); // ✅ NEW — GCC location dropdowns (/api/location/zones, etc.)
app.use("/admin/location", locationRoutes);
app.use("/admin", ebMasterRoutes); // ✅ NEW — EB Master
app.use("/admin", tnpdclRoutes); // ✅ NEW — TNPDCL bill fetch: /admin/eb/tnpdcl/*
app.use("/admin", appUpdateRoutes);
app.use("/admin/recce", recceRoutes); // ✅ NEW — Site Executive Recce Module
app.use("/gmail", gmailRoutes);

// Automatic Gmail UTR detection — every 10 minutes (GMAIL_UTR_CRON_ENABLED=true). The cron is a DRY RUN unless
// GMAIL_UTR_CRON_DRY_RUN=false AND GMAIL_UTR_SAVE_ENABLED=true. See utils/gmailUtrCron.js.
require("./utils/gmailUtrCron").startGmailUtrCron(cron, { skipMaintenance: SKIP_STARTUP_MAINTENANCE });
// ✅ NEW — Ledger Payments Report mail: 1st of every month 09:00 IST, previous month (LEDGER_REPORT_CRON_ENABLED=false to disable)
require("./utils/ledgerMonthlyReportMail").startLedgerMonthlyReportCron(cron);
// ✅ NEW — CMD Approved – UTR Pending Report mail: 5th of every month 09:00 IST (CMD_UNPAID_REPORT_CRON_ENABLED=false to disable)
require("./utils/cmdApprovedUnpaidReportMail").startCmdApprovedUnpaidReportCron(cron);
// Landowner EB payment bills: daily 00:25 IST (EB_LANDOWNER_CRON_ENABLED=false to disable)
require("./utils/ebLandownerBillCron").startEbLandownerBillCron(cron, { skipMaintenance: SKIP_STARTUP_MAINTENANCE });
// Auto-publish a new release/apk/app-release.apk for the in-app updater (APP_UPDATE_AUTO_PUBLISH=0 to disable)
if (process.env.APP_UPDATE_AUTO_PUBLISH !== "0") require("./utils/apkAutoPublish").startApkAutoPublish();
app.use('/gstdetails', gstDetailRoutes);

app.get("/", (req, res) => {
  res.send("API Running #1");
});

const PORT = process.env.PORT || 5000;

app.listen(PORT, () => {
  console.log(`Server running on ${PORT}`);
});
app.use(cors({
  origin: [
    "http://localhost:8080",
    "http://localhost:5000",
    "https://peaceful-entremet-3dd657.netlify.app",
    "https://adinn-space.sgp1.cdn.digitaloceanspaces.com",
    "https://adinn-outdoor-media.netlify.app",
    "http://192.168.1.42:5000",
    "http://192.168.1.39:5000",
    "https://adinn-space.sgp1.cdn.digitaloceanspaces.com/Rental-OOH",
    "https://adinn-space.sgp1.cdn.digitaloceanspaces.com/Rental-OOH/",
    "http://localhost:54571/",
    "http://localhost:54571",
    "https://adinntech.in/ooh-bills/api",
    "https://adinntech.in/",
    "https://adinntech.in"
  ],
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
  allowedHeaders: ["Content-Type", "Authorization"]
}));
