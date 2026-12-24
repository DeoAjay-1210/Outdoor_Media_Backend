require("dotenv").config();
const test = require("node:test");
const assert = require("node:assert");
const LocationController = require("../controllers/Admin/LocationController/LocationController");
const { parseErpResultSet, parseSelectOptions, GccErpError } = require("../utils/gccErpClient");

function mockRes() {
  return {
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
}

async function call(fn, query) {
  const res = mockRes();
  await fn({ query }, res);
  return res;
}

// ── parser (offline) ─────────────────────────────────────────
test("P1 parses ResultSet.Result into label/value strings", () => {
  const out = parseErpResultSet('{"ResultSet":{"Result":[{"Text":"N015","Value":"18901"},{"Text":" N001 ","Value":"018887"}]}}');
  assert.deepStrictEqual(out, [
    { label: "N015", value: "18901" },
    { label: "N001", value: "018887" },
  ]);
});

test("P2 empty Result array is a valid empty list", () => {
  assert.deepStrictEqual(parseErpResultSet('{"ResultSet":{"Result":[]}}'), []);
});

test("P3 missing ResultSet / Result / invalid JSON throw GccErpError", () => {
  assert.throws(() => parseErpResultSet("{}"), GccErpError);
  assert.throws(() => parseErpResultSet('{"ResultSet":{}}'), GccErpError);
  assert.throws(() => parseErpResultSet("<html>Not Found</html>"), GccErpError);
});

test("P4 parses the zone <select> and skips the -1 placeholder", () => {
  const html = '<select name="appDetails.zone" id="zone"><option value="-1">-- Select --</option><option value="42509">HQ</option><option value="18872">N01</option></select>';
  assert.deepStrictEqual(parseSelectOptions(html, "zone"), [
    { label: "HQ", value: "42509" },
    { label: "N01", value: "18872" },
  ]);
  assert.strictEqual(parseSelectOptions("<p></p>", "zone"), null);
});

// ── validation (offline) ─────────────────────────────────────
test("V1 missing or non-numeric parent ids return 400", async () => {
  assert.strictEqual((await call(LocationController.getWards, {})).statusCode, 400);
  assert.strictEqual((await call(LocationController.getWards, { zone: "18872" })).statusCode, 400);
  assert.strictEqual((await call(LocationController.getAreas, { wardId: "N015" })).statusCode, 400);
  assert.strictEqual((await call(LocationController.getLocations, { areaId: "" })).statusCode, 400);
  assert.strictEqual((await call(LocationController.getStreets, { locationId: "1;x" })).statusCode, 400);
});

// ── live GCC ERP (needs GCC_ERP_USERNAME / GCC_ERP_PASSWORD) ─
const live = { skip: !(process.env.GCC_ERP_USERNAME && process.env.GCC_ERP_PASSWORD) && "GCC ERP credentials not set" };
// Labels are returned verbatim from the ERP (some contain double spaces), so compare with whitespace collapsed.
const norm = (s) => s.replace(/\s+/g, " ").replace(/\s+\)/g, ")").trim();
const has = (data, label, value) => data.some((o) => norm(o.label) === norm(label) && o.value === value);

test("L1 zones come from the official form (incl. HQ)", live, async () => {
  const res = await call(LocationController.getZones, {});
  assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
  console.log("zones:", res.body.data.length, res.body.data.map((z) => `${z.label}=${z.value}`).join(", "));
  assert.ok(has(res.body.data, "N01", "18872"));
  assert.ok(has(res.body.data, "N02", "18873"));
});

test("L2 zoneId 18872 → 14 wards N001..N014 (18887..18900)", live, async () => {
  const { statusCode, body } = await call(LocationController.getWards, { zoneId: "18872" });
  assert.strictEqual(statusCode, 200, JSON.stringify(body));
  assert.strictEqual(body.data.length, 14);
  for (let i = 0; i < 14; i++) assert.ok(has(body.data, `N${String(i + 1).padStart(3, "0")}`, String(18887 + i)));
});

