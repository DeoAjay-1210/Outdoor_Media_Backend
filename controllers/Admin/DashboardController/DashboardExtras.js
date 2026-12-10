// Dashboard v2 calculations. Pure functions over lean MediaOnboarding docs.
// Reuses the existing rental-due rules (rentalDueStats / LedgerNew2Controller) — no business rule is changed here.
const {
  getOverallSummaryForCycle,
  getAllDueCycles,
  getRequiredModesShared,
  calculateOverallLedgerSummary,
  calculateNewOverallLedgerSummary,
} = require("../MediaOnboardingController/LedgerNew2Controller");
const { pendingRevisionAmounts, pendingRevisionMonthParts } = require("../MediaOnboardingController/LedgerNew2Controller");
const { effectiveWithGst: arrearsWithGst } = require("../../../utils/rentRevisionArrears"); // ✅ NEW — New Bill / Advance ledger cards // ✅ NEW — Pending card New Bill / Advance
const {
  computeRentalDueStats,
  roleStatus,
  startOfTodayIST, // used by computeOverdueDetails
  isSingleBillSite, // used by buildRentalRows (single-bill site stage)
  pickSiteBillEntry, // used by buildRentalRows (single-bill site stage)
} = require("../../../utils/rentalDueStats");

const IST_OFFSET_MS = 330 * 60000;
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const ROLE_LABEL = { 1: "Rental Executive", 2: "Rental Manager", 3: "CMD" };
const nowIST = () => new Date(Date.now() + IST_OFFSET_MS);
const num = (v) => Number(v) || 0;
const labelOf = (y, m) => `${MONTH_NAMES[m - 1]} ${y}`;


// ── Filters ──────────────────────────────────────────────────
/** Validates body and returns { error } or { range, filters }. Month boundaries are whole IST calendar months. */
function parseFilters(body = {}) {
  const now = nowIST();
  let y = now.getUTCFullYear();
  let m = now.getUTCMonth() + 1;
  const date = ["current", "last", "custom"].includes(body.date) ? body.date : null;

  let months = [];
  if (date === "custom") {
    const s = new Date(body.startDate);
    const e = new Date(body.endDate);
    if (isNaN(s) || isNaN(e)) return { error: "startDate and endDate are required for a custom range" };
    if (e < s) return { error: "endDate must be on or after startDate" };
    let cy = s.getUTCFullYear(), cm = s.getUTCMonth() + 1;
    const ey = e.getUTCFullYear(), em = e.getUTCMonth() + 1;
    while (cy * 12 + cm <= ey * 12 + em) {
      months.push({ year: cy, month: cm });
      cm += 1;
      if (cm > 12) { cm = 1; cy += 1; }
    }
    // ✅ CHANGED — was 12 months; a custom range may span more than a year (10-year safety cap only)
    if (months.length > 120) return { error: "Custom range cannot exceed 10 years" };
  } else {
    // legacy "MM-YYYY" month param is still honoured
    if (typeof body.month === "string" && /^\d{2}-\d{4}$/.test(body.month)) {
      m = parseInt(body.month.slice(0, 2), 10);
      y = parseInt(body.month.slice(3), 10);
      if (m < 1 || m > 12) return { error: "Invalid month" };
    }
    if (date === "last") { m -= 1; if (m < 1) { m = 12; y -= 1; } }
    months = [{ year: y, month: m }];
  }
  const first = months[0], last = months[months.length - 1];
  const range = {
    months, first, last,
    start: new Date(Date.UTC(first.year, first.month - 1, 1)),
    end: new Date(Date.UTC(last.year, last.month, 0, 23, 59, 59, 999)),
    labels: new Set(months.map((x) => labelOf(x.year, x.month).toLowerCase())),
    isCurrent: date !== "last" && date !== "custom",
    from: date === "custom" ? new Date(Date.UTC(new Date(body.startDate).getUTCFullYear(), new Date(body.startDate).getUTCMonth(), new Date(body.startDate).getUTCDate())) : null,
    to: date === "custom" ? new Date(Date.UTC(new Date(body.endDate).getUTCFullYear(), new Date(body.endDate).getUTCMonth(), new Date(body.endDate).getUTCDate(), 23, 59, 59, 999)) : null,
  };

  const role = (v) => ([1, 2, 3].includes(Number(v)) ? Number(v) : null);
  if (body.loginRole && !role(body.loginRole) && Number(body.loginRole) !== 0) return { error: "Invalid loginRole" };
  const gst = ["with", "without"].includes(body.gst) ? body.gst : "all";
  const status = ["pending", "approved"].includes(body.status) ? body.status : "all";
  return { range, filters: { loginRole: role(body.loginRole), status, gst } };
}

// Every saved ledger entry is mirrored into ledgerHistory with a different _id, so identify an entry by its content.
const entryKey = (e) => [e.landOwnerId, e.paymentMode, e.utrNumber, e.rentalDueId, e.index, num(e.amount), e.date ? new Date(e.date).getTime() : ""].join("|");

const siteHasGst = (d) => num(d.gstApplicableFlag) > 0 || (d.landOwners || []).some((o) => num(o.gstApplicable) === 1);
const applyGst = (docs, gst) => (gst === "all" ? docs : docs.filter((d) => (gst === "with" ? siteHasGst(d) : !siteHasGst(d))));
// Login filter = rentalDue entry was saved by a user of that role (entry.savedBy.role)
// Pending / Approved for a role (Rental Master rule): approved = that role's step approved; pending = not fully approved and the role has not acted.
// No role (All Logins) → overall approval state.
// ✅ NEW — opts.pendingAtRoleOnly (dashboard/v2 only): pending = waiting on that
// role (earlier roles approved, this role not yet) — same rule as landowner/site-filter.
function matchStatus(entry, role, status, opts = {}) {
  if (status === "all") return true;
  const overall = num(entry?.approvalStatus) === 3;
  if (!role) return status === "approved" ? overall : !overall;
  if (opts.pendingAtRoleOnly && status === "pending") {
    return roleStatus(entry, role, { pendingAtRoleOnly: true }).isOpen;
  }
  const st = (entry?.approvalSteps || []).find((x) => x.role === role);
  const approved = !!st && num(st.status) === 2, acted = !!st && [2, 3].includes(num(st.status));
  return status === "approved" ? approved : !overall && !acted;
}
// custom range: keep a cycle only when its due date falls inside [from, to]
const inWindow = (range, entry, year, month) => {
  if (!range.from) return true;
  const d = entry?.dueDate ? new Date(entry.dueDate) : new Date(Date.UTC(year, month - 1, 1));
  return d >= range.from && d <= range.to;
};
const loginFilter = (role) => (role ? (entry) => !!entry && num(entry.savedBy?.role) === role : null);

// ── Approval stage helpers (skipped steps are never pending) ──
function pendingRoleOf(entry) {
  if (!entry) return 1;
  if (num(entry.approvalStatus) === 3) return null;
  const steps = entry.approvalSteps || [];
  if (!steps.length) return num(entry.currentPendingRole) || 1;
  // a stage below an already-approved higher stage was bypassed (e.g. CMD direct approval) → never pending
  const maxApproved = Math.max(0, ...steps.filter((s) => num(s.status) === 2).map((s) => s.role));
  const open = steps.filter((s) => num(s.status) === 1 && s.role > maxApproved).sort((a, b) => a.role - b.role)[0];
  return open ? open.role : null;
}
function finalApproverOf(entry) {
  const done = (entry?.approvalSteps || []).filter((s) => num(s.status) === 2).sort((a, b) => b.role - a.role)[0];
  return done ? done.role : null;
}
/** Effective 3-stage flow for display: Approved / Pending / Skipped (never a skipped stage shown as pending or approved). */
function approvalFlow(entry) {
  const steps = entry?.approvalSteps || [];
  const overall = num(entry?.approvalStatus) === 3;
  const maxApproved = Math.max(0, ...steps.filter((x) => num(x.status) === 2).map((x) => x.role));
  return [1, 2, 3].map((role) => {
    const st = steps.find((x) => x.role === role);
    let state = "Pending";
    if (st && num(st.status) === 2) state = "Approved";
    else if ((st && num(st.status) === 3) || role < maxApproved || (overall && !(st && num(st.status) === 2))) state = "Skipped";
    return { role, label: ROLE_LABEL[role], state, by: state === "Approved" ? st.userName || "" : "", at: state === "Approved" ? st.approvedAt || null : null, remarks: st?.remarks || "" };
  });
}
const stageText = (entry) => {
  if (!entry) return { status: "Not generated", role: null };
  if (num(entry.approvalStatus) === 3) return { status: "Approved", role: finalApproverOf(entry) };
  const r = pendingRoleOf(entry);
  return { status: r ? `Pending at ${ROLE_LABEL[r]}` : "Pending", role: r };
};

// distinct landlords on a site (master id, else sub-document id)
const addLandlords = (set, media) => (media.landOwners || []).forEach((o) => set.add(String(o.landOwnerMasterId || o._id)));

// ✅ NEW — approval date of a bill (same rule as the past-month approved breakdown):
// targetRole given → that role's approved step; otherwise the latest approved step. null = unknown.
const approvalDateOf = (entry, targetRole) => {
  const steps = (entry && entry.approvalSteps) || [];
  let at = null;
  if (targetRole) {
    const st = steps.find((x) => num(x.role) === num(targetRole) && num(x.status) === 2 && x.approvedAt);
    if (st) at = new Date(st.approvedAt);
  } else {
    steps.forEach((x) => {
      if ((num(x.status) === 2 || num(x.status) === 3) && x.approvedAt) {
        const d = new Date(x.approvedAt);
        if (!at || d > at) at = d;
      }
    });
  }
  return at && !Number.isNaN(at.getTime()) ? at : null;
};

