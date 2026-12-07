// ✅ NEW — to / cc of the License & EB mails (license CMD mail, EB CMD mail, EB bill mail).
// .env LICENSE_EB_TO_EMAIL / LICENSE_EB_CC_EMAIL (comma separated).
// LICENSE_EB_TO_EMAIL not in .env at all → falls back to T0_EMail / CC_EMail (as before).
const mailEmailList = (v) => String(v || "").split(",").map((e) => e.trim()).filter(Boolean);

function licenseEbMailRecipients() {
  if (process.env.LICENSE_EB_TO_EMAIL === undefined) {
    return { to: mailEmailList(process.env.T0_EMail), cc: mailEmailList(process.env.CC_EMail), toKey: "T0_EMail" };
  }
  return { to: mailEmailList(process.env.LICENSE_EB_TO_EMAIL), cc: mailEmailList(process.env.LICENSE_EB_CC_EMAIL), toKey: "LICENSE_EB_TO_EMAIL" };
}

/** { to, cc? } for a mail payload */
const recipientFields = () => {
  const { to, cc } = licenseEbMailRecipients();
  return { to, ...(cc.length ? { cc } : {}) };
};

module.exports = { licenseEbMailRecipients, recipientFields, mailEmailList };
