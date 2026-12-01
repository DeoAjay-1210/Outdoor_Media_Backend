// ✅ NEW — License CMD approval mail (licenseCmdApproval.php): payload + send rules. No DB / network.
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const axios = require("axios");
const LicenseRequest = require("../models/Admin/MediaOnboardingSchema/LicenseRequestSchema");
const LicenseMaster = require("../models/Admin/MediaOnboardingSchema/LicenseMasterSchema");
const MediaOnboarding = require("../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema");
const M = require("../controllers/Admin/MediaOnboardingController/LicenseMaster/licenseCmdMail");
const R = require("../controllers/Admin/MediaOnboardingController/LicenseMaster/LicenseRequestController");
const adinnOohBills = require("../utils/adinnOohBills");
adinnOohBills.ensureLicenseAdinnOohBill = async () => "ADNOOHBILL0112202640"; // ✅ NEW — no DB

const MEDIA_ID = "6aa5242ff6a3bd6ffb558400";
const FACE_ID = "6ad9f4f9a101c50c4ca5a900";
const lean = (v) => ({ lean: async () => v });
const withStubs = async (stubs, fn) => {
  const saved = stubs.map(([obj, key]) => [obj, key, obj[key]]);
  stubs.forEach(([obj, key, v]) => { obj[key] = v; });
  try { return await fn(); } finally { saved.forEach(([obj, key, v]) => { obj[key] = v; }); }
};
const withEnv = async (env, fn) => {
  const old = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.entries(env).forEach(([k, v]) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  try { return await fn(); } finally { Object.entries(old).forEach(([k, v]) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; }); }
};
const ON = { CMD_APPROVAL_MAIL: "on", MAIL_MODE: "production", T0_EMail: "a@x.com, b@x.com", CC_EMail: "c@x.com", LICENSE_CMD_MAIL_URL: undefined };
const face = { _id: new mongoose.Types.ObjectId(FACE_ID), mediaCode: "ADINMDU050", mediaName: "Vaigai Road", mediaType: "Hoarding", location: "Vaigai Road", city: "Madurai", state: "Tamil Nadu" };
const request = (extra = {}) => new LicenseRequest({
  requestSeq: 2, requestNo: "LICREQ-0002", requestType: "RENEWAL", mediaId: MEDIA_ID, mediaDetailId: FACE_ID, mediaCode: "ADINMDU050", mediaName: "Vaigai Road",
  length: 30, width: 20, totalSqFt: 600, lightingType: "Front Lit", applicationAmount: 6000, yearAmounts: { year1: 25000, year2: 27000, year3: 29000 },
  totalAmount: 81000, gstApplicable: 1, gstPercentage: 18, gstAmount: 14580, totalAmountWithGst: 95580, bribeAmount: 4000, grandTotal: 105580,
  status: "Approved", requestRemark: "renewal quotation", requestedBy: "Ajay", requestedAt: new Date(Date.UTC(2026, 11, 1, 9, 40)),
  quotationPDF: { filePath: "https://x/q.pdf" },
  approvalSteps: [
    { role: 1, roleName: "Rental Executive", status: "Approved", by: "Irul", at: new Date(Date.UTC(2026, 11, 1, 10, 15)), remark: "ok" },
    { role: 2, roleName: "Rental Manager", status: "Skipped" },
    { role: 3, roleName: "CMD", status: "Approved", by: "CMD", at: new Date(Date.UTC(2026, 11, 1, 12, 30)), remark: "release" },
  ],
  ...extra,
});
const dbStubs = [
  [MediaOnboarding, "findById", () => lean({ mediaDetails: [face] })],
  [LicenseMaster, "findOne", () => lean({ licenseNumber: "MDU/LIC/2023/118", licenseValidTill: new Date(Date.UTC(2026, 11, 20)), licenseStatus: 2 })],
];