// ── Rental section: cards + donut ────────────────────────────
// ✅ CHANGED — opts.pendingRevisions (optional): Pending rent revisions → Pending card New Bill / Advance
function computeRental(docs, range, filters, opts = {}) {
  const gdocs = applyGst(docs, filters.gst);
  const targetRole = filters.loginRole || null; // Login = Rental Master "View for" role
  let curMonth = null;
  // ✅ NEW — opts.onApprovedRow (opt-in, Ledger Approved Bills report): called for every row the Approved card adds
  // ({ kind: "bill" | "newBill" | "advance", media, face?, entry?/bill?, amount, billMonth }); totals are unchanged
  const onApprovedRow = typeof opts.onApprovedRow === "function" ? opts.onApprovedRow : null;
  // ✅ NEW — pendingAtRoleOnly: a role's pending = dues waiting on that role
  // (Executive → Manager → CMD), same as landowner/site-filter roleType
  const faceFilter = (entry) =>
    inWindow(range, entry, curMonth.year, curMonth.month) &&
    matchStatus(entry, targetRole, filters.status, { pendingAtRoleOnly: true });
  const roleLL = { 1: { p: new Set(), a: new Set() }, 2: { p: new Set(), a: new Set() }, 3: { p: new Set(), a: new Set() } }; // distinct landlords behind each role card
  const roleStats = { 1: { p: [0, 0], a: [0, 0] }, 2: { p: [0, 0], a: [0, 0] }, 3: { p: [0, 0], a: [0, 0] } }; // Rental Master per-role Pending / Approved cards
  const sum = { due: [0, 0], approved: [0, 0], pending: [0, 0], overdue: [0, 0], gst: 0, tds: 0, hold: [0, 0] }; // ✅ CHANGED — + pending
  const gstSites = new Set(), tdsSites = new Set();
  const LL = { due: new Set(), approved: new Set(), pending: new Set(), overdue: new Set(), gst: new Set(), tds: new Set(), hold: new Set() }; // distinct landlords per card (✅ + pending)
  const drill = { 1: { pending: new Set(), approved: new Set() }, 2: { pending: new Set(), approved: new Set() }, 3: { pending: new Set(), approved: new Set() } }; // site ids per donut bucket
  const bucket = () => ({ pending: { count: 0, amount: 0, ll: new Set() }, approved: { count: 0, amount: 0, ll: new Set() } });
  const donut = { 1: bucket(), 2: bucket(), 3: bucket() };

  // ✅ NEW — Approved card breakdown: bills CMD approved inside the range
  //   cur  = this month's bills (same as cards.approved)
  //   past = past month bills (e.g. Sep / Oct) approved in the range
  //   newBill / advance = New Bill / Advance bills (media.arrearsDue[]) approved in the range
  const aprBucket = () => ({ faces: new Set(), ll: new Set(), amount: 0 });
  // ✅ NEW — Pending card: this period's pending faces (total) + New Bill / Advance not CMD approved yet
  const pend = { curFaces: new Set(), newBill: aprBucket(), advance: aprBucket(), newBillMonths: new Map(), advanceMonths: new Map() };
  const apr = { cur: aprBucket(), past: aprBucket(), newBill: aprBucket(), advance: aprBucket(), pastMonths: new Map(), newBillMonths: new Map(), advanceMonths: new Map() };
  // ✅ NEW — Due card: this period's due faces (total) + generated New Bill / Advance bills
  // (arrearsDue, CMD approved) of the bill's OWN month (dueMonth inside the period)
  const due = { curFaces: new Set(), newBill: aprBucket(), advance: aprBucket(), newBillMonths: new Map(), advanceMonths: new Map() };
  // ✅ NEW — Overdue card: New Bill / Advance (rent revision) still not CMD approved whose bill
  // month is up to the period's last month (this month included), any role
  const odNb = { newBill: aprBucket(), newBillMonths: new Map(), advance: aprBucket(), advanceMonths: new Map() };
  // ✅ NEW — GST card: GST of the same New Bill / Advance bills as the Due card (faces = site ids, like gstSites)
  const gstx = { newBill: aprBucket(), advance: aprBucket(), newBillMonths: new Map(), advanceMonths: new Map() };
  const addGstx = (kind, monthLabel, sortKey, gst, media, owners = []) => {
    if (!(gst > 0)) return;
    const byMonth = kind === "advance" ? gstx.advanceMonths : gstx.newBillMonths;
    if (!byMonth.has(monthLabel)) byMonth.set(monthLabel, { sortKey, ...aprBucket() });
    [gstx[kind], byMonth.get(monthLabel)].forEach((t) => {
      t.amount += gst;
      t.faces.add(String(media._id));
      if (owners.length) owners.forEach((o) => t.ll.add(String(o.landOwnerMasterId || o.landOwnerId)));
      else addLandlords(t.ll, media);
    });
  };
  const monthSortKey = (label) => {
    const p = String(label || "").split(" ");
    const i = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"].indexOf(p[0]);
    return i < 0 ? 0 : Number(p[1]) * 12 + i;
  };
  const activeFaceKeys = (media) => (media.mediaDetails || []).filter((d) => num(d.status) === 1).map((d) => String(media._id) + "_" + String(d._id));

  range.months.forEach(({ year, month }, idx) => {
    curMonth = { year, month };
    // ✅ NEW — Approved card = approval month: this month's bill counts here only when it was approved
    // by the end of this month; approved in a later month → that month's "past month approved" line
    const monthEnd = new Date(Date.UTC(year, month, 0, 23, 59, 59, 999));
    const curApproved = [0, 0];
    const st = computeRentalDueStats(gdocs, {
      year, month, targetRole, faceFilter, pendingAtRoleOnly: true,
      singleBillAsSite: true, // ✅ NEW — a single-bill site's faces share one bill stage
      pastOverdueOnly: true, // ✅ NEW — Overdue card = PAST months only (current month overdue not added)
      overdueAnyFacePending: true, // ✅ NEW — overdue: a past month where ANY active face's own bill is not CMD approved (full month amount), same as landowner/site-filter
      includeZeroAmountBills: true, // ✅ NEW — a ₹0 month with a bill (e.g. whole month taken as advance) still counts its landlord / site (amount 0)
      onFace: ({ media, face, entry, amount, cycle, state, past, rolePending, gstShare }) => {
        if (past) { addLandlords(LL.overdue, media); return; } // past-month overdue face: only the overdue landlords
        addLandlords(LL.due, media);
        if (face) due.curFaces.add(String(media._id) + "_" + String(face._id)); // ✅ NEW — Due total faces
        if (state === "approved") {
          const at = approvalDateOf(entry, targetRole);
          if (!at || at <= monthEnd) { // ✅ CHANGED — approval month rule (no date stored → counted as before)
            addLandlords(LL.approved, media);
            if (face) apr.cur.faces.add(String(media._id) + "_" + String(face._id)); // approved total
            curApproved[0] += 1;
            curApproved[1] += amount;
            // ✅ CHANGED — Approved Bills (Ledger) report row only when the card counts it (approval month)
            if (onApprovedRow) onApprovedRow({ kind: "bill", media, face, entry, amount, gst: gstShare || 0, billMonth: labelOf(year, month) }); // ✅ + gst
          }
        }
        // ✅ CHANGED — a current-month overdue face is no longer in the Overdue card (past months only)
        if (rolePending) { addLandlords(LL.pending, media); if (face) pend.curFaces.add(String(media._id) + "_" + String(face._id)); } // ✅ NEW — Pending card landlords (faces in pendingCount); ✅ CHANGED — + face key (pending total)
        const faceCount = (media.mediaDetails || []).filter((d) => num(d.status) === 1).length || 1;
        const gstFace = num(cycle.currentMonthGstAmount) / faceCount;
        const tdsFace = (media.landOwners || []).reduce((t, o) => t + (num(o.tdsApplicable) ? num(o.tdsAmount) : 0), 0) / faceCount;
        sum.gst += gstFace;
        sum.tds += tdsFace;
        if (gstFace > 0) { gstSites.add(String(media._id)); addLandlords(LL.gst, media); } // distinct sites / landlords, never rows
        if (tdsFace > 0) { tdsSites.add(String(media._id)); addLandlords(LL.tds, media); }
        // hold = existing marker (entry.withGst === 1 or owner.gstHold === 1), see buildLandOwnerObject
        const hold = num(entry?.withGst) === 1 || (media.landOwners || []).some((o) => num(o.gstHold) === 1);
        if (hold && gstFace > 0) { sum.hold[0] += 1; sum.hold[1] += gstFace; addLandlords(LL.hold, media); }
        // donut: each face counted once — approved under its final approver, otherwise pending at its single open stage
        if (num(entry?.approvalStatus) === 3) {
          const r = finalApproverOf(entry);
          if (r) { donut[r].approved.count += 1; donut[r].approved.amount += amount; addLandlords(donut[r].approved.ll, media); drill[r].approved.add(String(media._id)); }
        } else {
          const r = pendingRoleOf(entry);
          if (r) { donut[r].pending.count += 1; donut[r].pending.amount += amount; addLandlords(donut[r].pending.ll, media); drill[r].pending.add(String(media._id)); }
        }
      },
    });
    // ✅ NEW — past month bills approved inside this month (approval date of the bill)
    computeRentalDueStats(gdocs, {
      year, month, targetRole, pendingAtRoleOnly: true, singleBillAsSite: true, includeZeroAmountBills: true,
      onPastApproved: ({ media, face, entry, amount, gstShare, cycleLabel, cycleSortKey }) => {
        if (onApprovedRow) onApprovedRow({ kind: "bill", media, face, entry, amount, gst: gstShare || 0, billMonth: cycleLabel }); // ✅ NEW (+ gst)
        const key = String(media._id) + "_" + String(face._id);
        apr.past.faces.add(key);
        addLandlords(apr.past.ll, media);
        apr.past.amount += amount;
        if (!apr.pastMonths.has(cycleLabel)) apr.pastMonths.set(cycleLabel, { sortKey: cycleSortKey, ...aprBucket() });
        const pm = apr.pastMonths.get(cycleLabel);
        pm.faces.add(key);
        addLandlords(pm.ll, media);
        pm.amount += amount;
      },
    });
    // ✅ NEW — Due card: New Bill / Advance bills of THIS month (bill dueMonth), generated (CMD approved)
    {
      const label = `${["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"][month - 1]} ${year}`;
      gdocs.forEach((media) => {
        (media.arrearsDue || []).forEach((b) => {
          if (!b || (b.type !== "arrears" && b.type !== "advance")) return;
          if (num(b.approvalStatus || 3) !== 3) return;
          const kind = b.type === "advance" ? "advance" : "newBill";
          // ✅ CHANGED — New Bill → its bill month; Advance → the month it was generated
          // (CMD approval date), listed under its advance month
          let mLabel = label;
          if (kind === "advance") {
            const at = new Date(b.ownerApprovalDate || b.createdAt || 0);
            if (Number.isNaN(at.getTime()) || at.getUTCFullYear() !== year || at.getUTCMonth() !== month - 1) return;
            mLabel = String(b.dueMonth || "").trim() || label;
          } else if (String(b.dueMonth || "").trim().toLowerCase() !== label.toLowerCase()) return;
          const byMonth = kind === "advance" ? due.advanceMonths : due.newBillMonths;
          if (!byMonth.has(mLabel)) byMonth.set(mLabel, { sortKey: monthSortKey(mLabel), ...aprBucket() });
          const faces = b.mediaDetailId ? [String(media._id) + "_" + String(b.mediaDetailId)] : activeFaceKeys(media);
          const owners = (b.owners || []).filter((o) => o && (o.landOwnerMasterId || o.landOwnerId));
          [due[kind], byMonth.get(mLabel)].forEach((t) => {
            t.amount += num(b.netPayable) + num(b.gstAmount);
            faces.forEach((k) => t.faces.add(k));
            if (owners.length) owners.forEach((o) => t.ll.add(String(o.landOwnerMasterId || o.landOwnerId)));
            else addLandlords(t.ll, media);
          });
          addGstx(kind, mLabel, monthSortKey(mLabel), num(b.gstAmount), media, owners); // ✅ NEW — GST card
        });
      });
    }
    // ✅ NEW — New Bill / Advance bills approved inside this month (created on CMD approval)
    {
      const from = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0));
      const to = new Date(Date.UTC(year, month, 0, 23, 59, 59, 999));
      gdocs.forEach((media) => {
        (media.arrearsDue || []).forEach((b) => {
          if (!b || (b.type !== "arrears" && b.type !== "advance")) return;
          if (num(b.approvalStatus || 3) !== 3) return;
          const at = new Date(b.ownerApprovalDate || b.createdAt || 0);
          if (Number.isNaN(at.getTime()) || at < from || at > to) return;
          const bucket = b.type === "advance" ? apr.advance : apr.newBill;
          if (onApprovedRow) onApprovedRow({ kind: b.type === "advance" ? "advance" : "newBill", media, bill: b, amount: num(b.netPayable) + num(b.gstAmount), gst: num(b.gstAmount), billMonth: b.dueMonth || "" }); // ✅ NEW (+ gst)
          // ✅ NEW — + by the bill's own month (New Bill month / advance month)
          const byMonth = b.type === "advance" ? apr.advanceMonths : apr.newBillMonths;
          const label = b.dueMonth || "";
          if (!byMonth.has(label)) byMonth.set(label, { sortKey: monthSortKey(label), ...aprBucket() });
          const mb = byMonth.get(label);
          const faces = b.mediaDetailId ? [String(media._id) + "_" + String(b.mediaDetailId)] : activeFaceKeys(media);
          const owners = (b.owners || []).filter((o) => o && (o.landOwnerMasterId || o.landOwnerId));
          [bucket, mb].forEach((t) => {
            t.amount += num(b.netPayable) + num(b.gstAmount);
            faces.forEach((k) => t.faces.add(k));
            if (owners.length) owners.forEach((o) => t.ll.add(String(o.landOwnerMasterId || o.landOwnerId)));
            else addLandlords(t.ll, media);
          });
        });
      });
    }
    // SAME shared rule Rental Master uses for "View for <role>": computeRentalDueStats(..., targetRole)
    for (const r of [1, 2, 3]) {
      const sr = computeRentalDueStats(gdocs, {
        year, month, targetRole: r, faceFilter: (e) => inWindow(range, e, year, month),
        pendingAtRoleOnly: true, // ✅ NEW — pending card = dues waiting on role r
        singleBillAsSite: true, // ✅ NEW — a single-bill site's faces share one bill stage
        onFace: ({ media, state, past, rolePending }) => {
          if (past) return;
          // pending landlords = the faces counted in this role's pendingCount
          const set = state === "approved" ? roleLL[r].a : rolePending ? roleLL[r].p : null;
          if (set) addLandlords(set, media);
        },
      });
      roleStats[r].p[0] += sr.pendingCount; roleStats[r].p[1] += sr.pendingAmountTotal;
      roleStats[r].a[0] += sr.approvedCount; roleStats[r].a[1] += sr.approvedAmountTotal;
    }
    sum.due[0] += st.dueThisMonthCount; sum.due[1] += st.dueThisMonthAmount;
    sum.approved[0] += curApproved[0]; sum.approved[1] += curApproved[1]; // ✅ CHANGED — approved by this month's end (was st.approvedCount / approvedAmountTotal)
    sum.pending[0] += st.pendingCount; sum.pending[1] += st.pendingAmountTotal; // ✅ NEW — this month's pending
    // overdue is cumulative (current + past months): take it from the last month of the range
    if (idx === range.months.length - 1) { sum.overdue = [st.overdueCount, st.overdueAmountTotal]; }
  });

  // ✅ NEW — Pending rent revisions (New Bill / Advance not CMD approved yet) whose bill
  // month is inside the period; with a login role, only those waiting on that role
  {
    const MONTHS_FULL = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    const inPeriod = new Map(range.months.map(({ year, month }) => [year * 12 + (month - 1), true]));
    const keyOf = (label) => {
      const p = String(label || "").split(" ");
      const i = MONTHS_FULL.indexOf(p[0]);
      return i < 0 ? null : Number(p[1]) * 12 + i;
    };
    const mediaById = new Map(gdocs.map((m) => [String(m._id), m]));
    const activeFaces = (media) => (media.mediaDetails || []).filter((d) => num(d.status) === 1).map((d) => String(media._id) + "_" + String(d._id));
    (opts.pendingRevisions || []).forEach((rv) => {
      if (!rv || rv.status !== "Pending") return;
      const media = mediaById.get(String(rv.mediaId));
      if (!media) return;
      const kind = pendingRevisionAmounts(rv).kind; // "newBill" | "advance"
      // ✅ NEW — Due card: a created (not yet CMD approved) New Bill / Advance is due in its
      // bill month too (any role). On CMD approval it moves to the arrearsDue bill above.
      // ✅ CHANGED — Advance → the month it was created (requestedAt), listed under its advance month
      const createdAt = new Date(rv.requestedAt || rv.createdAt || 0);
      const createdKey = Number.isNaN(createdAt.getTime()) ? null : createdAt.getUTCFullYear() * 12 + createdAt.getUTCMonth();
      pendingRevisionMonthParts(rv).forEach((part) => {
        const k = kind === "advance" ? createdKey : keyOf(part.month);
        if (k === null || !inPeriod.has(k)) return;
        const amount = num(part.rent) + num(part.gst);
        if (amount <= 0) return;
        const byMonth = kind === "advance" ? due.advanceMonths : due.newBillMonths;
        if (!byMonth.has(part.month)) byMonth.set(part.month, { sortKey: keyOf(part.month) ?? k, ...aprBucket() });
        [due[kind], byMonth.get(part.month)].forEach((t) => {
          t.amount += amount;
          activeFaces(media).forEach((f) => t.faces.add(f));
          addLandlords(t.ll, media);
        });
        addGstx(kind, part.month, keyOf(part.month) ?? k, num(part.gst), media); // ✅ NEW — GST card
      });
      // ✅ NEW — Overdue card: pending New Bill / Advance up to the period's last month (any role)
      {
        const last = range.months[range.months.length - 1];
        const refKey = last.year * 12 + (last.month - 1);
        const byMonth = kind === "advance" ? odNb.advanceMonths : odNb.newBillMonths;
        pendingRevisionMonthParts(rv).forEach((part) => {
          const k = keyOf(part.month);
          if (k === null || k > refKey) return;
          const amount = num(part.rent) + num(part.gst);
          if (amount <= 0) return;
          if (!byMonth.has(part.month)) byMonth.set(part.month, { sortKey: k, ...aprBucket() });
          [odNb[kind], byMonth.get(part.month)].forEach((t) => {
            t.amount += amount;
            activeFaces(media).forEach((f) => t.faces.add(f));
            addLandlords(t.ll, media);
          });
        });
      }
      if (targetRole && num(rv.currentPendingRole) !== num(targetRole)) return;
      pendingRevisionMonthParts(rv).forEach((part) => {
        const k = keyOf(part.month);
        if (k === null || !inPeriod.has(k)) return;
        const amount = num(part.rent) + num(part.gst);
        if (amount <= 0) return;
        const byMonth = kind === "advance" ? pend.advanceMonths : pend.newBillMonths;
        if (!byMonth.has(part.month)) byMonth.set(part.month, { sortKey: k, ...aprBucket() });
        [pend[kind], byMonth.get(part.month)].forEach((t) => {
          t.amount += amount;
          activeFaces(media).forEach((f) => t.faces.add(f));
          addLandlords(t.ll, media);
        });
      });
    });
  }

  // approval filter narrows the donut to the chosen role

  // Overdue Sites on the donut: independent of ALL dashboard filters (today's month, all docs)
  const n = nowIST();
  const unLL = new Set();
  const un = computeRentalDueStats(docs, {
    year: n.getUTCFullYear(), month: n.getUTCMonth() + 1,
    singleBillAsSite: true, // ✅ NEW — same bill stage rule as the cards above
    overdueAnyFacePending: true, // ✅ NEW — same overdue rule as the cards above
    includeZeroAmountBills: true, // ✅ NEW — a ₹0 month with a bill still counts
    pastOverdueOnly: true, // ✅ NEW — PAST months only (current month not added), same as the Overdue card / landowner/site-filter
    // ✅ CHANGED — landlords of the past-month overdue faces (a current-month face still reports state "overdue" but is not counted)
    onFace: ({ media, past }) => { if (past) addLandlords(unLL, media); },
  });
  // current month: unfiltered overdue (as before). Last month / custom range: overdue of the selected period.
  const ov = range.isCurrent
    ? { sites: un.overdueCount, amount: un.overdueAmountTotal, landlords: unLL.size }
    : { sites: sum.overdue[0], amount: sum.overdue[1], landlords: LL.overdue.size };

  const r0 = (x) => Math.round(x);
  const roleOut = (r) => ({
    role: r, label: ROLE_LABEL[r],
    pending: { count: roleStats[r].p[0], landlords: roleLL[r].p.size, amount: r0(roleStats[r].p[1]) },
    approved: { count: roleStats[r].a[0], landlords: roleLL[r].a.size, amount: r0(roleStats[r].a[1]) },
  });
  return {
    drill: Object.fromEntries([1, 2, 3].map((r) => [r, { pending: [...drill[r].pending], approved: [...drill[r].approved] }])),
    cards: {
      due: {
        landlords: LL.due.size, sites: sum.due[0], amount: r0(sum.due[1]),
        // ✅ NEW — + New Bill / Advance bills of the period's months (bill month) and the total
        ...(() => {
          const out = (b) => ({ landlords: b.ll.size, sites: b.faces.size, amount: r0(b.amount) });
          const outMonths = (m) => [...m.entries()].sort((a, b) => a[1].sortKey - b[1].sortKey).map(([month, b]) => ({ month, ...out(b) }));
          const all = aprBucket();
          LL.due.forEach((k) => all.ll.add(k));
          due.curFaces.forEach((k) => all.faces.add(k));
          all.amount += sum.due[1];
          [due.newBill, due.advance].forEach((b) => {
            b.faces.forEach((k) => all.faces.add(k));
            b.ll.forEach((k) => all.ll.add(k));
            all.amount += b.amount;
          });
          return {
            currentMonth: { landlords: LL.due.size, sites: sum.due[0], amount: r0(sum.due[1]) },
            newBill: { ...out(due.newBill), months: outMonths(due.newBillMonths) },
            advance: { ...out(due.advance), months: outMonths(due.advanceMonths) },
            total: { landlords: all.ll.size, sites: sum.due[0] + (all.faces.size - due.curFaces.size), amount: r0(all.amount) }, // due sites + New Bill / Advance faces not already due
          };
        })(),
      },
      gst: {
        landlords: LL.gst.size, amount: r0(sum.gst), sites: gstSites.size,
        // ✅ NEW — + GST of the New Bill / Advance bills in the Due card (same months) and the total
        ...(() => {
          const out = (b) => ({ landlords: b.ll.size, sites: b.faces.size, amount: r0(b.amount) });
          const outMonths = (m) => [...m.entries()].sort((a, b) => a[1].sortKey - b[1].sortKey).map(([month, b]) => ({ month, ...out(b) }));
          const all = aprBucket();
          LL.gst.forEach((k) => all.ll.add(k));
          gstSites.forEach((k) => all.faces.add(k));
          all.amount += sum.gst;
          [gstx.newBill, gstx.advance].forEach((b) => {
            b.faces.forEach((k) => all.faces.add(k));
            b.ll.forEach((k) => all.ll.add(k));
            all.amount += b.amount;
          });
          return {
            currentMonth: { landlords: LL.gst.size, sites: gstSites.size, amount: r0(sum.gst) },
            newBill: { ...out(gstx.newBill), months: outMonths(gstx.newBillMonths) },
            advance: { ...out(gstx.advance), months: outMonths(gstx.advanceMonths) },
            total: { landlords: all.ll.size, sites: all.faces.size, amount: r0(all.amount) },
          };
        })(),
      },
      tds: { landlords: LL.tds.size, amount: r0(sum.tds), sites: tdsSites.size },
      overdue: {
        landlords: LL.overdue.size, sites: sum.overdue[0], amount: r0(sum.overdue[1]),
        // ✅ NEW — + New Bill / Advance not CMD approved yet (bill month up to the period) and the total
        ...(() => {
          const out = (b) => ({ landlords: b.ll.size, sites: b.faces.size, amount: r0(b.amount) });
          const outMonths = (m) => [...m.entries()].sort((a, b) => a[1].sortKey - b[1].sortKey).map(([month, b]) => ({ month, ...out(b) }));
          const ll = new Set([...LL.overdue, ...odNb.newBill.ll, ...odNb.advance.ll]);
          const extraFaces = new Set([...odNb.newBill.faces, ...odNb.advance.faces]);
          return {
            currentMonth: { landlords: LL.overdue.size, sites: sum.overdue[0], amount: r0(sum.overdue[1]) },
            newBill: { ...out(odNb.newBill), months: outMonths(odNb.newBillMonths) },
            advance: { ...out(odNb.advance), months: outMonths(odNb.advanceMonths) },
            total: { landlords: ll.size, sites: sum.overdue[0] + extraFaces.size, amount: r0(sum.overdue[1] + odNb.newBill.amount + odNb.advance.amount) },
          };
        })(),
      },
      approved: {
        landlords: LL.approved.size, sites: sum.approved[0], amount: r0(sum.approved[1]),
        // ✅ NEW — breakdown + total (bills CMD approved inside the range)
        ...(() => {
          const out = (b) => ({ landlords: b.ll.size, sites: b.faces.size, amount: r0(b.amount) });
          const all = aprBucket();
          [apr.past, apr.newBill, apr.advance].forEach((b) => {
            b.faces.forEach((k) => all.faces.add(k));
            b.ll.forEach((k) => all.ll.add(k));
            all.amount += b.amount;
          });
          LL.approved.forEach((k) => all.ll.add(k));
          apr.cur.faces.forEach((k) => all.faces.add(k));
          all.amount += sum.approved[1];
          return {
            currentMonth: { landlords: LL.approved.size, sites: sum.approved[0], amount: r0(sum.approved[1]) },
            pastMonthApprovedThisMonth: {
              ...out(apr.past),
              months: [...apr.pastMonths.entries()].sort((a, b) => a[1].sortKey - b[1].sortKey).map(([month, b]) => ({ month, ...out(b) })),
            },
            newBill: { ...out(apr.newBill), months: [...apr.newBillMonths.entries()].sort((a, b) => a[1].sortKey - b[1].sortKey).map(([month, b]) => ({ month, ...out(b) })) },
            advance: { ...out(apr.advance), months: [...apr.advanceMonths.entries()].sort((a, b) => a[1].sortKey - b[1].sortKey).map(([month, b]) => ({ month, ...out(b) })) },
            total: { landlords: all.ll.size, sites: all.faces.size, amount: r0(all.amount) },
          };
        })(),
      },
      pending: {
        landlords: LL.pending.size, sites: sum.pending[0], amount: r0(sum.pending[1]), // ✅ NEW — current month pending
        // ✅ NEW — + New Bill / Advance pending (Pending revisions of the period) and the total
        ...(() => {
          const out = (b) => ({ landlords: b.ll.size, sites: b.faces.size, amount: r0(b.amount) });
          const outMonths = (m) => [...m.entries()].sort((a, b) => a[1].sortKey - b[1].sortKey).map(([month, b]) => ({ month, ...out(b) }));
          const all = aprBucket();
          LL.pending.forEach((k) => all.ll.add(k));
          pend.curFaces.forEach((k) => all.faces.add(k));
          all.amount += sum.pending[1];
          [pend.newBill, pend.advance].forEach((b) => {
            b.faces.forEach((k) => all.faces.add(k));
            b.ll.forEach((k) => all.ll.add(k));
            all.amount += b.amount;
          });
          return {
            currentMonth: { landlords: LL.pending.size, sites: sum.pending[0], amount: r0(sum.pending[1]) },
            newBill: { ...out(pend.newBill), months: outMonths(pend.newBillMonths) },
            advance: { ...out(pend.advance), months: outMonths(pend.advanceMonths) },
            total: { landlords: all.ll.size, sites: all.faces.size, amount: r0(all.amount) },
          };
        })(),
      },
      gstHold: { landlords: LL.hold.size, sites: sum.hold[0], amount: r0(sum.hold[1]) },
    },
    donut: {
      dueThisMonth: { sites: sum.due[0], landlords: LL.due.size, amount: r0(sum.due[1]) },
      roles: [1, 2, 3].map(roleOut),
      overdue: { sites: ov.sites, landlords: ov.landlords, amount: r0(ov.amount), unfiltered: range.isCurrent },
    },
  };
}

