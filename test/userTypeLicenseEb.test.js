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

test("UT7 register / login: userType 7 is rejected (login removed)", async () => {
  let saved = null;
  let looked = false;
  await withStubs([
    [User, "findOne", () => { looked = true; return { select: async () => null }; }],
    [User.prototype, "save", async function () { saved = this; return this; }],
  ], async () => {
    let res = mockRes();
    await U.registerUser({ body: { userName: "License User", userPhone: "9000000007", userType: 7, pin: "1234", registerPassword: "x" } }, res);
    assert.strictEqual(res.code, 400);
    assert.match(res.body.message, /Valid userType is required/);
    assert.strictEqual(res.body.message.includes("License & EB"), false);
    res = mockRes();
    await U.loginUser({ body: { userPhone: "9000000007", userType: 7, pin: "1234" } }, res);
    assert.strictEqual(res.code, 400);
    assert.match(res.body.message, /Valid userType is required/);
  });
  assert.strictEqual(saved, null);
  assert.strictEqual(looked, false);
  // older user documents with userType 7 still load / validate (no data migration needed)
  assert.strictEqual(new User({ userName: "x", userPhone: "1", userType: 7 }).validateSync(), undefined);
});

test("UT7 auth middleware: a token of userType 7 gets 401; other roles pass", async () => {
  const run = async (userType) => {
    const token = jwt.sign({ id: "u1", userType, userName: "U" }, process.env.JWT_SECRET);
    const res = mockRes();
    let nextCalled = false;
    const ret = protect({ headers: { authorization: `Bearer ${token}` } }, res, () => { nextCalled = true; });
    if (ret && typeof ret.then === "function") await ret;
    return { res, nextCalled };
  };
  const removed = await run(7);
  assert.strictEqual(removed.res.code, 401);
  assert.match(removed.res.body.message, /login has been removed/);
  assert.strictEqual(removed.nextCalled, false);
  const exec = await run(1);
  assert.strictEqual(exec.res.code, undefined);
  assert.strictEqual(exec.nextCalled, true);
});
