// ─────────────────────────────────────────────────────────────
// ✅ NEW — TNPDCL bill-status page: tolerant HTML parsing (pure, no network).
// The website is a JSF / PrimeFaces page whose markup can change at any time, so
// every value is looked up by its label / column header text, never by position,
// and every field may be missing. Nothing here throws on odd markup.
// ─────────────────────────────────────────────────────────────

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'", "#160": " " };
const decode = (s) =>
  String(s || "").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    const k = e.toLowerCase();
    if (ENTITIES[k] !== undefined) return ENTITIES[k];
    if (k.startsWith("#x")) return String.fromCodePoint(parseInt(k.slice(2), 16) || 32);
    if (k.startsWith("#")) return String.fromCodePoint(Number(k.slice(1)) || 32);
    return m;
  });
/** inner HTML → plain text on one line */
const textOf = (html) =>
  decode(String(html || "").replace(/<br\s*\/?>/gi, " ").replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
const stripNoise = (html) =>
  String(html || "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ");
const attrOf = (tag, name) => {
  const m = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i").exec(tag || "");
  return m ? decode(m[2] ?? m[3] ?? "") : "";
};

// ── form page (Request 1) ──
/** the current javax.faces.ViewState of the page ("" when missing) */
const extractViewState = (html) => {
  for (const tag of String(html || "").match(/<input\b[^>]*>/gi) || []) {
    if (/javax\.faces\.ViewState/i.test(attrOf(tag, "name"))) return attrOf(tag, "value");
  }
  return "";
};
/**
 * The enquiry form: action (may carry ";SESSIONID=…"), form id, field names and the CAPTCHA image.
 * Field names fall back to the ones seen on the live page (serviceno / mob / cap / submit3).
 */
const extractForm = (html) => {
  const page = String(html || "");
  const forms = page.match(/<form\b[^>]*>[\s\S]*?<\/form>/gi) || [];
  const form = forms.find((f) => /serviceno|captcha/i.test(f)) || forms[0] || "";
  const formTag = (/<form\b[^>]*>/i.exec(form) || [""])[0];
  const inputs = form.match(/<input\b[^>]*>/gi) || [];
  const named = (re) => inputs.map((t) => attrOf(t, "name")).find((n) => re.test(n)) || "";
  const submit = inputs.find((t) => /submit/i.test(attrOf(t, "type")) && attrOf(t, "name"));
  const img = (page.match(/<img\b[^>]*>/gi) || []).find((t) => /captcha/i.test(attrOf(t, "src")) || /captcha/i.test(attrOf(t, "id")));
  return {
    action: attrOf(formTag, "action"),
    formId: attrOf(formTag, "id") || attrOf(formTag, "name"),
    enctype: attrOf(formTag, "enctype") || "application/x-www-form-urlencoded",
    serviceField: named(/^serviceno$/i) || named(/service/i) || "serviceno",
    mobileField: named(/^mob$/i) || named(/mob/i) || "mob",
    captchaField: named(/^cap$/i) || named(/cap/i) || "cap",
    submitName: submit ? attrOf(submit, "name") : "submit3",
    submitValue: submit ? attrOf(submit, "value") || "Submit" : "Submit",
    captchaSrc: img ? attrOf(img, "src") : "",
  };
};

// ── result page (Request 3) ──
/** every table row as text cells (th / td), nested tables flattened */
const rowsOf = (html) =>
  (String(html || "").match(/<tr\b[\s\S]*?<\/tr>/gi) || []).map((tr) =>
    (tr.match(/<t[hd]\b[\s\S]*?<\/t[hd]>/gi) || []).map(textOf),
  );
/** the page as text tokens in reading order (one token per cell / label / span / line) */
const tokensOf = (html) =>
  decode(
    String(html || "")
      .replace(/<\/(td|th|label|span|div|p|li|h\d|tr|dt|dd|b|strong)>/gi, "\n")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]*>/g, " "),
  )
    .split("\n")
    .map((t) => t.replace(/\s+/g, " ").trim())
    .filter(Boolean);

