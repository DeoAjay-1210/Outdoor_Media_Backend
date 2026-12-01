// ✅ NEW — license amounts by financial year:
//   request  "financialYearAmounts": { "2025-2026": 20000, "2026-2027": 22000, "2027-2028": 24000 }
//   form-data financialYearAmounts[2025-2026] = 20000 … (or a JSON string)
// Years are sorted and mapped to yearAmounts.year1 / year2 / year3 (totals, GST, ledger,
// mail unchanged); the labels are stored in financialYears.year1 / year2 / year3.
const YEAR_KEYS = ["year1", "year2", "year3"];
const KEY = "financialYearAmounts";
const FY_RE = /^(\d{4})-(\d{4})$/;

const badRequest = (message) => Object.assign(new Error(message), { statusCode: 400 });

/** sent value as { label: amount } — undefined when not sent */
const collectRaw = (body) => {
  const b = body || {};
  let raw = b[KEY];
  if (typeof raw === "string") {
    if (!raw.trim()) raw = undefined;
    else {
      try { raw = JSON.parse(raw); } catch { throw badRequest(`${KEY} must be an object or JSON like {"2025-2026":20000}`); }
    }
  }
  if (raw !== undefined && raw !== null && (typeof raw !== "object" || Array.isArray(raw))) {
    throw badRequest(`${KEY} must be an object like {"2025-2026":20000}`);
  }
  const out = raw ? { ...raw } : {};
  // form-data keys left flat by the parser: "financialYearAmounts[2025-2026]"
  Object.keys(b).forEach((k) => {
    const m = /^financialYearAmounts\[(.+)\]$/.exec(k);
    if (m) out[m[1]] = b[k];
  });
  return raw || Object.keys(out).length ? out : undefined;
};

/**
 * body → { yearAmounts, financialYears } or undefined (not sent / empty).
 * Throws 400 on a bad year / amount / more than 3 years.
 */
const readFinancialYearAmounts = (body) => {
  const raw = collectRaw(body);
  if (!raw) return undefined;
  const entries = Object.entries(raw).map(([k, v]) => [String(k).trim(), v]);
  if (!entries.length) return undefined;
  if (entries.length > YEAR_KEYS.length) throw badRequest(`${KEY}: max ${YEAR_KEYS.length} years`);
  const seen = new Set();
  const rows = entries.map(([label, v]) => {
    const m = FY_RE.exec(label);
    if (!m || Number(m[2]) !== Number(m[1]) + 1) throw badRequest(`${KEY} key must be like 2025-2026 (got "${label}")`);
    if (seen.has(label)) throw badRequest(`${KEY}: ${label} sent twice`);
    seen.add(label);
    const n = v === null || v === "" ? 0 : Number(v);
    if (!Number.isFinite(n) || n < 0) throw badRequest(`${KEY}.${label} must be a number 0 or more`);
    return { label, start: Number(m[1]), amount: n };
  });
  rows.sort((a, b) => a.start - b.start);
  const yearAmounts = {};
  const financialYears = {};
  YEAR_KEYS.forEach((y, i) => {
    yearAmounts[y] = rows[i] ? rows[i].amount : 0;
    financialYears[y] = rows[i] ? rows[i].label : "";
  });
  return { yearAmounts, financialYears };
};

/** stored labels + amounts → { "2025-2026": 20000, … } (labelled years only, in order) */
const toFinancialYearAmounts = (financialYears, yearAmounts) => {
  const out = {};
  YEAR_KEYS.forEach((y) => {
    const label = financialYears && financialYears[y] ? String(financialYears[y]) : "";
    if (label) out[label] = Number(yearAmounts?.[y]) || 0;
  });
  return out;
};

/** plain { year1, year2, year3 } labels ("" when none) */
const plainFinancialYears = (fy) => {
  const out = {};
  YEAR_KEYS.forEach((y) => { out[y] = fy && fy[y] ? String(fy[y]) : ""; });
  return out;
};

module.exports = { readFinancialYearAmounts, toFinancialYearAmounts, plainFinancialYears, FINANCIAL_YEAR_KEYS: YEAR_KEYS };
