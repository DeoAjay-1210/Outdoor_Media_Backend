// ✅ NEW — License mail and EB mails use separate to / cc keys (no DB).
const test = require("node:test");
const assert = require("node:assert");
const { licenseEbMailRecipients, recipientFields } = require("../utils/licenseEbMailRecipients");

const KEYS = ["LICENSE_TO_EMAIL", "LICENSE_CC_EMAIL", "EB_TO_EMAIL", "EB_CC_EMAIL", "T0_EMail", "CC_EMail"];

function withEnv(vals, fn) {
  const prev = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  try {
    KEYS.forEach((k) => delete process.env[k]);
    Object.assign(process.env, vals);
    fn();
  } finally {
    KEYS.forEach((k) => (prev[k] === undefined ? delete process.env[k] : (process.env[k] = prev[k])));
  }
}

test("license and EB mails read their own to / cc keys", () => {
  withEnv({ LICENSE_TO_EMAIL: "lic@x.com", LICENSE_CC_EMAIL: "lcc1@x.com, lcc2@x.com", EB_TO_EMAIL: "eb@x.com", EB_CC_EMAIL: "", T0_EMail: "old@x.com" }, () => {
    assert.deepStrictEqual(recipientFields("license"), { to: ["lic@x.com"], cc: ["lcc1@x.com", "lcc2@x.com"] });
    assert.deepStrictEqual(recipientFields("eb"), { to: ["eb@x.com"] });
    assert.strictEqual(licenseEbMailRecipients("license").toKey, "LICENSE_TO_EMAIL");
    assert.strictEqual(licenseEbMailRecipients("eb").toKey, "EB_TO_EMAIL");
  });
});

test("a TO key not set falls back to T0_EMail / CC_EMail, per mail kind", () => {
  withEnv({ EB_TO_EMAIL: "eb@x.com", T0_EMail: "old@x.com", CC_EMail: "cc@x.com" }, () => {
    assert.deepStrictEqual(recipientFields("license"), { to: ["old@x.com"], cc: ["cc@x.com"] });
    assert.strictEqual(licenseEbMailRecipients("license").toKey, "T0_EMail");
    assert.deepStrictEqual(recipientFields("eb"), { to: ["eb@x.com"] });
  });
});

test("an empty TO key means no recipients (mail is skipped), unknown kind throws", () => {
  withEnv({ LICENSE_TO_EMAIL: "", T0_EMail: "old@x.com" }, () => {
    assert.deepStrictEqual(recipientFields("license"), { to: [] });
  });
  assert.throws(() => recipientFields("other"), /Unknown mail kind/);
});