// ── Ledger entries per site, de-duplicated (each saved entry is mirrored into ledger + ledgerHistory) ──
function entriesByLabel(d) {
  const m = new Map(), seen = new Set();
  const push = (label, e) => {
    const k = entryKey(e);
    if (seen.has(k)) return;
    seen.add(k);
    const key = String(label || "").trim().toLowerCase();
    if (!m.has(key)) m.set(key, []);
    m.get(key).push(e);
  };
  // only completed (status 1), real (non-virtual), non-UTR-marker entries count as payments
  for (const e of d.ledger || []) if (num(e.status) === 1 && !e.isVirtual && !e.isUtrEntry && e.paymentMode && num(e.amount) > 0) push(e.month || e.dueMonth, e);
  for (const y of d.ledgerHistory || []) for (const mo of y.months || []) for (const e of mo.entries || []) if (!e.isUtrEntry && e.paymentMode && num(e.amount) > 0) push(`${mo.month} ${y.year}`, e);
  return m;
}
const sumAmt = (arr) => arr.reduce((t, e) => t + num(e.amount), 0);
const gstPaidRecords = (d, label) => (d.gstBalanceHistory || []).filter((g) => g.isPaid && String(g.dueMonth || "").toLowerCase() === label.toLowerCase());

/** One approved site-cycle obligation: what the ledger expects vs what is entered (rent / GST kept apart). */
function obligation(d, year, month, byLabel) {
  const label = labelOf(year, month);
  const due = (d.rentalDue || []).find((e) => e.dueMonth === label && num(e.approvalStatus) === 3);
  if (!due) return null;
  const cyc = getOverallSummaryForCycle(d, { year, month });
  const rent = num(cyc.currentMonthRentalAmount), gstA = num(cyc.currentMonthGstAmount);
  if (rent + gstA <= 0) return null;
  const gstInLedger = num(due.withGst) === 2; // existing ledger rule: entry amount already includes GST
  const ents = byLabel.get(label.toLowerCase()) || [];
  const gstRecs = gstInLedger ? [] : gstPaidRecords(d, label);
  return {
    label, ents, gstRecs, gstInLedger,
    expectedRent: gstInLedger ? rent + gstA : rent, expectedGst: gstInLedger ? 0 : gstA,
    enteredRent: sumAmt(ents), enteredGst: gstRecs.reduce((t, g) => t + num(g.paidAmount || g.gstAmount), 0),
    owners: (d.landOwners || []).length || 1, rent, gstA,
  };
}
const cycleInMonth = (d, year, month) => getAllDueCycles(d, { year, month }).some((c) => c.getUTCFullYear() === year && c.getUTCMonth() === month - 1);