/** a slice of the page from a heading to the next known heading */
const sectionOf = (html, startRe, endRes = []) => {
  const page = String(html || "");
  const m = startRe.exec(page);
  if (!m) return "";
  const rest = page.slice(m.index);
  let end = rest.length;
  for (const re of endRes) {
    const e = re.exec(rest.slice(1));
    if (e && e.index + 1 < end) end = e.index + 1;
  }
  return rest.slice(0, end);
};

const CONSUMER_FIELDS = [
  ["name", /^(consumer|customer)\s*name$/i],
  ["consumerNumber", /^consumer\s*(no|number)\.?$/i],
  ["region", /^region(\s*name)?$/i],
  ["circle", /^circle(\s*name)?$/i],
  ["section", /^section(\s*name)?$/i],
  ["distribution", /^distribution(\s*name)?$/i],
  ["serviceNumber", /^(service|s\/?c)\s*(no|number)\.?$/i],
  ["meterNumber", /^meter\s*(no|number)\.?$/i],
  ["address", /^(address|service\s*address|consumer\s*address)$/i],
  ["serviceStatus", /^(service|connection)\s*status$/i],
  ["serviceCategory", /^(service\s*category|category|tariff\s*category)$/i],
  ["tariffCode", /^tariff(\s*code)?$/i],
  ["sanctionedLoad", /^(sanctioned|sanction)\s*load(\s*\(.*\))?$/i],
];
const cleanLabel = (t) => String(t || "").replace(/[:：]\s*$/, "").replace(/\s+/g, " ").trim();
const isLabel = (t) => CONSUMER_FIELDS.some(([, re]) => re.test(cleanLabel(t)));

/** consumer details by label: "Label | value" cells or "Label : value" text; missing → "" */
const parseConsumer = (html) => {
  const out = Object.fromEntries(CONSUMER_FIELDS.map(([k]) => [k, ""]));
  const tokens = tokensOf(stripNoise(html));
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    // "Label : value" in one token
    const inline = /^([^:：]{2,40})[:：]\s*(.+)$/.exec(tok);
    if (inline) {
      const hit = CONSUMER_FIELDS.find(([, re]) => re.test(cleanLabel(inline[1])));
      if (hit && !out[hit[0]]) {
        out[hit[0]] = inline[2].trim();
        continue;
      }
    }
    const hit = CONSUMER_FIELDS.find(([, re]) => re.test(cleanLabel(tok)));
    if (!hit || out[hit[0]]) continue;
    // value = next token that is not ":" and not another label
    for (let j = i + 1; j < Math.min(tokens.length, i + 4); j += 1) {
      const v = tokens[j].replace(/^[:：]\s*/, "").trim();
      if (!v) continue;
      if (!isLabel(v)) out[hit[0]] = v;
      break;
    }
  }
  return out;
};

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
/** "NOV" / "November" / "11" → 11; unknown → 0 */
const monthNumber = (v) => {
  const s = String(v || "").trim();
  if (/^\d{1,2}$/.test(s) && Number(s) >= 1 && Number(s) <= 12) return Number(s);
  const i = MONTHS.indexOf(s.slice(0, 3).toUpperCase());
  return i < 0 ? 0 : i + 1;
};
/** "Rs. 1,234.50" / "₹1234" / "1234.5 Cr" → number; no digits → null */
const amountOf = (v) => {
  const s = String(v || "").replace(/,/g, "");
  const m = /-?\d+(\.\d+)?/.exec(s);
  if (!m) return null;
  const n = Number(m[0]);
  return /\bcr\b/i.test(s) ? -Math.abs(n) : n;
};
/** "15-12-2026", "15/12/2026", "15-DEC-2026", "2026-12-15" (a time may follow); "12" or "2026" is not a date */
const isDateText = (v) => /^\s*(\d{1,2}[-/. ](\d{1,2}|[A-Za-z]{3,9})[-/. ]\d{2,4}|\d{4}-\d{1,2}-\d{1,2})\b/.test(String(v || ""));
/** the matching header cell with the shortest text: the live page's first cell also carries the table title
 *  ("... not paid with in due date ..."), which must not win over the real "Due Date**" column */
