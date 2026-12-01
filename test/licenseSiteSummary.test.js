// ✅ NEW — site-filter license amounts (newOverallLedgerSummary keys) + license site flags. No DB.
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const LicenseRequest = require("../models/Admin/MediaOnboardingSchema/LicenseRequestSchema");
const L = require("../utils/licenseSiteSummary");

const d = (y, m, day = 5) => new Date(Date.UTC(y, m - 1, day));
const A = "6aa5242ff6a3bd6ffb558400";
const B = "6aa5242ff6a3bd6ffb558401";
// Dec 2026 = current month
const reqs = {
  decUnpaid: { mediaId: A, status: "Approved", grandTotal: 85880, gstAmount: 11880, cmdApprovedAt: d(2026, 12) },
  novPaid: { mediaId: A, status: "Completed", grandTotal: 77880, gstAmount: 11880, cmdApprovedAt: d(2026, 11), payment: { paymentMode: "Cash" } },
  octUnpaid: { mediaId: B, status: "Approved", grandTotal: 10000, gstAmount: 0, cmdApprovedAt: d(2026, 10) },
  decPending: { mediaId: B, status: "Pending", grandTotal: 50000, gstAmount: 9000, requestedAt: d(2026, 12) },
  janFuture: { mediaId: B, status: "Paid", grandTotal: 1000, gstAmount: 0, cmdApprovedAt: d(2027, 1), payment: { paymentMode: "Online" } },
};

test("LS1 summary keys: OverAll / Paid / Remaining / GST / PendingApproval, all + CurrentMonth + PastMonth", () => {
  const k = L.licenseSummaryKeys(Object.values(reqs), 2026, 12);
  // all months (future included)
  assert.strictEqual(k.licenseOverAllAmount, 85880 + 77880 + 10000 + 1000);
  assert.strictEqual(k.licensePaidAmount, 77880 + 1000);
  assert.strictEqual(k.licenseRemainingAmount, 85880 + 10000);
  assert.strictEqual(k.licenseGstOverAllAmount, 23760);
  assert.strictEqual(k.licenseGstPaidAmount, 11880);
  assert.strictEqual(k.licenseGstRemainingAmount, 11880);
  assert.strictEqual(k.licensePendingApprovalAmount, 50000);
  // current month (Dec)
  assert.deepStrictEqual(
    [k.licenseCurrentMonthOverAllAmount, k.licenseCurrentMonthPaidAmount, k.licenseCurrentMonthRemainingAmount, k.licenseCurrentMonthPendingApprovalAmount],
    [85880, 0, 85880, 50000],
  );
  // past months (Oct + Nov)
  assert.deepStrictEqual(
    [k.licensePastMonthOverAllAmount, k.licensePastMonthPaidAmount, k.licensePastMonthRemainingAmount, k.licensePastMonthGstPaidAmount],
    [87880, 77880, 10000, 11880],
  );
  // nothing → zeros
  const z = L.licenseSummaryKeys([], 2026, 12);
  assert.strictEqual(Object.keys(z).length, 21);
  assert.ok(Object.values(z).every((v) => v === 0));
});

test("LS2 flags from body: only = 1, all 12 names", () => {
  assert.deepStrictEqual(L.licenseSiteFlagsFromBody({}), []);
  const all = {};
  ["", "CurrentMonth", "PastMonth"].forEach((m) => ["OverAll", "Paid", "Remaining", "PendingApproval"].forEach((s) => { all[`license${m}${s}Sites`] = 1; }));
  assert.strictEqual(L.licenseSiteFlagsFromBody(all).length, 12);
  assert.deepStrictEqual(L.licenseSiteFlagsFromBody({ licensePaidSites: "1", licenseRemainingSites: 0, licenseOverAllSites: "" }).map((f) => f.name), ["licensePaidSites"]);
});

test("LS3 site match: per flag + month scope; any flag matching keeps the site", () => {
  const siteA = [reqs.decUnpaid, reqs.novPaid];
  const siteB = [reqs.octUnpaid, reqs.decPending];
  const m = (rows, body) => L.siteMatchesLicenseFlags(rows, L.licenseSiteFlagsFromBody(body), 2026, 12);
  assert.strictEqual(m(siteA, { licensePaidSites: 1 }), true);
  assert.strictEqual(m(siteB, { licensePaidSites: 1 }), false);
  assert.strictEqual(m(siteB, { licenseRemainingSites: 1 }), true);
  assert.strictEqual(m(siteA, { licenseCurrentMonthRemainingSites: 1 }), true);
  assert.strictEqual(m(siteB, { licenseCurrentMonthRemainingSites: 1 }), false); // Oct unpaid is past
  assert.strictEqual(m(siteB, { licensePastMonthRemainingSites: 1 }), true);
  assert.strictEqual(m(siteA, { licensePastMonthPaidSites: 1 }), true);
  assert.strictEqual(m(siteB, { licenseCurrentMonthPendingApprovalSites: 1 }), true);
  assert.strictEqual(m(siteA, { licensePendingApprovalSites: 1 }), false);
  assert.strictEqual(m(siteB, { licenseOverAllSites: 1 }), true);
  assert.strictEqual(m([reqs.decPending], { licenseOverAllSites: 1 }), false); // pending is not OverAll
  assert.strictEqual(m([], { licenseOverAllSites: 1 }), false);
  assert.strictEqual(m(siteB, { licensePaidSites: 1, licensePendingApprovalSites: 1 }), true); // OR
});

test("LS4 load: Pending + approved statuses, grouped by mediaId; bad ids skipped", async () => {
  let seen = null;
  const orig = LicenseRequest.find;
  LicenseRequest.find = (f) => { seen = f; return { lean: async () => [{ ...reqs.decUnpaid, mediaId: new mongoose.Types.ObjectId(A) }, { ...reqs.octUnpaid, mediaId: new mongoose.Types.ObjectId(B) }] }; };
  try {
    const map = await L.loadLicenseRequestsByMedia([A, B, "bad", A]);
    assert.deepStrictEqual(seen.status.$in, ["Pending", "Approved", "Paid", "Completed"]);
    assert.strictEqual(seen.mediaId.$in.length, 2);
    assert.strictEqual(map.get(A).length, 1);
    assert.strictEqual(map.get(B).length, 1);
    assert.strictEqual((await L.loadLicenseRequestsByMedia([])).size, 0);
  } finally { LicenseRequest.find = orig; }
});
