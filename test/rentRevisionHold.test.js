// New Bill on a month that is on appraisal hold. Synthetic data, no database.
const test = require("node:test");
const assert = require("node:assert/strict");
const { buildRevisionPlan } = require("../utils/rentRevisionArrears");

const NOV = 2026 * 12 + 10;
const nov = new Date(Date.UTC(2026, 10, 5));
const site = (bill = {}, more = []) => ({
  rentalPayment: { totalRentalAmount: 120750 },
  landOwners: [{ _id: "o1", name: "Owner", shareAmount: 120750, onlineAmount: 120750, cashAmount: 0 }],
  rentalDue: [
    { _id: "b1", dueMonth: "November 2026", dueDate: nov, approvalStatus: 3, netPayable: 120750, baseAmount: 120750, appraisalHold: { hold: 1 }, ...bill },
    ...more,
  ],
});
const plan = (media, amount, all) =>
  buildRevisionPlan(media, nov, all ? 120750 + amount : 120750, all, { monthIncreases: new Map([[NOV, amount]]) });

test("held + CMD approved month: a new bill for that month only is allowed, held bill untouched", () => {
  const p = plan(site(), 1000, 0);
  assert.equal(p.heldMonth, null);
  assert.deepEqual(p.arrearsBills.map((b) => [b.dueMonth, b.arrearsAmount, b.onlineAmount]), [["November 2026", 1000, 1000]]);
  assert.deepEqual(p.billsUpdated, []);
});

test("single month request (fromMonthIncrease) is allowed too", () => {
  const p = buildRevisionPlan(site(), nov, 120750, 0, { fromMonthIncrease: 1000 });
  assert.equal(p.heldMonth, null);
  assert.equal(p.arrearsBills[0].arrearsAmount, 1000);
});

test("still blocked: next months' rent also changed", () => {
  const p = plan(site(), 1000, 1);
  assert.equal(p.heldMonth, "November 2026");
  assert.match(p.heldMessage, /release it first, or add the new bill without/);
});

// ── next months too, with the held appraisal amount (real approve + release code, Media stubbed) ──
const mongoose = require("mongoose");
const Media = require("../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema");
const { applyRevision } = require("../controllers/Admin/MediaOnboardingController/RentRevisionController");
const Hold = require("../controllers/Admin/MediaOnboardingController/AppraisalHoldController");
const id = () => new mongoose.Types.ObjectId();