// ── Disbursement: Total payable / Paid / Pending per payment mode ──
// Total = approved obligations in the period split by owner & mode; Paid = completed ledger entries (+ GST remitted
// separately); Pending = what is still unpaid per owner/mode (an over-payment never reduces another obligation).
function computeDisbursement(docs, range, gst) {
  const out = { Online: { total: 0, paid: 0, pending: 0 }, Cash: { total: 0, paid: 0, pending: 0 } };
  for (const d of applyGst(docs, gst)) {
    if (!(d.mediaDetails || []).some((f) => num(f.status) === 1)) continue;
    const byLabel = entriesByLabel(d);
    for (const { year, month } of range.months) {
      if (!cycleInMonth(d, year, month)) continue;
      const ob = obligation(d, year, month, byLabel);
      if (!ob) continue;
      const owners = d.landOwners || [];
      for (const o of owners) {
        const ids = new Set([String(o._id || ""), String(o.landOwnerMasterId || "")].filter(Boolean));
        const modes = getRequiredModesShared(num(o.paymentCategory) || 1).map((m) => (m === "Cash" ? "Cash" : "Online"));
        const gstShare = ob.gstA / ob.owners;
        modes.forEach((mode, i) => {
          let expected = mode === "Cash" ? num(o.cashAmount || o.shareAmount) : num(o.onlineAmount || o.shareAmount);
          const carriesGst = mode === "Online" || (i === 0 && !modes.includes("Online")); // GST travels with the online (else first) mode
          if (carriesGst) expected += gstShare; // GST is part of the payable (inside the entry, or remitted separately)
          let paid = sumAmt(ob.ents.filter((e) => e.paymentMode === mode && ids.has(String(e.landOwnerId))));
          if (carriesGst && !ob.gstInLedger) paid += ob.enteredGst / ob.owners;
          if (expected <= 0) return;
          out[mode].total += expected; out[mode].paid += Math.min(paid, expected + Math.max(paid - expected, 0)); // paid is real money, even if above total
          out[mode].pending += Math.max(expected - paid, 0);
        });
      }
    }
  }
  const r = Math.round;
  const fmt = (x) => ({ total: r(x.total), paid: r(x.paid), pending: r(x.pending) });
  return { online: fmt(out.Online), offline: fmt(out.Cash) };
}