const findCol = (header, res) =>
  header.reduce((best, h, i) => (res.some((re) => re.test(h)) && (best < 0 || h.length < header[best].length) ? i : best), -1);

/**
 * "Dues To Be Paid Details": rows by header, the total row (if any) and the payable amount.
 * Never sums rows: the total row wins, else a single row, else the latest row (+ a warning).
 */
const parseDues = (html) => {
  const section = sectionOf(stripNoise(html), /dues\s*to\s*be\s*paid/i, [/consumption\s*charges/i, /collection\s*details/i, /<\/form>/i]);
  const result = { found: !!section, rows: [], totalRow: null, header: [] };
  if (!section) return result;
  const rows = rowsOf(section).filter((r) => r.some(Boolean));
  const hi = rows.findIndex((r) => r.some((c) => /due\s*date|bill\s*month|amount/i.test(c)));
  if (hi < 0) return result;
  const header = rows[hi];
  result.header = header;
  const col = {
    billMonth: findCol(header, [/bill\s*month|^month$/i]),
    billYear: findCol(header, [/bill\s*year|^year$/i]),
    accountDescription: findCol(header, [/acc(oun)?t\.?\s*desc/i]),
    amount: findCol(header, [/current\s*bill\s*amount|bill\s*amount|amount/i]),
    dueDate: findCol(header, [/due\s*date/i]),
    billDate: findCol(header, [/bill\s*date|assessment\s*date/i]),
    description: findCol(header, [/^description$|^desc/i]),
  };
  const cell = (r, i) => (i >= 0 && i < r.length ? r[i] : "");
  // the due date must be a date. When the columns are shifted, the row's only date is used if "Due Date" is the only date column
  const dueDateOf = (r) => {
    if (isDateText(cell(r, col.dueDate))) return cell(r, col.dueDate);
    const dates = r.filter(isDateText);
    const onlyDueColumn = col.dueDate >= 0 && header.filter((h) => /date/i.test(h)).length === 1;
    return onlyDueColumn && dates.length === 1 ? dates[0] : "";
  };
  for (const r of rows.slice(hi + 1)) {
    const joined = r.join(" ");
    if (/^\s*(grand\s*)?total\b/i.test(r[0] || "") || r.some((c) => /^(grand\s*)?total\s*:?$/i.test(c)) || (/\btotal\b/i.test(joined) && !cell(r, col.dueDate))) {
      const amounts = r.map(amountOf).filter((n) => n !== null);
      result.totalRow = { amount: col.amount >= 0 && amountOf(cell(r, col.amount)) !== null ? amountOf(cell(r, col.amount)) : amounts.length ? amounts[amounts.length - 1] : null, raw: r };
      continue;
    }
    if (r.length < 2) continue;
    result.rows.push({
      billMonth: cell(r, col.billMonth),
      billYear: cell(r, col.billYear),
      accountDescription: cell(r, col.accountDescription),
      amount: amountOf(cell(r, col.amount)),
      amountText: cell(r, col.amount),
      dueDate: dueDateOf(r),
      billDate: cell(r, col.billDate),
      description: cell(r, col.description),
    });
  }
  return result;
};

/** sort key of a row: year*100 + month (0 when unknown) */
const periodRank = (r) => (Number(String(r.billYear || "").replace(/\D/g, "")) || 0) * 100 + monthNumber(r.billMonth);

/**
 * "Consumption Charges and Collection Details": the latest billing entry and its final bill amount
 * (used only to cross-check the dues amount — never summed, never preferred over the dues total).
 */