test("L3 zoneId 18873 → 8 wards N015..N022", live, async () => {
  const { statusCode, body } = await call(LocationController.getWards, { zoneId: "18873" });
  assert.strictEqual(statusCode, 200, JSON.stringify(body));
  const expected = [["N015", "18901"], ["N016", "18902"], ["N017", "18903"], ["N018", "18904"], ["N019", "18905"], ["N020", "18906"], ["N021", "18907"], ["N022", "92157"]];
  assert.strictEqual(body.data.length, expected.length);
  for (const [l, v] of expected) assert.ok(has(body.data, l, v), `${l} → ${v}`);
});

test("L4 wardId 18901 → EDYANCHAVADI 19133", live, async () => {
  const { statusCode, body } = await call(LocationController.getAreas, { wardId: "18901" });
  assert.strictEqual(statusCode, 200, JSON.stringify(body));
  assert.ok(has(body.data, "EDYANCHAVADI", "19133"));
});

test("L5 areaId 19133 → 20 locations", live, async () => {
  const { statusCode, body } = await call(LocationController.getLocations, { areaId: "19133" });
  assert.strictEqual(statusCode, 200, JSON.stringify(body));
  const expected = [["MANALI NEW TOWN", "19233"], ["T.H.ROAD", "19338"], ["KANNI KOILMEDU", "19234"], ["OLD NAPPALAYAM", "19441"], ["EDYANCHAVADI MAIN ROAD", "19823"], ["OLD COLONY", "19824"], ["LAKSHMI NAGAR", "19912"], ["NEW COLONY", "19913"], ["PONNIAMMAN NAGAR", "21349"], ["NEW NAPPALAYAM", "21311"], ["EDYANCHAVADI", "21312"], ["VINAYAGAR KOIL", "20120"], ["VINAYAGAR KOIL STREET", "47937"], ["CHINNA EACHANGUZHI", "47961"], ["PERUMAL KOIL STREET", "47962"], ["PILLAIAR KOIL", "47968"], ["VADUGARPALAYAM", "47973"], ["PERIYA EACHANKUZHI", "47981"], ["SAKTHI KOIL", "47987"], ["GANGAIAMMAN KOIL", "47928"]];
  assert.strictEqual(body.data.length, 20);
  for (const [l, v] of expected) assert.ok(has(body.data, l, v), `${l} → ${v}`);
});

test("L6 locationId 19441 → the 19 known streets (live ERP may have more)", live, async () => {
  const { statusCode, body } = await call(LocationController.getStreets, { locationId: "19441" });
  assert.strictEqual(statusCode, 200, JSON.stringify(body));
  const expected = [["PERUMAL KOIL STREET", "22810"], ["OLD COLONY", "25300"], ["GANGAIAMMAN KOIL STREET", "48214"], ["OLD NAPALAYAM CROSS STREET", "48417"], ["CHINNA EACHANGUZHI GANGAIAMMAN KOIL STREET", "48465"], ["OLD NAPALAYAM SALAI", "48492"], ["OLD COLONY CROSS STREET", "48087"], ["VINAYAGAR KOIL STREET", "48306"], ["OLD NAPALAYAM NEW COLONY (CHENGAIAMMAN KOIL STREET TH ROAD TO RIVER)", "48569"], ["OLD COLONY 1ST STREET", "48333"], ["Old Colony 2nd Street 1st Lane", "92661"], ["Old Colony 2nd Street 2nd Lane", "92662"], ["Old Colony 2nd Street 4th Lane", "92663"], ["Thirumurugan Nagar 1st Lane", "92664"], ["Thirumurugan Nagar 2nd Lane", "92665"], ["Thirumurugan Nagar 3rd Lane", "92666"], ["Thirumurugan Nagar 4th Lane", "92667"], ["Thirumurugan Nagar 5th Lane", "92668"], ["Thirumurugan Nagar Main Street", "92669"]];
  console.log("streets for 19441:", body.data.length);
  // GCC adds streets over time (e.g. "Old Colony 2nd Street 3rd Lane" → 98390 appeared after the 19 below were captured).
  assert.ok(body.data.length >= expected.length);
  for (const [l, v] of expected) assert.ok(has(body.data, l, v), `${l} → ${v}`);
});