/** Ledger Entries cards = the Ledger screen's own summary (calculateOverallLedgerSummary): same amounts, same site counts. */
function computeLedgerEntries(docs, range, gst) {
  const list = applyGst(docs, gst);
  const ym = { month: range.first.month, year: range.first.year };
  const s = calculateOverallLedgerSummary(list, ym);
  // landlords behind each card: distinct landlords of the sites whose own ledger summary has that value (same rule as the totals)
  const ll = { rp: new Set(), gp: new Set(), rpend: new Set(), gpend: new Set(), prp: new Set(), pgp: new Set() };
  for (const d of list) {
    if (!(d.mediaDetails || []).some((f) => num(f.status) === 1)) continue;
    const m = getOverallSummaryForCycle(d, ym);
    if (num(m.currentMonthRentPaid) > 0) addLandlords(ll.rp, d);
    if (num(m.currentMonthGstPaid) > 0) addLandlords(ll.gp, d);
    if (num(m.currentMonthRentPending) > 0) addLandlords(ll.rpend, d);
    if (num(m.currentMonthGstPending) > 0) addLandlords(ll.gpend, d);
    if (num(m.pastRentPending) > 0) addLandlords(ll.prp, d);
    if (num(m.pastGstPending) > 0) addLandlords(ll.pgp, d);
  }
  const c = (amount, set, sites) => ({ count: set.size, sites: num(sites), amount: Math.round(num(amount)) });
  const both = new Set([...ll.rp, ...ll.gp]);
  // GST Hold / Without Hold split (current + past month): amounts + landowner counts from the ledger's own
  // newOverallLedgerSummary, site counts = active mediaDetails (faces) of the sites in each bucket
  const nw = calculateNewOverallLedgerSummary(list, ym);
  const faces = { curHold: 0, curWithout: 0, pastHold: 0, pastWithout: 0 };
  for (const d of list) {
    const active = (d.mediaDetails || []).filter((f) => num(f.status) === 1).length;
    if (!active) continue;
    const m = getOverallSummaryForCycle(d, ym);
    const legacyUnpaid = (d.rentalPayment?.gstOutstandingHistory || []).some(
      (row) => num(row.gstOutStandingAmount) > 0 && !(row.isPaid || (row.utrNumber && String(row.utrNumber).trim() !== "")),
    );
    if (num(m.splitCurGstHoldRemaining) > 0) faces.curHold += active;
    if (num(m.splitCurGstCannotHoldTotal) > 0) faces.curWithout += active;
    if (num(m.splitPastGstHoldRemaining) > 0 || legacyUnpaid) faces.pastHold += active;
    if (num(m.splitPastGstCannotHoldTotal) > 0) faces.pastWithout += active;
  }
  const split = (total, paid, remaining, landOwnerCount, siteCount) => ({
    totalAmount: num(total), paidAmount: num(paid), remainingAmount: num(remaining), landOwnerCount: num(landOwnerCount), siteCount,
  });
  // ✅ NEW — New Bill / Advance Ledger Entries: generated bills (media.arrearsDue, all
  // months), same amounts as the ledger summary newBill* / advance* fields.
  // amount = paid (rent + GST); landlords / sites = sites with a payment.
  const revisionLedger = () => {
    const mk = () => ({ total: 0, paid: 0 });
    const kindOut = () => ({ rent: mk(), gstHold: mk(), gstWithoutHold: mk(), months: new Map(), ll: new Set(), sites: new Set() });
    const out = { newBill: kindOut(), advance: kindOut() };
    const msk = (label) => {
      const p = String(label || "").split(" ");
      const i = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"].indexOf(p[0]);
      return i < 0 ? 0 : Number(p[1]) * 12 + i;
    };
    for (const d of list) {
      if (!(d.mediaDetails || []).some((f) => num(f.status) === 1)) continue;
      const parentWithGst = new Map((d.rentalDue || []).map((x) => [String(x._id), x.withGst]));
      (d.arrearsDue || []).forEach((b) => {
        if (!b || (b.type !== "arrears" && b.type !== "advance")) return;
        const o = out[b.type === "advance" ? "advance" : "newBill"];
        const rent = num(b.netPayable);
        const rentPaid = Math.min(rent, num(b.rentPaid));
        const gst = num(b.gstAmount);
        const gstPaid = gst > 0 ? Math.min(gst, num(b.gstPaid)) : 0;
        o.rent.total += rent; o.rent.paid += rentPaid;
        if (gst > 0) {
          const g = Number(arrearsWithGst(b, parentWithGst.get(String(b.parentRentalDueId)))) === 2 ? o.gstWithoutHold : o.gstHold;
          g.total += gst; g.paid += gstPaid;
        }
        const label = String(b.dueMonth || "").trim() || "-";
        if (!o.months.has(label)) o.months.set(label, { sortKey: msk(label), total: 0, paid: 0 });
        const mm = o.months.get(label);
        mm.total += rent + gst; mm.paid += rentPaid + gstPaid;
        if (rentPaid + gstPaid > 0) {
          o.sites.add(String(d._id));
          const owners = (b.owners || []).filter((x) => x && (x.landOwnerMasterId || x.landOwnerId) && num(x.shareAmount) + num(x.gstAmount) > 0);
          if (owners.length) owners.forEach((x) => o.ll.add(String(x.landOwnerMasterId || x.landOwnerId)));
          else addLandlords(o.ll, d);
        }
      });
    }
    const r = Math.round;
    const part = (x) => ({ total: r(x.total), paid: r(x.paid), remaining: r(x.total - x.paid) });
    const fin = (o) => {
      const total = o.rent.total + o.gstHold.total + o.gstWithoutHold.total;
      const paid = o.rent.paid + o.gstHold.paid + o.gstWithoutHold.paid;
      return {
        count: o.ll.size, sites: o.sites.size, amount: r(paid),
        totalAmount: r(total), paidAmount: r(paid), remainingAmount: r(total - paid),
        rent: part(o.rent), gstHold: part(o.gstHold), gstWithoutHold: part(o.gstWithoutHold),
        months: [...o.months.entries()].sort((a, b) => a[1].sortKey - b[1].sortKey).map(([month, m]) => ({ month, ...part(m) })),
      };
    };
    return { newBill: fin(out.newBill), advance: fin(out.advance) };
  };
  const revLedger = revisionLedger();
  return {
    newBill: revLedger.newBill, // ✅ NEW — New Bill Ledger Entries card
    advance: revLedger.advance, // ✅ NEW — Advance Ledger Entries card
    currentMonthGstHold: split(nw.newOverAllCurrentMonthGstHoldAmount, nw.newCurrentMonthGstHoldAmountPaid, nw.newCurrentMonthGstHoldRemaining, nw.newCurrentMonthGstHoldPendingLandOwners, faces.curHold),
    currentMonthGstWithoutHold: split(nw.newOverAllCurrentMonthGstCannotHoldAmount, nw.newCurrentMonthGstCannotHoldAmountPaid, nw.newCurrentMonthGstCannotHoldRemaining, nw.newCurrentMonthGstCannotHoldLandOwners, faces.curWithout),
    pastMonthGstHold: split(nw.newOverAllPastGstHoldAmount, nw.newPastGstHoldAmountPaid, nw.newPastGstHoldRemaining, nw.newPastGstHoldPendingLandOwners, faces.pastHold),
    pastMonthGstWithoutHold: split(nw.newOverAllPastGstCannotHoldAmount, nw.newPastGstCannotHoldAmountPaid, nw.newPastGstCannotHoldRemaining, nw.newPastGstCannotHoldLandOwners, faces.pastWithout),
    total: c(num(s.currentMonthRentPaid) + num(s.currentMonthGstPaid), both, num(s.currentMonthRentPaidSites) + num(s.currentMonthGstPaidSites)),
    rent: c(s.currentMonthRentPaid, ll.rp, s.currentMonthRentPaidSites),
    gst: c(s.currentMonthGstPaid, ll.gp, s.currentMonthGstPaidSites),
    // amount = the ledger's own current-month rent remaining (newOverallLedgerSummary), same as the Ledger screen
    rentPending: c(nw.newCurrentMonthRentRemaining ?? s.currentMonthRentPending, ll.rpend, s.currentMonthRentPendingSites),
    gstPending: c(s.currentMonthGstPending, ll.gpend, s.currentMonthGstPendingSites),
    // amount = the ledger's own past rent remaining (newOverallLedgerSummary) so the dashboard matches the Ledger screen
    pastRentPending: c(nw.newPastMonthRentRemaining ?? s.pastRentPending, ll.prp, s.pastRentPendingSites),
    pastGstPending: c(s.pastGstPending, ll.pgp, s.pastGstPendingSites),
  };
}

// ── Ledger Entries summary cards ──
function computeLedgerEntriesObligations(docs, range, gst) { // superseded by computeLedgerEntries (ledger module summary)
  const z = () => ({ count: 0, amount: 0 });
  const o = { total: z(), rent: z(), gst: z(), rentPending: z(), gstPending: z(), pastRentPending: z(), pastGstPending: z() };
  const firstKey = range.first.year * 12 + range.first.month - 1;
  for (const d of applyGst(docs, gst)) {
    if (!(d.mediaDetails || []).some((f) => num(f.status) === 1)) continue;
    const byLabel = entriesByLabel(d);
    // posted entries in the period (rent ledger entries + GST remitted records)
    for (const { year, month } of range.months) {
      const label = labelOf(year, month);
      const ents = byLabel.get(label.toLowerCase()) || [];
      o.rent.count += ents.length; o.rent.amount += sumAmt(ents);
      const g = gstPaidRecords(d, label);
      o.gst.count += g.length; o.gst.amount += g.reduce((t, x) => t + num(x.paidAmount || x.gstAmount), 0);
      if (cycleInMonth(d, year, month)) {
        const ob = obligation(d, year, month, byLabel);
        if (ob) {
          const pr = ob.expectedRent - ob.enteredRent, pg = ob.expectedGst - ob.enteredGst;
          if (pr > 1) { o.rentPending.count += 1; o.rentPending.amount += pr; }
          if (pg > 1) { o.gstPending.count += 1; o.gstPending.amount += pg; }
        }
      }
    }
    // obligations of earlier periods still unpaid
    for (const c of getAllDueCycles(d, { year: range.first.year, month: range.first.month })) {
      const y = c.getUTCFullYear(), m = c.getUTCMonth() + 1;
      if (y * 12 + m - 1 >= firstKey) continue;
      const ob = obligation(d, y, m, byLabel);
      if (!ob) continue;
      const pr = ob.expectedRent - ob.enteredRent, pg = ob.expectedGst - ob.enteredGst;
      if (pr > 1) { o.pastRentPending.count += 1; o.pastRentPending.amount += pr; }
      if (pg > 1) { o.pastGstPending.count += 1; o.pastGstPending.amount += pg; }
    }
  }
  o.total = { count: o.rent.count + o.gst.count, amount: o.rent.amount + o.gst.amount };
  const r = Math.round;
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { count: v.count, amount: r(v.amount) }]));
}

// ── Ledger mismatch ──────────────────────────────────────────
// Per approved site-cycle obligation: Expected = approved payable (cycle rent + GST, same figure as the
// "Approved"/"Due" cards); Actual = SUM of all valid ledger entries for that site + month (real, approved,
// non-virtual, non-UTR; active + archived, de-duplicated by _id) + GST remitted separately for withGst=1 cycles.
// Rent share already includes TDS in the ledger module, so no TDS adjustment. Mismatch = Expected − Actual.
function classifyMismatch(expected, actual) {
  const diff = Math.round(actual - expected);
  if (Math.abs(diff) <= 1) return null; // exact match (₹1 rounding tolerance)
  if (actual <= 0) return "missing";
  return diff < 0 ? "short" : "excess";
}
const MISMATCH_LABEL = { missing: "No ledger entry", short: "Short ledger entry", excess: "Excess ledger entry" };