test("LM1 payload: media, amounts (bribe → Other Charges in PHP), current license, CMD remark, dates (no approval steps)", async () => {
  await withEnv(ON, () => withStubs(dbStubs, async () => {
    const p = await M.buildLicenseCmdMailPayload(request());
    assert.strictEqual(p.mailtype, "licensecmdapproval");
    assert.deepStrictEqual(p.to, ["a@x.com", "b@x.com"]);
    assert.deepStrictEqual(p.cc, ["c@x.com"]);
    const d = p.data;
    assert.strictEqual(d.label, "License Renewal");
    assert.strictEqual(d.requestNo, undefined); // ✅ CHANGED — request number not in the mail
    assert.strictEqual(d.billNo, ""); // no number yet
    assert.strictEqual((await M.buildLicenseCmdMailPayload(request({ adinn_ooh_bills: "ADNOOHBILL0112202640" }))).data.billNo, "ADNOOHBILL0112202640");
    assert.strictEqual(d.media.fullAddress, "Vaigai Road, Madurai, Tamil Nadu");
    assert.strictEqual(d.media.mediaType, "Hoarding");
    assert.strictEqual(d.license.grandTotal, 105580);
    assert.strictEqual(d.license.bribeAmount, 4000);
    assert.deepStrictEqual(d.currentLicense, { licenseNumber: "MDU/LIC/2023/118", licenseValidTill: "20-12-2026", licenseStatusName: "Expiring Soon" });
    assert.strictEqual(d.approvalSteps, undefined); // ✅ CHANGED — approval steps not in the mail
    assert.strictEqual(d.cmdRemark, "release");
    assert.strictEqual(d.requestedAt, "01-12-2026 09:40");
    assert.strictEqual(d.quotationUrl, "https://x/q.pdf");
    const n = await M.buildLicenseCmdMailPayload(request({ requestType: "NEW", requestNo: "LICREQ-0001" }));
    assert.strictEqual(n.data.currentLicense, null);
    assert.strictEqual(n.data.label, "New License");
  }));
});

test("LM2 send rules: switch off / not production → skipped without lookups; production → posted; error never throws", async () => {
  const posts = [];
  const boom = () => { throw new Error("no lookups expected"); };
  await withStubs([[MediaOnboarding, "findById", boom], [LicenseMaster, "findOne", boom]], async () => {
    let r = await withEnv({ ...ON, CMD_APPROVAL_MAIL: "off" }, () => M.sendLicenseCmdMail(request()));
    assert.strictEqual(r.sent, false); assert.match(r.message, /CMD_APPROVAL_MAIL off/);
    r = await withEnv({ ...ON, MAIL_MODE: "development" }, () => M.sendLicenseCmdMail(request()));
    assert.strictEqual(r.sent, false); assert.match(r.message, /MAIL_MODE=development/);
  });
  await withStubs([...dbStubs, [axios, "post", async (url, body) => { posts.push([url, body]); return { data: { status: "success" } }; }]], async () => {
    const r = await withEnv(ON, () => M.sendLicenseCmdMail(request()));
    assert.strictEqual(r.sent, true);
    assert.strictEqual(posts[0][0], "https://adinndigital.com/api/outdoormedia/licenseCmdApproval.php");
    assert.strictEqual(posts[0][1].data.license.grandTotal, 105580);
    await withEnv({ ...ON, LICENSE_CMD_MAIL_URL: "https://y/l.php" }, () => M.sendLicenseCmdMail(request()));
    assert.strictEqual(posts[1][0], "https://y/l.php");
  });
  await withStubs([...dbStubs, [axios, "post", async () => { throw new Error("network down"); }]], async () => {
    const r = await withEnv(ON, () => M.sendLicenseCmdMail(request()));
    assert.strictEqual(r.sent, false); assert.match(r.message, /network down/);
  });
});

test("LM3 approve: CMD approval returns mail result; License & EB Executive approval → no mail", async () => {
  const mk = () => request({ status: "Pending", currentPendingRole: 7, approvalSteps: [7, 3].map((r) => ({ role: r, roleName: R.ROLE_NAMES[r], status: "Pending" })) });
  const run = async (doc, userType) => {
    let out;
    const res = { status() { return res; }, json(j) { out = j; return res; } };
    await withStubs([[LicenseRequest, "findById", async () => doc], [LicenseRequest.prototype, "save", async function () { return this; }]], () =>
      R.approveLicenseRequest({ body: { requestId: String(doc._id) }, user: { userType, userName: "U" } }, res));
    return out;
  };
  await withEnv({ CMD_APPROVAL_MAIL: "off" }, async () => {
    const doc = mk();
    let out = await run(doc, 7);
    assert.strictEqual(out.data.mail, undefined);
    out = await run(doc, 3);
    assert.strictEqual(out.data.status, "Approved");
    assert.strictEqual(out.data.adinn_ooh_bills, "ADNOOHBILL0112202640");
    assert.deepStrictEqual(out.data.mail, { mailtype: "licensecmdapproval", sent: false, grandTotal: 105580, message: "Mail skipped (CMD_APPROVAL_MAIL off) — not sent" });
  });
});
