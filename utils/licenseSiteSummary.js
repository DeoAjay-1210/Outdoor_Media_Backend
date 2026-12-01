// ✅ NEW — license amounts for POST /admin/landowner/site-filter:
//   newOverallLedgerSummary keys  license[CurrentMonth|PastMonth]{OverAll|Paid|Remaining}Amount,
//                                 license…Gst{OverAll|Paid|Remaining}Amount, license…PendingApprovalAmount
//   site filter flags             license[CurrentMonth|PastMonth]{OverAll|Paid|Remaining|PendingApproval}Sites
// OverAll = CMD approved requests (Approved / Paid / Completed), grandTotal (GST inside).
// Paid = request with a payment (ledger-save). Remaining = OverAll − Paid.
// PendingApproval = requests still waiting on CMD (not part of OverAll).
// Month: approved → CMD approval month, pending → request month;
// CurrentMonth = the monthFilter month, PastMonth = before it. Without a month prefix → all months.
const mongoose = require("mongoose");
const LicenseRequest = require("../models/Admin/MediaOnboardingSchema/LicenseRequestSchema");

const APPROVED = ["Approved", "Paid", "Completed"];
const SCOPES = [["", "all"], ["CurrentMonth", "cur"], ["PastMonth", "past"]];
const STATES = ["OverAll", "Paid", "Remaining", "PendingApproval"];

/** mediaId → license requests (Pending + CMD approved) */
async function loadLicenseRequestsByMedia(mediaIds) {
  const ids = [...new Set((mediaIds || []).map(String))].filter((id) => mongoose.Types.ObjectId.isValid(id)).map((id) => new mongoose.Types.ObjectId(id));
  const map = new Map();
  if (!ids.length) return map;
  const docs = await LicenseRequest.find(
    { mediaId: { $in: ids }, status: { $in: ["Pending", ...APPROVED] } },
    "mediaId status grandTotal gstAmount payment cmdApprovedAt requestedAt createdAt",
  ).lean();
  docs.forEach((r) => {
    const k = String(r.mediaId);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r);
  });
  return map;
}

/** one request → { scope, approved, pending, paid, total, gst } ; scope "cur" | "past" | "future" | null */
function requestParts(r, year, month) {
  const approved = APPROVED.includes(r.status);
  const d = approved ? r.cmdApprovedAt : r.requestedAt || r.createdAt;
  const x = d ? new Date(d) : null;
  let scope = null;
  if (x && !Number.isNaN(x.getTime()) && year && month) {
    const idx = x.getUTCFullYear() * 12 + x.getUTCMonth();
    const ref = Number(year) * 12 + (Number(month) - 1);
    scope = idx < ref ? "past" : idx === ref ? "cur" : "future";
  }
  return {
    scope,
    approved,
    pending: r.status === "Pending",
    paid: approved && !!r.payment,
    total: Number(r.grandTotal) || 0,
    gst: Number(r.gstAmount) || 0,
  };
}

const inScope = (p, scope) => scope === "all" || p.scope === scope;

/** newOverallLedgerSummary license keys for these requests (all sites of the summary) */
function licenseSummaryKeys(requests, year, month) {
  const r = (n) => Math.floor(Number(n) || 0);
  const parts = (requests || []).map((q) => requestParts(q, year, month));
  const out = {};
  SCOPES.forEach(([label, scope]) => {
    const t = { total: 0, paid: 0, gstTotal: 0, gstPaid: 0, pending: 0 };
    parts.forEach((p) => {
      if (!inScope(p, scope)) return;
      if (p.pending) { t.pending += p.total; return; }
      if (!p.approved) return;
      t.total += p.total;
      t.gstTotal += p.gst;
      if (p.paid) { t.paid += p.total; t.gstPaid += p.gst; }
    });
    out[`license${label}OverAllAmount`] = r(t.total);
    out[`license${label}PaidAmount`] = r(t.paid);
    out[`license${label}RemainingAmount`] = r(t.total - t.paid);
    out[`license${label}GstOverAllAmount`] = r(t.gstTotal);
    out[`license${label}GstPaidAmount`] = r(t.gstPaid);
    out[`license${label}GstRemainingAmount`] = r(t.gstTotal - t.gstPaid);
    out[`license${label}PendingApprovalAmount`] = r(t.pending);
  });
  return out;
}

/** site filter flags sent in the body → [{ name, scope, state }] (only the ones = 1) */
function licenseSiteFlagsFromBody(body) {
  const b = body || {};
  const on = (k) => b[k] !== undefined && b[k] !== null && b[k] !== "" && Number(b[k]) === 1;
  return SCOPES.flatMap(([label, scope]) => STATES.map((state) => ({ name: `license${label}${state}Sites`, scope, state }))).filter((f) => on(f.name));
}

/** true when the site's requests match any of the flags */
function siteMatchesLicenseFlags(requests, flags, year, month) {
  const parts = (requests || []).map((q) => requestParts(q, year, month));
  return flags.some(({ scope, state }) =>
    parts.some((p) => {
      if (!inScope(p, scope)) return false;
      if (state === "PendingApproval") return p.pending;
      if (!p.approved) return false;
      if (state === "OverAll") return true;
      if (state === "Paid") return p.paid;
      return !p.paid; // Remaining
    }),
  );
}

module.exports = { loadLicenseRequestsByMedia, licenseSummaryKeys, licenseSiteFlagsFromBody, siteMatchesLicenseFlags };