const heldSite = () => {
  const [o1, o2, b1, b2] = [id(), id(), id(), id()];
  // 3 : 4 split → rounding differs by a rupee when scaled down and up again
  const own = (a, b) => [{ _id: o1, shareAmount: a, cashAmount: a, onlineAmount: 0 }, { _id: o2, shareAmount: b, cashAmount: b, onlineAmount: 0 }];
  return {
    _id: id(),
    rentalPayment: { totalRentalAmount: 120750, gstAmount: 0, netPayable: 120750 },
    landOwners: own(51751, 68999).map((o) => ({ ...o, paymentCategory: 1 })),
    appraisal: { applicable: 1, type: 1, percentage: 5, appraisalHold: 1, history: [{ appraisalDate: nov, type: 1, percentage: 5, previousRent: 120750, appraisalAmount: 6037, newRent: 126787 }] },
    rentalDue: [
      {
        _id: b1, dueMonth: "November 2026", dueDate: nov, approvalStatus: 3, netPayable: 120750, baseAmount: 120750, gstAmount: 0,
        appraisalHold: {
          hold: 1, siteReduced: true, appraisalAmount: 6037, rentWithAppraisal: 126787, rentWithoutAppraisal: 120750, heldAt: nov,
          amountsSnapshot: {
            before: { rentalPayment: { totalRentalAmount: 126787, gstAmount: 0, netPayable: 126787 }, landOwners: own(54337, 72450), entry: { netPayable: 126787, baseAmount: 126787, gstAmount: 0 } },
            after: { rentalPayment: { totalRentalAmount: 120750, gstAmount: 0, netPayable: 120750 }, landOwners: own(51751, 68999), entry: { netPayable: 120750, baseAmount: 120750, gstAmount: 0 } },
          },
        },
      },
      { _id: b2, dueMonth: "December 2026", dueDate: new Date(Date.UTC(2026, 11, 5)), approvalStatus: 1, netPayable: 120750, baseAmount: 120750, gstAmount: 0 },
    ],
  };
};
// applies $set (with array filters) and $push to the plain site
const applyUpdate = (doc, { $set = {}, $push = {} }, { arrayFilters = [] } = {}) => {
  const ids = Object.fromEntries(arrayFilters.map((f) => Object.entries(f)[0]).map(([k, v]) => [k.replace("._id", ""), String(v)]));
  const walk = (path) => {
    const parts = path.split(".");
    let cur = doc;
    parts.slice(0, -1).forEach((p) => {
      const m = p.match(/^\$\[(.+)\]$/);
      if (m) cur = cur.find((x) => String(x._id) === ids[m[1]]);
      else cur = cur[p] ??= {};
    });
    return [cur, parts.at(-1)];
  };
  Object.entries($set).forEach(([p, v]) => { const [o, k] = walk(p); o[k] = structuredClone(JSON.parse(JSON.stringify(v))); });
  Object.entries($push).forEach(([p, v]) => { const [o, k] = walk(p); (o[k] ??= []).push(...(v.$each || [v])); });
};
const withSite = async (media, fn) => {
  const real = { findById: Media.findById, updateOne: Media.updateOne };
  Media.findById = () => ({ select: () => ({ lean: async () => structuredClone(JSON.parse(JSON.stringify(media))) }) });
  Media.updateOne = async (_q, u, o) => applyUpdate(media, u, o);
  try { return await fn(); } finally { Object.assign(Media, real); }
};
const revision = () => ({
  _id: id(), billType: "BILL", revisionAction: "increase", fromMonth: "November 2026", fromDate: nov, applyToAllMonths: 1,
  newRent: 126787, increaseAmount: 6037, months: [{ month: "November 2026", amount: 6037 }], monthsDetail: [], reason: "",
});
const release = (media, billIdx, releaseAmount) => {
  const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  const body = { mediaId: String(media._id), rentalDueId: String(media.rentalDue[billIdx]._id), appraisalHold: 1, ...(releaseAmount === undefined ? {} : { releaseAmount }) };
  return Hold.setAppraisalHold({ user: { userType: 3, userName: "t" }, body, query: {} }, res).then(() => assert.equal(res.code, 200, JSON.stringify(res.body)));
};
const amountsOf = (m) => [m.rentalPayment.totalRentalAmount, m.landOwners.reduce((s, o) => s + o.cashAmount, 0), ...m.rentalDue.map((b) => b.netPayable)];

test("held appraisal amount for the next months too: allowed, later release does not add it twice", async () => {
  for (const [billIdx, amount, rent] of [[0, undefined, 126787], [1, undefined, 126787], [1, 6037, 126787], [1, 5000, 125750]]) {
    const media = heldSite();
    await withSite(media, async () => {
      const r = await applyRevision(revision(), structuredClone(JSON.parse(JSON.stringify(media))), "t");
      assert.deepEqual([r.arrearsBills.length, r.arrearsBills[0].arrearsAmount ?? r.arrearsBills[0].baseAmount], [1, 6037]);
      const [siteRent, owners, novBill, decBill] = amountsOf(media);
      assert.deepEqual([siteRent, novBill, decBill], [126787, 120750, 126787]);
      assert.ok(Math.abs(owners - 126787) <= 1);
      // December is mailed / shown at the new rent, November at the held one
      assert.equal(Hold.effectiveAppraisalHold(media, media.rentalDue[1]).rentWithoutAppraisal, 126787);
      assert.equal(Hold.effectiveAppraisalHold(media, media.rentalDue[0]).rentWithoutAppraisal, 120750);
      await release(media, billIdx, amount);
      const after = amountsOf(media);
      assert.deepEqual([after[0], after[2], after[3]], [rent, 120750, rent], `release on bill ${billIdx} with ${amount}`);
      assert.ok(Math.abs(after[1] - rent) <= 1, `owners ${after[1]}`);
      assert.equal(media.appraisal.appraisalHold, 0);
    });
  }
});

test("another amount for the next months is still blocked", () => {
  const p = buildRevisionPlan(heldSite(), nov, 125750, 1, { monthIncreases: new Map([[NOV, 6037]]) });
  assert.match(p.heldMessage, /held appraisal amount 6037/);
});

test("still blocked: held bill not CMD approved, or a decrease", () => {
  assert.equal(plan(site({ approvalStatus: 1 }), 1000, 0).heldMessage, "November 2026 is on appraisal hold — release it first");
  assert.equal(plan(site(), -1000, 0).heldMessage, "November 2026 is on appraisal hold — release it first");
});

test("no hold: nothing is blocked", () => {
  assert.equal(plan(site({ appraisalHold: { hold: 0 } }), 1000, 1).heldMonth, null);
});