function computeLedgerMismatch(docs, range, gst) {
  const rows = [];
  for (const d of applyGst(docs, gst)) {
    const faces = (d.mediaDetails || []).filter((x) => num(x.status) === 1);
    if (!faces.length) continue;
    for (const { year, month } of range.months) {
      const label = labelOf(year, month);
      const cycleHit = getAllDueCycles(d, { year, month }).some((c) => c.getUTCFullYear() === year && c.getUTCMonth() === month - 1);
      if (!cycleHit) continue;
      const dues = (d.rentalDue || []).filter((e) => e.dueMonth === label);
      const approvedDue = dues.find((e) => num(e.approvalStatus) === 3);
      if (!approvedDue) continue; // no approved obligation → nothing to reconcile
      const cyc = getOverallSummaryForCycle(d, { year, month });
      const expected = num(cyc.currentMonthRentalAmount) + num(cyc.currentMonthGstAmount);
      if (expected <= 0) continue;

      const seen = new Set();
      let actual = 0, count = 0;
      const take = (e) => { if (seen.has(entryKey(e))) return; seen.add(entryKey(e)); actual += num(e.amount); count += 1; };
      for (const e of d.ledger || []) {
        if (num(e.status) === 1 && !e.isVirtual && !e.isUtrEntry && e.paymentMode && String(e.month || e.dueMonth || "").trim().toLowerCase() === label.toLowerCase()) take(e);
      }
      const yb = (d.ledgerHistory || []).find((y) => String(y.year) === String(year));
      const mb = yb?.months?.find((x) => String(x.month).toLowerCase() === MONTH_NAMES[month - 1].toLowerCase());
      for (const e of mb?.entries || []) if (!e.isUtrEntry && e.paymentMode) take(e);
      if (num(approvedDue.withGst) === 1) { // GST settled outside the ledger entries for this cycle type
        for (const g of d.gstBalanceHistory || []) if (g.isPaid && g.dueMonth === label) actual += num(g.paidAmount || g.gstAmount);
      }

      const type = classifyMismatch(expected, actual);
      if (!type) continue;
      rows.push({
        mediaId: String(d._id), siteCode: faces.map((f) => f.mediaCode).join(" / "), siteName: faces.map((f) => f.mediaName).join(", "),
        landOwner: (d.landOwners || []).map((o) => o.name).filter(Boolean).join(", "), month: label,
        approvedAmount: Math.round(expected), ledgerAmount: Math.round(actual), difference: Math.round(actual - expected),
        gstAmount: Math.round(num(cyc.currentMonthGstAmount)), entries: count, type, status: MISMATCH_LABEL[type],
        approvedBy: approvedDue.approvalSteps?.filter((s) => num(s.status) === 2).map((s) => ROLE_LABEL[s.role]).pop() || "",
      });
    }
  }
  const agg = (t) => {
    const r = rows.filter((x) => !t || x.type === t);
    return { amount: r.reduce((a, x) => a + Math.abs(x.difference), 0), sites: new Set(r.map((x) => x.mediaId)).size, count: r.length };
  };
  return { summary: { total: agg(), missing: agg("missing"), short: agg("short"), excess: agg("excess") }, rows };
}

// ── Recent activity: normalized workflow events from approval, verification, campaign, ledger and GST history ──
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const fmtD = (d) => { const x = new Date(d); return isNaN(x) ? "" : `${String(x.getUTCDate()).padStart(2, "0")} ${MON[x.getUTCMonth()]} ${x.getUTCFullYear()}`; };

function computeActivity(docs, limit = 20, extra = []) {
  const ev = [...extra];
  for (const d of docs) {
    const faces = d.mediaDetails || [];
    const base = {
      mediaId: String(d._id), siteName: faces.map((f) => f.mediaName).filter(Boolean).join(", "), siteCode: faces.map((f) => f.mediaCode).filter(Boolean).join(" / "),
      landlordName: (d.landOwners || []).map((o) => o.name).filter(Boolean).join(", "),
      sites: faces.map((f) => ({ mediaName: f.mediaName, mediaCode: f.mediaCode, mediaType: f.mediaType, city: f.city, state: f.state, location: f.location, width: f.width, height: f.height, totalSqFt: f.totalSqFt })),
      landlords: (d.landOwners || []).map((o) => ({
        name: o.name || "", splitType: num(o.typeShare) === 2 ? "amount" : "percentage",
        splitValue: num(o.typeShare) === 2 ? num(o.shareAmount) : num(o.sharePercentage), allocated: Math.round(num(o.shareAmount)),
        paymentMode: getRequiredModesShared(num(o.paymentCategory) || 1).map((m) => (m === "Cash" ? "Cash" : "Online")).join(" + "),
      })),
    };
    const modeOf = (name) => {
      const o = (d.landOwners || []).find((x) => x.name === name) || (d.landOwners || [])[0];
      return o ? [...new Set(getRequiredModesShared(num(o.paymentCategory) || 1).map((m) => (m === "Cash" ? "Cash" : "Online")))].join(" + ") : "";
    };
    const push = (e) => ev.push({ ...base, paymentMode: modeOf(e.landlordName), ...e, landlordName: e.landlordName || base.landlordName });
    for (const e of d.rentalDue || []) {
      for (const s of e.approvalSteps || []) {
        if (num(s.status) === 2 && s.approvedAt) push({ activityType: "approval", action: `${ROLE_LABEL[s.role]} Approved`, status: "Approved", actorName: s.userName || "", actorRole: ROLE_LABEL[s.role] || "", occurredAt: s.approvedAt, dueMonth: e.dueMonth, ctx: { label: "Stage", value: ROLE_LABEL[s.role] || "", sub: "Approved" }, sentence: `${s.userName || "User"} (${ROLE_LABEL[s.role]}) approved the rental for ${e.dueMonth}.` });
      }
      // GST hold (existing marker: withGst === 1) is recorded once the rental is approved
      if (num(e.withGst) === 1 && num(e.gstAmount) > 0 && num(e.approvalStatus) === 3) {
        const at = (e.approvalSteps || []).filter((s) => num(s.status) === 2 && s.approvedAt).map((s) => new Date(s.approvedAt)).sort((a, b) => b - a)[0] || e.ownerApprovalDate;
        const who = (e.approvalSteps || []).filter((s) => num(s.status) === 2).sort((a, b) => b.role - a.role)[0];
        if (at) push({ activityType: "gst", action: "GST Hold", status: "On Hold", actorName: who?.userName || "", actorRole: ROLE_LABEL[who?.role] || "", occurredAt: at, dueMonth: e.dueMonth, amount: num(e.gstAmount),
          ctx: { label: "GST", value: "On hold", sub: `₹${num(e.gstAmount).toLocaleString("en-IN")}` }, sentence: `GST of ₹${num(e.gstAmount).toLocaleString("en-IN")} is on hold for ${e.dueMonth}.` });
      }
    }
    for (const v of d.agreementDocVerification || []) {
      if (!v.verifiedAt) continue;
      const role = ROLE_LABEL[v.verifiedByRole] || "";
      push({ activityType: "verification", ctx: { label: "Agreement", value: v.isVerified ? "Verified" : "Reverted" }, action: v.isVerified ? "Agreement Verified" : "Verification Reverted", status: v.isVerified ? "Verified" : "Reverted", actorName: v.verifiedBy || "", actorRole: role, occurredAt: v.verifiedAt, dueMonth: v.dueMonth || null,
        sentence: `${v.verifiedBy || "User"}${role ? ` (${role})` : ""} ${v.isVerified ? "verified" : "reverted the verification of"} the agreement.` });
    }
    for (const y of d.rentalDueHistory || []) for (const m of y.months || []) {
      const byDue = new Map();
      for (const h of m.entries || []) { const k = String(h.rentalDueId); if (!byDue.has(k)) byDue.set(k, []); byDue.get(k).push(h); }
      for (const list of byDue.values()) {
        let prev = null;
        for (const h of list.sort((a, b) => new Date(a.updatedAt || 0) - new Date(b.updatedAt || 0))) {
          const by = h.updatedBy || h.savedBy || "";
          if (/^system/i.test(by) || (!h.campaignName && !h.reason) || !h.updatedAt) continue;
          if (prev && prev.campaignName === h.campaignName && prev.reason === h.reason && (prev.updatedBy || prev.savedBy) === by) continue;
          push({ activityType: "campaign", action: prev ? "Campaign Details Updated" : "Campaign Details Added", status: prev ? "Updated" : "Added", actorName: by, actorRole: ROLE_LABEL[h.savedByRole] || "", occurredAt: h.updatedAt, dueMonth: `${m.month} ${y.year}`,
            campaignName: h.campaignName || "", reason: h.reason || "", ctx: { label: "Campaign", value: `${m.month} ${y.year}`, sub: h.campaignName || "" },
            sentence: prev && prev.campaignName !== h.campaignName ? `${by} updated the campaign from “${prev.campaignName}” to “${h.campaignName}”.` : `${by} ${prev ? "updated" : "added"} the campaign details.` });
          prev = h;
        }
      }
    }
    (d.agreementHistory || []).forEach((a, i) => {
      if (!a.uploadedAt) return;
      push({ activityType: "agreement", action: i === 0 ? "Agreement Added" : "Agreement Updated", status: i === 0 ? "Added" : "Updated", actorName: a.updatedBy || "", actorRole: "", occurredAt: a.uploadedAt,
        ctx: { label: "Agreement", value: Number(a.agreementStatus) === 2 ? "Draft" : "Original", sub: `${a.startDate ? fmtD(a.startDate) : "—"} → ${a.endDate ? fmtD(a.endDate) : "—"}` },
        sentence: `${a.updatedBy || "User"} ${i === 0 ? "added" : "updated"} the agreement.` });
    });
    for (const t of d.tdsBalanceHistory || []) {
      if (t.paidAt || t.date) push({ activityType: "ledger", action: "TDS Ledger Entry Added", status: "Ledger", actorName: t.paidBy || t.createdBy || "", actorRole: "", occurredAt: t.paidAt || t.date, dueMonth: t.dueMonth, landlordName: t.landOwnerName || "",
        amount: num(t.paidAmount || t.tdsAmount), entryType: "TDS", ctx: { label: "TDS Ledger", value: t.utrNumber ? `UTR: ${t.utrNumber}` : "Entry added", sub: t.paidAt || t.date ? `Paid: ${fmtD(t.paidAt || t.date)}` : "" },
        sentence: `${t.paidBy || t.createdBy || "User"} recorded the TDS payment.` });
    }
    const seen = new Set();
    const ledgerEntries = [...(d.ledger || []).filter((l) => num(l.status) === 1 && !l.isVirtual && !l.isUtrEntry),
      ...(d.ledgerHistory || []).flatMap((y) => (y.months || []).flatMap((mo) => (mo.entries || []).filter((l) => !l.isUtrEntry).map((l) => ({ ...l, month: l.month || `${mo.month} ${y.year}` }))))];
    for (const l of ledgerEntries) {
      const k = entryKey(l);
      if (seen.has(k) || !l.paymentMode || num(l.amount) <= 0) continue;
      seen.add(k);
      const at = l.updatedAt || l.date;
      if (at) push({ activityType: "ledger", action: "Rent Ledger Entry Added", status: "Ledger", actorName: l.updatedBy || "", actorRole: "", occurredAt: at, dueMonth: l.month, landlordName: l.landOwnerName || "", paymentMode: l.paymentMode, amount: num(l.amount), entryType: "Rent", entryMode: l.paymentMode, utr: l.utrNumber || "", paidOn: l.date ? fmtD(l.date) : "",
        ctx: l.paymentMode === "Cash"
          ? { label: "Ledger · Cash", value: l.date ? `Paid: ${fmtD(l.date)}` : "Cash entry" }
          : { label: "Ledger · Online", value: l.utrNumber ? `UTR: ${l.utrNumber}` : "Entry added", sub: l.date ? `Paid: ${fmtD(l.date)}` : "" },
        sentence: `${l.updatedBy || "User"} added a Rent ledger entry of ₹${num(l.amount).toLocaleString("en-IN")}.` });
    }
    // GST ledger entries (also GST-hold entries): the entry is "done" at updatedAt; `date` is the paid date the user chose
    const gstSeen = new Set();
    const gstRows = [
      ...(d.gstBalanceHistory || []).map((g) => ({ at: g.updatedAt || g.paidAt || g.date, paid: g.paidAt || g.date, utr: g.utrNumber || "", by: g.updatedBy || g.paidBy || g.createdBy || "", month: g.dueMonth, owner: g.ownerName || "", amount: num(g.paidAmount || g.gstAmount), done: g.isPaid || g.utrNumber, mode: "Online" })),
      ...(d.withGst1Ledger || []).map((g) => ({ at: g.updatedAt || g.date, paid: g.date, utr: g.utrNumber || "", by: g.updatedBy || "", month: g.month || g.dueMonth, owner: g.landOwnerName || "", amount: num(g.amount), done: true, mode: g.paymentMode || "Online" })),
    ];
    for (const g of gstRows) {
      if (!g.done || !g.at) continue;
      const k = `${g.month}|${g.utr}|${g.amount}`;
      if (gstSeen.has(k)) continue; // same entry stored in both places
      gstSeen.add(k);
      push({ activityType: "ledger", action: "GST Ledger Entry Added", status: "Ledger", actorName: g.by, actorRole: "", occurredAt: g.at, dueMonth: g.month, landlordName: g.owner || undefined,
        paymentMode: g.mode, amount: g.amount, entryType: "GST", entryMode: "GST",
        ctx: { label: "GST Ledger", value: g.utr ? `UTR: ${g.utr}` : "Entry added", sub: g.paid ? `Paid: ${fmtD(g.paid)}` : "" },
        sentence: `${g.by || "User"} added a GST ledger entry of ₹${g.amount.toLocaleString("en-IN")}.` });
    }
  }
  const seenEv = new Set();
  const uniq = ev.filter((x) => {
    const k = [x.mediaId, x.action, x.actorName, x.dueMonth, x.landlordName || "", x.campaignName || "", x.entryMode || "", x.amount || "", Math.floor(new Date(x.occurredAt).getTime() / 1000)].join("|");
    if (seenEv.has(k)) return false;
    seenEv.add(k);
    return true;
  });
  // Cash + Online ledger entries saved together for the same landlord/month → ONE activity with both modes
  const lg = new Map();
  for (const x of uniq) {
    if (x.activityType !== "ledger" || x.entryType !== "Rent" || !x.entryMode) continue;
    const k = [x.mediaId, x.dueMonth, x.landlordName, x.actorName, Math.floor(new Date(x.occurredAt).getTime() / 180000)].join("|");
    if (!lg.has(k)) lg.set(k, []);
    lg.get(k).push(x);
  }
  const dropped = new Set();
  for (const grp of lg.values()) {
    const cash = grp.find((x) => x.entryMode === "Cash"), online = grp.find((x) => x.entryMode === "Online");
    if (!cash || !online) continue;
    const head = cash.occurredAt > online.occurredAt ? cash : online;
    const cashAmt = num(cash.amount), onlineAmt = num(online.amount);
    head.paymentMode = "Cash + Online";
    head.amount = cashAmt + onlineAmt;
    head.ctx = {
      label: "Ledger · Cash + Online",
      value: cash.paidOn ? `Cash · Paid: ${cash.paidOn}` : "Cash entry",
      sub: online.utr ? `Online · UTR: ${online.utr}` : "Online entry",
      extra: online.paidOn ? `Paid: ${online.paidOn}` : "",
    };
    head.sentence = `${head.actorName || "User"} added a Rent ledger entry of ₹${head.amount.toLocaleString("en-IN")} (Cash ₹${cashAmt.toLocaleString("en-IN")} + Online ₹${onlineAmt.toLocaleString("en-IN")}).`;
    dropped.add(head === cash ? online : cash);
  }
  for (let i = uniq.length - 1; i >= 0; i--) if (dropped.has(uniq[i])) uniq.splice(i, 1);
  // campaign details are mandatory before approval → show them inside the approval they belong to (same site, month, actor, within 5 min)
  const merged = new Set();
  for (const ap of uniq.filter((x) => x.activityType === "approval")) {
    const t = new Date(ap.occurredAt).getTime();
    const cs = uniq.filter((c) => c.activityType === "campaign" && c.mediaId === ap.mediaId && c.dueMonth === ap.dueMonth && c.actorName === ap.actorName && Math.abs(new Date(c.occurredAt).getTime() - t) <= 5 * 60000);
    if (cs.length) {
      ap.ctx = { ...ap.ctx, extra: `Campaign: ${[...new Set(cs.map((c) => c.campaignName).filter(Boolean))].join(", ")}` };
      cs.forEach((c) => merged.add(c));
    }
  }
  return uniq.filter((x) => x.occurredAt && !merged.has(x)).sort((a, b) => new Date(b.occurredAt) - new Date(a.occurredAt)).slice(0, Math.min(Math.max(num(limit), 1), 100));
}

