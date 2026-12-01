// ✅ NEW — userType 7 (License & EB Executive): register needs LICENSE_EB_REGISTER_PASSWORD. No DB.
const test = require("node:test");
const assert = require("node:assert");

process.env.LICENSE_EB_REGISTER_PASSWORD = "test-lic-eb-pass";
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret"; // token on register
const UserPath = require.resolve("../controllers/Admin/UserController/UserController");
delete require.cache[UserPath]; // read the env value above
const U = require("../controllers/Admin/UserController/UserController");
const User = require("../models/Admin/UserSchema/UserSchema");

const mockRes = () => {
  const r = { status(c) { r.code = c; return r; }, json(j) { r.body = j; return r; } };
  return r;
};
const withStubs = async (stubs, fn) => {
  const saved = stubs.map(([obj, key]) => [obj, key, obj[key]]);
  stubs.forEach(([obj, key, v]) => { obj[key] = v; });
  try { return await fn(); } finally { saved.forEach(([obj, key, v]) => { obj[key] = v; }); }
};
const body = (extra = {}) => ({ userName: "License User", userPhone: "9000000007", userType: 7, pin: "1234", ...extra });

test("UT7 register: userType 7 needs the License & EB registration password; label in the response", async () => {
  let saved = null;
  await withStubs([
    [User, "findOne", async () => null],
    [User.prototype, "save", async function () { saved = this; return this; }],
  ], async () => {
    let res = mockRes();
    await U.registerUser({ body: body() }, res);
    assert.strictEqual(res.code, 400); assert.match(res.body.message, /License & EB Executive registration password is required/);
    res = mockRes();
    await U.registerUser({ body: body({ registerPassword: "wrong" }) }, res);
    assert.strictEqual(res.code, 400); assert.match(res.body.message, /Invalid License & EB Executive registration password/);
    res = mockRes();
    await U.registerUser({ body: body({ registerPassword: "test-lic-eb-pass" }) }, res);
    assert.ok([200, 201].includes(res.code), JSON.stringify(res.body));
    assert.strictEqual(saved.userType, 7);
    assert.strictEqual(JSON.stringify(res.body).includes("License & EB Executive"), true);
  });
  assert.strictEqual(new User({ userName: "x", userPhone: "1", userType: 7 }).validateSync(), undefined);
  assert.ok(new User({ userName: "x", userPhone: "1", userType: 8 }).validateSync());
});
