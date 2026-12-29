// ✅ NEW — License & EB Executive (userType 7): only /admin/dashboard/v2, /dashboard/rental-details, /report-analytics/rent
// and every /report-analytics API are open (✅ CHANGED — all report analytics); the other dashboard APIs stay 403.
// A bad date range is sent so an allowed call stops at the filter check (400) — no DB.
const test = require("node:test");
const assert = require("node:assert");
const D = require("../controllers/Admin/DashboardController/DashboardController");
const RA = require("../controllers/Admin/ReportAnalyticsController/ReportAnalyticsController");

const mockRes = () => {
  const r = { status(c) { r.code = c; return r; }, json(j) { r.body = j; return r; } };
  return r;
};
const call = async (fn, userType, body) => {
  const res = mockRes();
  await fn({ body, query: {}, user: { userType, userName: "U" } }, res);
  return res;
};
const BAD_DASH = { date: "custom", startDate: "2026-12-31", endDate: "2026-01-01" };
const BAD_RA = { startDate: "2026-12-31", endDate: "2026-01-01" };

test("UT7-A userType 7 gets 403 on dashboard and analytics APIs (Site Executive restricted)", async () => {
  for (const [name, fn, body] of [["dashboard/v2", D.getDashboardV2, BAD_DASH], ["rental-details", D.getRentalDetailsV2, BAD_DASH], ["rent", RA.getRentAnalytics, BAD_RA], ["overview", RA.getOverview, BAD_RA]]) {
    const res = await call(fn, 7, body);
    assert.strictEqual(res.code, 403, `${name}: ${JSON.stringify(res.body)}`);
  }
});

test("UT7-B userType 7 gets 403 on all other dashboard and report-analytics APIs", async () => {
  const others = [D.getDrillV2, D.getLedgerMismatchV2, D.getActivityV2].filter(Boolean);
  assert.ok(others.length >= 3);
  for (const fn of others) {
    const res = await call(fn, 7, BAD_RA);
    assert.strictEqual(res.code, 403, JSON.stringify(res.body));
  }
  for (const fn of [RA.getGstAnalytics, RA.getPaymentAnalytics, RA.getTdsAnalytics, RA.getMediaAnalytics, RA.getBillAnalytics]) {
    const res = await call(fn, 7, BAD_RA);
    assert.strictEqual(res.code, 403, JSON.stringify(res.body));
  }
  assert.strictEqual((await call(D.getDashboardV2, 1, BAD_DASH)).code, 400);
  assert.strictEqual((await call(RA.getRentAnalytics, 5, BAD_RA)).code, 400);
  assert.strictEqual((await call(D.getDashboardV2, 7, BAD_DASH)).code, 403);
});