// ── Rental details table rows (one per site document per month) ──
function buildRentalRows(docs, range, filters, remarksByDue = new Map()) {
  const remarkOf = (m) => (m && typeof m === "object" ? m : { text: m || "" });
  const rows = [];
  // Login = role R → only rentals that role R has approved (its own actions)
  const lf = filters.loginRole ? (e) => (e?.approvalSteps || []).some((st) => st.role === filters.loginRole && num(st.status) === 2) : null;
  for (const d of applyGst(docs, filters.gst)) {
    const faces = (d.mediaDetails || []).filter((x) => num(x.status) === 1);
    if (!faces.length) continue;
    for (const { year, month } of range.months) {
      const cyc = getOverallSummaryForCycle(d, { year, month });
      const rent = num(cyc.currentMonthRentalAmount), gstAmt = num(cyc.currentMonthGstAmount);
      if (rent + gstAmt <= 0) continue;
      const label = labelOf(year, month);
      const entries = (d.rentalDue || []).filter((e) => e.dueMonth === label)
        .sort((a, b) => (num(b.approvalStatus) === 3) - (num(a.approvalStatus) === 3) || new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
      // ✅ NEW — single-bill site: the bill's stage = its furthest-along face
      // row (same rule as the dashboard cards); other sites unchanged
      const entry = (isSingleBillSite(faces) && pickSiteBillEntry(entries, faces)) || entries[0];
      if (!inWindow(range, entry, year, month)) continue;
      if (filters.status !== "all") { if (!matchStatus(entry, filters.loginRole, filters.status)) continue; }
      else if (lf && !lf(entry)) continue; // Login only: rentals this role has approved
      const stage = stageText(entry);
      const tds = (d.landOwners || []).reduce((t, o) => t + (num(o.tdsApplicable) ? num(o.tdsAmount) : 0), 0);
      const modes = [...new Set((d.landOwners || []).flatMap((o) => getRequiredModesShared(num(o.paymentCategory) || 1)))];
      // every verification event for this cycle (history is never overwritten), oldest first
      const verEvents = (d.agreementDocVerification || [])
        .filter((v) => v.isVerified && v.verifiedAt && ((entry && String(v.rentalDueId) === String(entry._id)) || v.dueMonth === label))
        .sort((x, y) => new Date(x.verifiedAt) - new Date(y.verifiedAt))
        .map((v) => ({
          role: ROLE_LABEL[v.verifiedByRole] || "",
          roleNum: v.verifiedByRole,
          by: v.verifiedBy || "",
          at: v.verifiedAt,
          action: "Verified",
          pdf: v.agreementPDF && v.agreementPDF.filePath ? v.agreementPDF : null,
        }));
      if (!verEvents.length && entry) {
        for (const st of entry.approvalSteps || []) {
          if (st.docVerified && st.approvedAt) verEvents.push({ role: ROLE_LABEL[st.role] || "", roleNum: st.role, by: st.userName || "", at: st.approvedAt, action: "Verified" });
        }
      }
      const verifiedFlag = verEvents.length > 0 || !!entry?.agreementDocVerified;
      const docFile = (d.agreement?.agreementPDF && d.agreement.agreementPDF.filePath)
        ? d.agreement.agreementPDF
        : (d.agreementPDF && d.agreementPDF.filePath)
          ? d.agreementPDF
          : (verEvents.find((e) => e.pdf)?.pdf || null);
      // campaign revisions from rentalDueHistory (one record per save), humans only, consecutive duplicates collapsed
      const revisions = [];
      if (entry) {
        const yb = (d.rentalDueHistory || []).find((y) => String(y.year) === String(year));
        const mb = yb?.months?.find((m) => String(m.month).toLowerCase() === MONTH_NAMES[month - 1].toLowerCase());
        for (const h of (mb?.entries || []).filter((x) => String(x.rentalDueId) === String(entry._id)).sort((x, y) => new Date(x.updatedAt || 0) - new Date(y.updatedAt || 0))) {
          const by = h.updatedBy || h.savedBy || "";
          if (/^system/i.test(by) || (!h.campaignName && !h.reason)) continue;
          const last = revisions[revisions.length - 1];
          if (last && last.name === (h.campaignName || "") && last.reason === (h.reason || "") && last.by === by) continue;
          revisions.push({ name: h.campaignName || "", reason: h.reason || "", by, role: ROLE_LABEL[h.savedByRole] || "", at: h.updatedAt || null });
        }
      }
      const key1 = entry ? String(entry._id) : "";
      const key2 = `${d._id}_${label}`;
      const foundRem = (key1 && remarksByDue.get(key1)) || remarksByDue.get(key2) || null;
      let remList = [];
      if (Array.isArray(foundRem)) {
        remList = foundRem;
      } else if (foundRem && Array.isArray(foundRem.list)) {
        remList = foundRem.list;
      } else if (foundRem && foundRem.text) {
        remList = [foundRem];
      }
      const fallbackText = (entry && !/^auto-generated/i.test(entry.remarks || "")) ? entry.remarks : "";
      if (remList.length === 0 && fallbackText) {
        remList = [{ text: fallbackText, by: "", at: null, role: null, roleName: "" }];
      }
      const topRem = remList[0] || null;

      const hold = num(entry?.withGst) === 1 || (d.landOwners || []).some((o) => num(o.gstHold) === 1);
      rows.push({
        id: `${d._id}_${year}-${month}`, mediaId: String(d._id), month: label, dueDate: entry?.dueDate || null,
        sites: faces.map((f) => {
          const fEntry = (d.rentalDue || []).find((e) => e.dueMonth === label && String(e.mediaDetailId || "") === String(f._id || "")) || entry;
          let fRevs = revisions;
          if (fEntry && fEntry !== entry) {
            fRevs = [];
            const yb = (d.rentalDueHistory || []).find((y) => String(y.year) === String(year));
            const mb = yb?.months?.find((m) => String(m.month).toLowerCase() === MONTH_NAMES[month - 1].toLowerCase());
            for (const h of (mb?.entries || []).filter((x) => String(x.rentalDueId) === String(fEntry._id)).sort((x, y) => new Date(x.updatedAt || 0) - new Date(y.updatedAt || 0))) {
              const by = h.updatedBy || h.savedBy || "";
              if (/^system/i.test(by) || (!h.campaignName && !h.reason)) continue;
              const last = fRevs[fRevs.length - 1];
              if (last && last.name === (h.campaignName || "") && last.reason === (h.reason || "") && last.by === by) continue;
              fRevs.push({ name: h.campaignName || "", reason: h.reason || "", by, role: ROLE_LABEL[h.savedByRole] || "", at: h.updatedAt || null });
            }
          }
          return {
            mediaName: f.mediaName, mediaCode: f.mediaCode, mediaType: f.mediaType, city: f.city, state: f.state, location: f.location, width: f.width, height: f.height, totalSqFt: f.totalSqFt,
            campaign: fEntry ? {
              revisions: fRevs,
              name: fEntry.campaignName || "",
              reason: fEntry.reason || "",
              by: fEntry.savedBy?.userName || "",
              role: ROLE_LABEL[fEntry.savedBy?.role] || "",
              at: fEntry.proofOfCampaign?.uploadedAt || fEntry.invoice?.uploadedAt || fEntry.savedBy?.savedAt || null,
              proof: fEntry.proofOfCampaign?.filePath ? fEntry.proofOfCampaign : null,
              invoice: fEntry.invoice?.filePath ? fEntry.invoice : null,
            } : null,
          };
        }),
        landlords: (d.landOwners || []).map((o) => ({
          name: o.name || "", splitType: num(o.typeShare) === 2 ? "amount" : "percentage",
          splitValue: num(o.typeShare) === 2 ? num(o.shareAmount) : num(o.sharePercentage), shareAmount: num(o.shareAmount),
          allocated: Math.round(num(o.shareAmount) > 0 ? num(o.shareAmount) : (rent * num(o.sharePercentage)) / 100),
          paymentMode: getRequiredModesShared(num(o.paymentCategory) || 1).map((m) => (m === "Cash" ? "Cash" : "Online")).join(" + "),
        })),
        paymentModes: modes.map((m) => (m === "Online" ? "Online" : "Cash")),
        rentWithTds: Math.round(rent), tds: Math.round(tds), baseRent: Math.round(rent - tds),
        gstApplicable: gstAmt > 0, gstAmount: Math.round(gstAmt), gstHold: hold,
        totalAmount: Math.round(rent + gstAmt),
        remarks: topRem?.text || "",
        remarksBy: topRem?.by || "",
        remarksAt: topRem?.at || null,
        remarksCount: remList.length,
        remarksHistory: remList,
        verification: { verified: verifiedFlag, count: verEvents.length, events: verEvents, doc: docFile },
        campaign: entry ? { revisions, name: entry.campaignName || "", reason: entry.reason || "", by: entry.savedBy?.userName || "", role: ROLE_LABEL[entry.savedBy?.role] || "", at: entry.proofOfCampaign?.uploadedAt || entry.invoice?.uploadedAt || entry.savedBy?.savedAt || null, proof: entry.proofOfCampaign?.filePath ? entry.proofOfCampaign : null, invoice: entry.invoice?.filePath ? entry.invoice : null } : null,
        approval: {
          status: stage.status, approved: num(entry?.approvalStatus) === 3,
          steps: approvalFlow(entry),
          savedBy: entry?.savedBy ? { by: entry.savedBy.userName, role: ROLE_LABEL[entry.savedBy.role], at: entry.savedBy.savedAt } : null,
        },
      });
    }
  }
  return rows;
}

const SORTERS = {
  totalAmount: (r) => r.totalAmount, rent: (r) => r.rentWithTds, gst: (r) => r.gstAmount,
  site: (r) => (r.sites[0]?.mediaName || "").toLowerCase(), landlord: (r) => (r.landlords[0]?.name || "").toLowerCase(),
  month: (r) => new Date(r.dueDate || 0).getTime(), status: (r) => r.approval.status,
  remarks: (r) => r.remarksCount || 0,
};

function searchSortPage(rows, { search, sortBy, sortDir, page, limit }) {
  let out = rows;
  const q = String(search || "").trim().toLowerCase();
  if (q) {
    out = out.filter((r) => [
      ...r.sites.flatMap((s) => [s.mediaName, s.mediaCode, s.city, s.location, s.mediaType]),
      ...r.landlords.map((l) => l.name), r.month, r.remarks, r.remarksBy,
      ...(r.remarksHistory || []).flatMap((rem) => [rem.text, rem.by, rem.roleName]),
      r.campaign?.name, r.campaign?.reason, r.approval.status,
    ].some((v) => String(v || "").toLowerCase().includes(q)));
  }
  const key = SORTERS[sortBy] || SORTERS.month;
  const dir = sortDir === "asc" ? 1 : -1;
  out = [...out].sort((a, b) => (key(a) > key(b) ? dir : key(a) < key(b) ? -dir : 0));
  const size = Math.min(Math.max(parseInt(limit, 10) || 10, 1), 100);
  const p = Math.max(parseInt(page, 10) || 1, 1);
  return { data: out.slice((p - 1) * size, p * size), pagination: { page: p, limit: size, totalCount: out.length, totalPages: Math.ceil(out.length / size) } };
}

// ── Overdue details (dashboard table): one row per site with every overdue month ──
// Same overdue rule as the Overdue card (computeRentalDueStats: open after its due date, current + past months,
// cumulative up to the last month of the period). Dashboard filters: GST narrows the sites; Login narrows to dues
// waiting on that role (same "pending at role" rule as the donut / Rental Master "View for"). Status / date window
// do not apply (overdue is always cumulative).
// paymentFrequency is stored as an integer (MediaOnboardingSchema.rentalPayment): 1 Monthly, 2 Quarterly, 3 Half-Yearly,
// 4 Yearly, 5 2 Years, 6 Custom (customPaymentFrequency months)
const PAY_FREQ = { 1: "Monthly", 2: "Quarterly", 3: "Half-Yearly", 4: "Yearly", 5: "2 Years" };
const payFreqLabel = (rp) => {
  const f = num(rp?.paymentFrequency);
  if (f === 6) return `Every ${num(rp?.customPaymentFrequency) || 1} Months`;
  return PAY_FREQ[f] || "";
};
function computeOverdueDetails(docs, range, filters) {
  const today = startOfTodayIST();
  const role = filters.loginRole || null;
  const sites = new Map();
  computeRentalDueStats(applyGst(docs, filters.gst), {
    year: range.last.year, month: range.last.month, targetRole: null,
    // ✅ NEW — same overdue rule as the cards: any active face's open bill makes the month overdue, full month amount
    singleBillAsSite: true,
    overdueAnyFacePending: true,
    includeZeroAmountBills: true, // ✅ NEW — a ₹0 month with a bill still counts
    faceFilter: role ? (entry) => roleStatus(entry, role, { pendingAtRoleOnly: true }).isOpen : null,
    onFace: ({ media, entry, amount, state, past, cycleLabel, cycleDate, gstShare }) => {
      if (state !== "overdue") return;
      if (!past) return; // ✅ NEW — PAST months only, same as the Overdue card / donut / landowner/site-filter
      const id = String(media._id);
      if (!sites.has(id)) sites.set(id, { media, months: new Map() });
      const label = cycleLabel || entry?.dueMonth || "";
      const due = entry?.dueDate ? new Date(entry.dueDate) : cycleDate ? new Date(cycleDate) : new Date(Date.UTC(range.last.year, range.last.month - 1, 1));
      const m = sites.get(id).months;
      if (!m.has(label)) m.set(label, { month: label, dueDate: due, amount: 0, gst: 0, past: !!past });
      m.get(label).amount += amount;
      m.get(label).gst += gstShare || 0;
    },
  });
  const rows = [];
  let total = 0;
  for (const [id, { media, months }] of sites) {
    const breakdown = [...months.values()]
      .map((x) => ({ month: x.month, dueDate: x.dueDate, days: Math.max(Math.floor((today - x.dueDate) / 86400000), 0), gstAmount: Math.round(x.gst), rentAmount: Math.round(x.amount) - Math.round(x.gst), amount: Math.round(x.amount) }))
      .sort((a, b) => a.dueDate - b.dueDate);
    if (!breakdown.length) continue;
    const amount = breakdown.reduce((t, x) => t + x.amount, 0);
    total += amount;
    const faces = (media.mediaDetails || []).filter((f) => num(f.status) === 1);
    const owners = media.landOwners || [];
    const modeOf = (o) => getRequiredModesShared(num(o.paymentCategory) || 1).map((m) => (m === "Cash" ? "Cash" : "Online"));
    const modes = new Set();
    owners.forEach((o) => modeOf(o).forEach((m) => modes.add(m)));
    rows.push({
      mediaId: id,
      siteName: faces.map((f) => f.mediaName).filter(Boolean).join(", "),
      siteCode: faces.map((f) => f.mediaCode).filter(Boolean).join(" / ") || media.siteCode || "",
      sites: faces.map((f) => ({ mediaName: f.mediaName, mediaCode: f.mediaCode, mediaType: f.mediaType, city: f.city, state: f.state, location: f.location, width: f.width, height: f.height, totalSqFt: f.totalSqFt })),
      landlords: owners.map((o) => ({
        name: o.name || "", landOwnerMasterId: o.landOwnerMasterId ? String(o.landOwnerMasterId) : "",
        splitType: num(o.typeShare) === 2 ? "amount" : "percentage",
        splitValue: num(o.typeShare) === 2 ? num(o.shareAmount) : num(o.sharePercentage),
        allocated: Math.round(num(o.shareAmount)),
        paymentMode: [...new Set(modeOf(o))].join(" + "),
      })),
      paymentModes: ["Online", "Cash"].filter((m) => modes.has(m)),
      paymentMode: ["Cash", "Online"].filter((m) => modes.has(m)).join(" + "),
      paymentFrequency: num(media.rentalPayment?.paymentFrequency) || null,
      paymentFrequencyLabel: payFreqLabel(media.rentalPayment),
      overdueBillDate: breakdown[0].dueDate,
      overdueDays: breakdown[0].days,
      overdueMonths: breakdown.length,
      amount,
      breakdown,
    });
  }
  rows.sort((a, b) => b.overdueDays - a.overdueDays || b.amount - a.amount);
  return { total, count: rows.length, rows };
}

module.exports = { parseFilters, applyGst, computeRental, computeDisbursement, computeLedgerMismatch, classifyMismatch, computeActivity, pendingRoleOf, finalApproverOf, approvalFlow, computeLedgerEntries, computeOverdueDetails, buildRentalRows, searchSortPage, ROLE_LABEL };
