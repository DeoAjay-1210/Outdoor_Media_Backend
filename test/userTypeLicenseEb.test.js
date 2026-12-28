// ✅ CHANGED — userType 7 (License & EB Executive) login is removed: register / login reject it and old
// tokens get 401 from the auth middleware. The Rental Executive (1) now handles License + EB. No DB.
const test = require("node:test");
const assert = require("node:assert");
const jwt = require("jsonwebtoken");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
const U = require("../controllers/Admin/UserController/UserController");
const User = require("../models/Admin/UserSchema/UserSchema");
const protect = require("../middleware/authMiddleware");

const mockRes = () => {
  const r = { status(c) { r.code = c; return r; }, json(j) { r.body = j; return r; } };
  return r;
};
const withStubs = async (stubs, fn) => {
  const saved = stubs.map(([obj, key]) => [obj, key, obj[key]]);
  stubs.forEach(([obj, key, v]) => { obj[key] = v; });
  try { return await fn(); } finally { saved.forEach(([obj, key, v]) => { obj[key] = v; }); }
};

test("UT7 register / login: userType 7 is valid (Site Executive)", async () => {
  assert.strictEqual(new User({ userName: "x", userPhone: "1", userType: 7 }).validateSync(), undefined);
});

test("UT7 auth middleware: a token of userType 7 gets 403 on RMS APIs; other roles pass", async () => {
  const run = async (userType) => {
    const token = jwt.sign({ id: "u1", userType, userName: "U" }, process.env.JWT_SECRET);
    const res = mockRes();
    let nextCalled = false;
    const ret = protect({ headers: { authorization: `Bearer ${token}` }, originalUrl: "/admin/media-list" }, res, () => { nextCalled = true; });
    if (ret && typeof ret.then === "function") await ret;
    return { res, nextCalled };
  };
  const exec7 = await run(7);
  assert.strictEqual(exec7.res.code, 403);
  assert.match(exec7.res.body.message, /Site Executive is restricted/);
  assert.strictEqual(exec7.nextCalled, false);
  const exec1 = await run(1);
  assert.strictEqual(exec1.res.code, undefined);
  assert.strictEqual(exec1.nextCalled, true);
});
