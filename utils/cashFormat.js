// ─────────────────────────────────────────────────────────────
// CASH MAIL FORMAT — "Cash <amount>/- given to <landlord(s)> (<DD/MM/YYYY>) for <site> (<SITE CODE>)"
// Finds a Finance line that TRIES to report a Cash payment but cannot be used, says what is wrong
// and builds the correct line. Used by the UTR processor, the UTR error chat and the Excel tracker.
// ─────────────────────────────────────────────────────────────
const { stripQuoted, extractCashLines } = require("./utrExtractor");

const hasSiteCode = (line, code) => new RegExp("(?<![A-Za-z0-9])" + String(code).replace(/[^A-Za-z0-9]/g, "\\$&") + "(?![A-Za-z0-9])", "i").test(String(line || ""));
const DATE = /\d{1,2}\s*[\/.\-]\s*(?:\d{1,2}|[A-Za-z]{3,9})\s*[\/.\-]\s*\d{2,4}/;
const AMOUNT = /\d[\d,]{2,}|\d\s*\/-/;

/** Paragraphs of a mail (quoted text removed) that look like a Cash payment statement. */
function cashAttempts(text) {
  return String(stripQuoted(text) || "")
    .split(/\r?\n[ \t]*\r?\n/)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter((p) => /\bcash\b/i.test(p) && /\b(given|paid|handed|gave|sent|settled|to)\b/i.test(p) && (DATE.test(p) || AMOUNT.test(p)) && !extractCashLines(p).length)
    .map((p) => p.slice(0, 400));
}

/** What stops this line from being used for a bill with these site codes. [] = the line is fine. */
function lineProblems(line, codes) {
  const out = [];
  const t = String(line || "");
  const given = /\bgiven\s+to\b/i.exec(t);
  if (!given) out.push('The words "given to" are missing');
  const after = given ? t.slice(given.index + given[0].length) : t;
  const bracket = /\(([^)]*)\)/.exec(after);
  if (given && !/[A-Za-z]/.test(after.split("(")[0])) out.push('The landlord name is missing after "given to"');
  if (!DATE.test(t)) out.push("The date is missing - write it in brackets as (DD/MM/YYYY)");
  else if (!bracket || !DATE.test(bracket[1])) out.push("The date must be in brackets right after the landlord name: (DD/MM/YYYY)");
  const missing = (codes || []).filter((c) => !hasSiteCode(t, c));
  if (missing.length) out.push("Site Code " + missing.join(", ") + " of this bill is not written (missing or wrong)");
  return out;
}

const dmy = (ymd) => String(ymd || "").slice(0, 10).split("-").reverse().join("/");
/** Why the bracket date of a "given to" line cannot be the Paid Date. [] = usable. */
function dateProblems(dates, sentDate, approvalDate) {
  const ds = [...new Set((dates || []).map((d) => d.date).filter(Boolean))];
  if (!ds.length) return ["No valid date in the brackets - write (DD/MM/YYYY)"];
  if (ds.length > 1) return ["More than one date is written - write only one date"];
  const out = [];
  if (sentDate && ds[0] > String(sentDate).slice(0, 10)) out.push("Date " + dmy(ds[0]) + " is after the mail date " + dmy(sentDate));
  const approved = String(approvalDate || "").slice(0, 10);
  if (approved && ds[0] < approved) out.push("Date " + dmy(ds[0]) + " is before the approval date " + dmy(approved));
  return out;
}

/** The correct line for a bill. sites: [{ code, name }] */
function expectedCashLine({ amount, names, sites }) {
  const money = Number(amount) > 0 ? Math.round(Number(amount)).toLocaleString("en-IN") : "<amount>";
  const who = (names || []).filter(Boolean).join(", ") || "<Landlord name>";
  const where = (sites || []).filter((s) => s && s.code).map((s) => (s.name || "<site name>") + " (" + s.code + ")").join(", ") || "<site name> (<SITE CODE>)";
  return "Cash " + money + "/- given to " + who + " (DD/MM/YYYY) for " + where;
}

module.exports = { hasSiteCode, cashAttempts, lineProblems, dateProblems, expectedCashLine };