const parseConsumption = (html) => {
  const section = sectionOf(stripNoise(html), /consumption\s*charges/i, [/dues\s*to\s*be\s*paid/i, /<\/form>/i]);
  if (!section) return { found: false, latest: null };
  const rows = rowsOf(section).filter((r) => r.some(Boolean));
  const hi = rows.findIndex((r) => r.some((c) => /month|year|assessment|bill\s*date/i.test(c)));
  if (hi < 0) return { found: true, latest: null };
  const header = rows[hi];
  const col = {
    billMonth: findCol(header, [/bill\s*month|^month$/i]),
    billYear: findCol(header, [/bill\s*year|^year$/i]),
    billDate: findCol(header, [/assessment\s*date|bill\s*date/i]),
    finalAmount: findCol(header, [/final\s*bill|net\s*amount|total\s*amount|bill\s*amount/i]),
    ccCharges: findCol(header, [/cc\s*charges|consumption\s*charges/i]),
    collected: findCol(header, [/collect(ion|ed)\s*amount|paid\s*amount/i]),
  };
  const cell = (r, i) => (i >= 0 && i < r.length ? r[i] : "");
  const entries = rows
    .slice(hi + 1)
    .filter((r) => r.length >= 2 && !/^\s*total\b/i.test(r[0] || ""))
    .map((r) => ({
      billMonth: cell(r, col.billMonth),
      billYear: cell(r, col.billYear),
      billDate: cell(r, col.billDate),
      finalAmount: amountOf(cell(r, col.finalAmount)),
      ccCharges: amountOf(cell(r, col.ccCharges)),
      collected: amountOf(cell(r, col.collected)),
    }));
  const latest = entries.slice().sort((a, b) => periodRank(b) - periodRank(a))[0] || null;
  return { found: true, latest };
};

