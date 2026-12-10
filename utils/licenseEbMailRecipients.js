// ✅ CHANGED — to / cc of the License mails and the EB mails are separate.
// License mail (license CMD mail)          → .env LICENSE_TO_EMAIL / LICENSE_CC_EMAIL
// EB mails (EB CMD mail, EB bill mail)     → .env EB_TO_EMAIL / EB_CC_EMAIL
// (comma separated). TO key not in .env at all → falls back to T0_EMail / CC_EMail (as before).
const mailEmailList = (v) => String(v || "").split(",").map((e) => e.trim()).filter(Boolean);

const MAIL_KEYS = {
  license: { to: "LICENSE_TO_EMAIL", cc: "LICENSE_CC_EMAIL" },
  eb: { to: "EB_TO_EMAIL", cc: "EB_CC_EMAIL" },
};

/** kind: "license" | "eb" */
function licenseEbMailRecipients(kind) {
  const keys = MAIL_KEYS[kind];
  if (!keys) throw new Error(`Unknown mail kind: ${kind}`);
  if (process.env[keys.to] === undefined) {
    return { to: mailEmailList(process.env.T0_EMail), cc: mailEmailList(process.env.CC_EMail), toKey: "T0_EMail" };
  }
  return { to: mailEmailList(process.env[keys.to]), cc: mailEmailList(process.env[keys.cc]), toKey: keys.to };
}

/** { to, cc? } for a mail payload — kind: "license" | "eb" */
const recipientFields = (kind) => {
  const { to, cc } = licenseEbMailRecipients(kind);
  return { to, ...(cc.length ? { cc } : {}) };
};

module.exports = { licenseEbMailRecipients, recipientFields, mailEmailList, MAIL_KEYS };
