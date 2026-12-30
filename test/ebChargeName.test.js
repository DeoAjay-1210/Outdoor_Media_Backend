// ✅ NEW — EB balance charge names (dropdown master list). Models stubbed — no DB.
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const EbChargeName = require("../models/Admin/EbMasterSchema/EbChargeNameSchema");
const EbMaster = require("../models/Admin/EbMasterSchema/EbMasterSchema");
const CN = require("../controllers/Admin/EbMasterController/EbChargeNameController");

const oid = () => new mongoose.Types.ObjectId();
const EXEC = { _id: oid(), userType: 1, userName: "Ramesh" };
const REXEC = { _id: oid(), userType: 1, userName: "Ajay" };
const RM = { _id: oid(), userType: 2, userName: "Manager" };
const q = (v) => ({ lean: async () => v });
const mockRes = () => {
  const r = { status(c) { r.code = c; return r; }, json(j) { r.body = j; return r; } };
  return r;
};

let saved;
let lines;
const run = async (fn, body, user = EXEC) => {
  const res = mockRes();
  const orig = [EbChargeName.find, EbChargeName.create, EbMaster.find];
  EbChargeName.find = () => q(saved);
  EbChargeName.create = async (o) => { saved.push(o); return o; };
  EbMaster.find = () => q(lines);
  try {
    await fn({ body, user }, res);
  } finally {
    [EbChargeName.find, EbChargeName.create, EbMaster.find] = orig;
  }
  return res;
};

test("charge names: saved + already-used names, no duplicates (case / spaces), A → Z, search", async () => {
  saved = [{ name: "Wireman", nameKey: "old name" }]; // name changed in the DB, key left old
  lines = [
    { balanceRequest: { items: [{ name: "wireman " }, { name: "AE" }, { name: "Line  Shifting" }] } },
    { balanceRequest: { items: [{ name: "ae" }] } },
  ];
  let res = await run(CN.listEbChargeNames, {});
  assert.strictEqual(res.code, 200);
  assert.deepStrictEqual(res.body.data.list, [
    { name: "AE", saved: false },
    { name: "Line Shifting", saved: false },
    { name: "Wireman", saved: true },
  ]);
  res = await run(CN.listEbChargeNames, { search: "  WIRE " });
  assert.deepStrictEqual(res.body.data.list.map((n) => n.name), ["Wireman"]);
});

test("save a charge name: new → saved; same name in any case → the existing one; roles; validation", async () => {
  saved = [{ name: "Wireman", nameKey: "wireman" }];
  lines = [{ balanceRequest: { items: [{ name: "AE" }] } }];

  let res = await run(CN.saveEbChargeName, { name: "  Cable   Laying " }, REXEC);
  assert.strictEqual(res.code, 200);
  assert.deepStrictEqual(res.body.data, { name: "Cable Laying", created: true });
  assert.deepStrictEqual([saved[1].name, saved[1].nameKey, saved[1].createdBy], ["Cable Laying", "cable laying", "Ajay"]);

  res = await run(CN.saveEbChargeName, { name: "WIREMAN" });
  assert.deepStrictEqual(res.body.data, { name: "Wireman", created: false });
  assert.strictEqual(res.body.message, "Charge name already exists");
  assert.strictEqual(saved.length, 2);

  // used in a balance request but not saved → saved with the spelling already in use
  res = await run(CN.saveEbChargeName, { name: "ae" });
  assert.deepStrictEqual(res.body.data, { name: "AE", created: true });
  assert.strictEqual(saved.length, 3);

  res = await run(CN.saveEbChargeName, { name: "   " });
  assert.strictEqual(res.code, 400);
  assert.match(res.body.message, /name is required/);
  res = await run(CN.saveEbChargeName, { name: "x".repeat(61) });
  assert.match(res.body.message, /at most 60 characters/);
  res = await run(CN.saveEbChargeName, { name: "Other" }, RM);
  assert.strictEqual(res.code, 403);
});
