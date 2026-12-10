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

test("UT7-A userType 7 passes the role check on the 4 APIs (stops at the 400 filter check)", async () => {
  for (const [name, fn, body] of [["dashboard/v2", D.getDashboardV2, BAD_DASH], ["rental-details", D.getRentalDetailsV2, BAD_DASH], ["rent", RA.getRentAnalytics, BAD_RA], ["overview", RA.getOverview, BAD_RA]]) {
    const res = await call(fn, 7, body);
    assert.strictEqual(res.code, 400, `${name}: ${JSON.stringify(res.body)}`);
    assert.match(res.body.message, /endDate must be on or after startDate/);
  }
  // rent popup (body.rows) path too
  const res = await call(RA.getRentAnalytics, 7, { ...BAD_RA, rows: { page: 1 } });
  assert.strictEqual(res.code, 400);
});

test("UT7-B userType 7 still 403 on the other dashboard APIs; every report-analytics API is open to 7; other roles unchanged", async () => {
  const others = [D.getDrillV2, D.getLedgerMismatchV2, D.getActivityV2].filter(Boolean);
  assert.ok(others.length >= 3);
  for (const fn of others) {
    const res = await call(fn, 7, BAD_RA);
    assert.strictEqual(res.code, 403, JSON.stringify(res.body));
  }
  // ✅ CHANGED — report analytics: every user type (1-7) → 7 passes the role check (stops at the 400 filter check)
  for (const fn of [RA.getGstAnalytics, RA.getPaymentAnalytics, RA.getTdsAnalytics, RA.getMediaAnalytics, RA.getBillAnalytics]) {
    const res = await call(fn, 7, BAD_RA);
    assert.strictEqual(res.code, 400, JSON.stringify(res.body));
  }
  assert.strictEqual((await call(RA.getPaymentAnalytics, 7, { ...BAD_RA, rows: { page: 1 } })).code, 400); // outstanding / payments popup
  assert.strictEqual((await call(RA.getPaymentAnalytics, 8, BAD_RA)).code, 403);
  assert.strictEqual((await call(D.getDashboardV2, 1, BAD_DASH)).code, 400);
  assert.strictEqual((await call(RA.getRentAnalytics, 5, BAD_RA)).code, 400);
  assert.strictEqual((await call(D.getDashboardV2, 8, BAD_DASH)).code, 403);
  assert.strictEqual((await call(RA.getOverview, 0, BAD_RA)).code, 403);
});
