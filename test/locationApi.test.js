const test = require("node:test");
const assert = require("node:assert");
const LocationController = require("../controllers/Admin/LocationController/LocationController");

function mockRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    },
  };
  return res;
}

test("LOC1 getZones returns non-empty list of zones", async () => {
  const req = {};
  const res = mockRes();
  await LocationController.getZones(req, res);

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.success, true);
  assert.ok(Array.isArray(res.body.data));
  assert.ok(res.body.data.length > 0);

  const zone09 = res.body.data.find((z) => z.code === "09" || z.code === "9");
  assert.ok(zone09, "Zone 09 should be present in zone list");
  assert.ok(zone09.name.includes("09"), "Zone name should contain code 09");
});

test("LOC2 getWards for Zone 09 returns Wards including 109", async () => {
  const req = { query: { zone: "09" } };
  const res = mockRes();
  await LocationController.getWards(req, res);

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.success, true);
  assert.ok(Array.isArray(res.body.data));
  assert.ok(res.body.data.length > 0);

  const ward109 = res.body.data.find((w) => w.code === "109");
  assert.ok(ward109, "Ward 109 should be present in Zone 09 wards list");
});

test("LOC3 getWards with missing zone returns empty data", async () => {
  const req = { query: {} };
  const res = mockRes();
  await LocationController.getWards(req, res);

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.success, true);
  assert.deepStrictEqual(res.body.data, []);
});

test("LOC4 getAreas for Zone 09, Ward 109 returns Choolaimedu", async () => {
  const req = { query: { zone: "09", ward: "109" } };
  const res = mockRes();
  await LocationController.getAreas(req, res);

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.success, true);
  assert.ok(Array.isArray(res.body.data));

  const choolaimedu = res.body.data.find((a) => a.name.toLowerCase() === "choolaimedu");
  assert.ok(choolaimedu, "Area Choolaimedu should be present in Zone 09 / Ward 109");
});

test("LOC5 getLocalities for Zone 09, Ward 109, Area Choolaimedu returns Abith Nagar with locality_id", async () => {
  const req = { query: { zone: "09", ward: "109", area: "Choolaimedu" } };
  const res = mockRes();
  await LocationController.getLocalities(req, res);

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.success, true);
  assert.ok(Array.isArray(res.body.data));

  const abith = res.body.data.find((l) => l.name.toLowerCase() === "abith nagar");
  assert.ok(abith, "Locality Abith Nagar should be present");
  assert.strictEqual(String(abith.locality_id), "793", "Locality ID for Abith Nagar should be 793");
});

test("LOC6 getStreets for Zone 09, Ward 109, Area Choolaimedu, Locality Abith Nagar returns Abith Nagar street with road_id", async () => {
  const req = { query: { zone: "09", ward: "109", area: "Choolaimedu", locality: "Abith Nagar" } };
  const res = mockRes();
  await LocationController.getStreets(req, res);

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.success, true);
  assert.ok(Array.isArray(res.body.data));

  const abithStreet = res.body.data.find((s) => s.name.toLowerCase() === "abith nagar");
  assert.ok(abithStreet, "Street Abith Nagar should be present");
  assert.strictEqual(String(abithStreet.road_id), "2835", "Road ID for Abith Nagar street should be 2835");
  assert.strictEqual(abithStreet.street_location, "Inner Street");
});

test("LOC7 Single quote escaping in queries handles apostrophes safely", async () => {
  const req = { query: { zone: "09", ward: "109", area: "St. Mary's", locality: "O'Connors" } };
  const res = mockRes();
  // Should not throw SQL syntax error
  await LocationController.getStreets(req, res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.success, true);
});