/** "05/01/2027" / "05-01-2027" → "2027-01-05"; anything else → "" */
const isoOf = (v) => {
  const m = /^\s*(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})\b/.exec(String(v || ""));
  return m ? `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}` : "";
};
const nextDay = (iso) => new Date(Date.parse(`${iso}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);

/**
 * Meter assessments of the live "Consumption Charges & Collection Details" table, newest first.
 * The table is found by its sub-header row (Date | Entry Date | … in Units | … | Due Date | …); a data row
 * is read only when it has the same number of cells as that header.
 */
const parseAssessments = (html) => {
  const rows = rowsOf(stripNoise(html));
  const hi = rows.findIndex((r) => r.some((c) => /^entry\s*date$/i.test(c)) && r.some((c) => /in\s*units/i.test(c)));
  if (hi < 0) return [];
  const header = rows[hi];
  const at = (re) => header.findIndex((h) => re.test(h));
  const col = { date: at(/^(assessment\s*)?date$/i), units: at(/in\s*units/i), payable: at(/amount\s*to\s*be\s*paid/i), dueDate: at(/^due\s*date/i) };
  if (col.date < 0 || col.date > at(/^entry\s*date$/i)) return []; // the receipt's "Date" is not the assessment date
  return rows
    .slice(hi + 1)
    .filter((r) => r.length === header.length && isoOf(r[col.date]))
    .map((r) => ({
      date: isoOf(r[col.date]),
      units: amountOf(r[col.units]),
      payable: col.payable < 0 ? null : amountOf(r[col.payable]),
      dueDate: col.dueDate < 0 ? "" : isoOf(r[col.dueDate]),
    }))
    .sort((a, b) => b.date.localeCompare(a.date));
};

/** the assessment of the current bill (same due date) + its period: day after the previous assessment → assessment date */
const currentAssessment = (assessments, dueDate) => {
  const due = isoOf(dueDate);
  const i = due ? assessments.findIndex((a) => a.dueDate === due) : -1;
  if (i < 0) return null;
  const cur = assessments[i];
  const prev = assessments.slice(i + 1).find((a) => a.date < cur.date);
  return { billDate: cur.date, from: prev ? nextDay(prev.date) : "", to: prev ? cur.date : "", units: cur.units };
};

/**
 * website messages (PrimeFaces messages / growl / alert) → one error code, or "".
 * deep=true also scans the whole page text (only used when no consumer / bill data came back,
 * so words like "Service Status: Not available" on a real bill page are never read as errors).
 */
const classifyMessages = (html, { deep = false } = {}) => {
  const page = String(html || "");
  const msgs = [];
  for (const m of page.match(/<(span|div|li)\b[^>]*class="[^"]*ui-(messages|message|growl)[^"]*"[^>]*>[\s\S]*?<\/\1>/gi) || []) msgs.push(textOf(m));
  for (const m of page.matchAll(/alert\(\s*['"]([^'"]{3,200})['"]\s*\)/gi)) msgs.push(decode(m[1]));
  const text = msgs.join(" | ");
  const all = deep ? textOf(stripNoise(page)) : "";
  const has = (re) => re.test(text) || re.test(all);
  if (/ViewExpiredException|view\s*(could\s*not\s*be\s*restored|expired)/i.test(page)) return { code: "SESSION_EXPIRED", message: text };
  if (has(/(invalid|wrong|incorrect|mismatch)[^|]{0,30}captcha|captcha[^|]{0,30}(invalid|wrong|incorrect|mismatch|not\s*match)/i)) return { code: "INVALID_CAPTCHA", message: text };
  if (has(/captcha[^|]{0,30}expired/i)) return { code: "EXPIRED_CAPTCHA", message: text };
  // the live website's own wording: "Kindly … registered mobile number for the … service connection number" (code accepted,
  // mobile not registered for this connection) and "Kindly Check your Service connection number"
  if (has(/kindly[^|]{0,20}registered\s*mobile/i)) return { code: "INVALID_MOBILE", message: text };
  if (has(/kindly[^|]{0,12}service\s*connection/i)) return { code: "INVALID_SERVICE_NUMBER", message: text };
  if (has(/mobile[^|]{0,40}(invalid|not\s*(registered|match|linked)|incorrect)|(invalid|incorrect)[^|]{0,20}mobile/i)) return { code: "INVALID_MOBILE", message: text };
  if (has(/(service|s\/?c)[^|]{0,30}(invalid|not\s*(found|exist|available)|incorrect)|(invalid|incorrect)[^|]{0,20}(service|s\/?c)/i)) return { code: "INVALID_SERVICE_NUMBER", message: text };
  if (has(/session[^|]{0,20}(expired|timed?\s*out)/i)) return { code: "SESSION_EXPIRED", message: text };
  return { code: "", message: text };
};

/** same-host PDF / e-invoice links on the result page (absolute URLs); other hosts ignored */
const pdfLinksOf = (html, baseUrl) => {
  const out = [];
  let base;
  try {
    base = new URL(baseUrl);
  } catch {
    return out;
  }
  for (const tag of String(html || "").match(/<a\b[^>]*>[\s\S]*?<\/a>/gi) || []) {
    const href = attrOf(tag, "href");
    if (!href || /^(javascript|mailto|#)/i.test(href)) continue;
    if (!/\.pdf\b|e-?invoice|download|printbill|billcopy/i.test(href + " " + textOf(tag))) continue;
    try {
      const u = new URL(href, base);
      if (u.host === base.host && u.protocol === "https:") out.push(u.toString());
    } catch {
      /* ignore */
    }
  }
  return [...new Set(out)];
};

/**
 * Whole result page → { ok, code, consumer, currentBill, verification, dues, consumption, pdfLinks }.
 * ok=false (with a code) whenever no trustworthy current bill can be shown.
 */
const parseBillResponse = (html, baseUrl) => {
  const consumer = parseConsumer(html);
  const dues = parseDues(html);
  const consumption = parseConsumption(html);
  const msg = classifyMessages(html, { deep: !consumer.name && !dues.found });
  const stillForm = /name="serviceno"/i.test(String(html || "")) && !consumer.name && !dues.found;
  const fail = (code, message) => ({ ok: false, code, message, consumer, dues, consumption, pdfLinks: [] });

  // a page that shows consumer / dues data is a result page: words like "session expired" in its scripts or
  // hidden dialogs are not errors
  const hasData = !!consumer.name || dues.rows.length > 0;
  if (msg.code && !hasData) return fail(msg.code, msg.message);
  if (stillForm) return fail("INVALID_CAPTCHA_OR_INPUT", msg.message || "The website returned the enquiry form again (CAPTCHA or details not accepted)");
  if (!consumer.name && !consumer.serviceNumber && !dues.found) return fail("UNEXPECTED_HTML", "Consumer details were not found in the website response");
  if (!dues.found || (!dues.rows.length && !dues.totalRow)) return fail("NO_CURRENT_BILL", "No current bill (Dues To Be Paid Details) was found");

  const warnings = [];
  const latestRow = dues.rows.slice().sort((a, b) => periodRank(b) - periodRank(a))[0] || null;
  let billAmount = null;
  let amountSource = "";
  if (dues.totalRow && dues.totalRow.amount !== null) {
    billAmount = dues.totalRow.amount;
    amountSource = "duesTotal";
  } else if (dues.rows.length === 1 && latestRow.amount !== null) {
    billAmount = latestRow.amount;
    amountSource = "duesRow";
  } else if (latestRow && latestRow.amount !== null) {
    billAmount = latestRow.amount;
    amountSource = "duesLatestRow";
    warnings.push(`${dues.rows.length} dues rows and no total row — the latest row is shown; check for arrears on the website`);
  }
  if (billAmount === null) return fail("MISSING_BILL_AMOUNT", "The current bill amount was not found");

  if (dues.totalRow && dues.rows.length > 1) warnings.push(`Total payable includes ${dues.rows.length} dues rows (arrears / other charges)`);
  const due = latestRow ? latestRow.dueDate : "";
  if (!due) warnings.push("Due date not found on the website response");

  const assessed = currentAssessment(parseAssessments(html), due);

  // cross-check with the latest billing entry (never summed)
  const lc = consumption.latest;
  if (lc && lc.finalAmount !== null && latestRow && latestRow.amount !== null && Math.abs(lc.finalAmount - latestRow.amount) > 0.5) {
    const samePeriod = periodRank(lc) && periodRank(lc) === periodRank(latestRow);
    if (samePeriod) warnings.push(`Dues amount ${latestRow.amount} differs from the final bill amount ${lc.finalAmount} of the same month — verify on the website`);
  }
  if (lc && lc.ccCharges !== null && lc.finalAmount !== null && Math.abs(lc.ccCharges - lc.finalAmount) > 0.5) {
    // CC charges ≠ final amount: additional charges exist; the payable figure stays the dues amount
    warnings.push("Additional charges exist (CC charges differ from the final bill amount) — the payable amount is taken from Dues To Be Paid");
  }

  return {
    ok: true,
    code: "",
    consumer,
    currentBill: {
      billMonth: latestRow ? latestRow.billMonth : "",
      billYear: latestRow ? latestRow.billYear : "",
      billDate: (assessed && assessed.billDate.split("-").reverse().join("-")) || (latestRow && latestRow.billDate) || (lc && periodRank(lc) === periodRank(latestRow || {}) ? lc.billDate : "") || "",
      billFromDate: assessed ? assessed.from : "", // YYYY-MM-DD; "" when TNPDCL shows no previous assessment
      billToDate: assessed ? assessed.to : "",
      units: assessed ? assessed.units : null,
      billAmount,
      dueDate: due,
      accountDescription: latestRow ? latestRow.accountDescription : "",
      description: latestRow ? latestRow.description : "",
      amountSource, // duesTotal | duesRow | duesLatestRow
      source: "TNPDCL",
    },
    verification: { status: warnings.length ? "warning" : "verified", warnings },
    dues: { rows: dues.rows, total: dues.totalRow ? dues.totalRow.amount : null },
    consumption: { latest: lc },
    pdfLinks: pdfLinksOf(html, baseUrl),
  };
};

module.exports = {
  parseAssessments, sectionOf, decode, textOf, extractViewState, extractForm, rowsOf, tokensOf, parseConsumer, parseDues, parseConsumption,
  classifyMessages, pdfLinksOf, parseBillResponse, monthNumber, amountOf, periodRank,
};
