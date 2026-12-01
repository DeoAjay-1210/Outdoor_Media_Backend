const mongoose = require("mongoose");
const { successResponse, errorResponse } = require("../../../utils/response");
const Media = require("../../../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema"); // adjust path to wherever MediaSchema.js actually lives in your project
const OverDueHistory = require("../../../models/Admin/MediaOnboardingSchema/OverDueHistorySchema");
// ✅ NEW — rent revision arrears (paid via ledger-save, shown in ledger-list)
const RentRevision = require("../../../models/Admin/MediaOnboardingSchema/RentRevisionSchema");
const { findFromBaseDocs } = require("../../../utils/leanProjection"); // ✅ NEW (PERF) — reuse downloaded docs in ledger-list
const LedgerPaymentInfo = require("../../../utils/ledgerPaymentInfo"); // ✅ NEW — ledger row payment details + cmdApproval / paymentInfoStatus filters
const { applyArrearsPayment, arrearsBlock, decorateLedgerItem, decorateLedgerHistoryBlock, overallArrearsTotals, effectiveWithGst, newBillLabel, withSiteOwnerCategory } = require("../../../utils/rentRevisionArrears"); // ✅ CHANGED — + withSiteOwnerCategory
const escapeRegex = (str) => (str ? String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : "");
const {
  getRentForDueDate,
  ownerAsOfDate,
  landOwnersAsOfDate,
  
  mediaAsOfDate,
} = require("../../../utils/appraisalRent");

// "September 2026" -> Date(2026-09-01 UTC), used to price a row by its month
function dueMonthLabelToDate(label) {
  const parts = String(label || "").trim().split(/\s+/);
  if (parts.length < 2) return null;
  const monthIdx = MONTH_NAMES.findIndex(
    (m) => m.toLowerCase() === parts[0].toLowerCase(),
  );
  const year = Number(parts[1]);
  if (monthIdx === -1 || Number.isNaN(year)) return null;
  return new Date(Date.UTC(year, monthIdx, 1));
}

// Stored pendingMonths are only rebuilt on ledger save, so they can carry
// post-appraisal owner amounts for earlier months. Re-price on read.
function repricePendingMonths(media, pendingMonths) {
  return (pendingMonths || []).map((pm) => {
    const owners = landOwnersAsOfDate(media, pm.cycle || dueMonthLabelToDate(pm.month));
    return {
      ...pm,
      owners: (pm.owners || []).map((o) => {
        const live = owners.find((lo) => String(lo._id) === String(o.landOwnerId));
        if (!live) return o;
        const pc = Number(live.paymentCategory || o.paymentCategory || 1);
        const repriced = { ...o };
        if (o.cashAmount !== undefined) {
          repriced.cashAmount = Number(pc === 3 ? live.cashAmount || 0 : live.shareAmount || 0);
        }
        if (o.onlineAmount !== undefined) {
          repriced.onlineAmount = Number(pc === 3 ? live.onlineAmount || 0 : live.shareAmount || 0);
        }
        return repriced;
      }),
    };
  });
}
const IST_OFFSET_MS = 330 * 60000; // 5h30m

const nowIST = () => new Date(Date.now() + IST_OFFSET_MS);

/**
 * ✅ NEW — Combines a provided date string with the current time
 * to ensure timestamps are preserved even when a backdated date is given.
 */
const combineDateWithCurrentTime = (dateInput) => {
  const now = nowIST();
  if (!dateInput) return now;
  const d = new Date(dateInput);
  if (!isNaN(d.getTime())) {
    d.setUTCHours(now.getUTCHours(), now.getUTCMinutes(), now.getUTCSeconds(), now.getUTCMilliseconds()); // ✅ FIXED — UTC fields: nowIST() is already +5:30, local setHours shifted late-evening entries to the previous day
  }
  return d;
};
const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

function getYearAndMonthName(date) {
  const d = new Date(date);
  return {
    year: String(d.getFullYear()),
    month: MONTH_NAMES[d.getMonth()],
  };
}
function getCurrentCycle(nextBillingDate) {
  if (!nextBillingDate) return null;
  const d = new Date(nextBillingDate);
  if (Number.isNaN(d.getTime())) return null;
  d.setHours(0, 0, 0, 0);
  return d;
}

function formatDate(date) {
  if (!date) return "";
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
  });
}
function advanceRentalPaymentOnOwnerApproval(media) {
  const currentNextBillingDate = media.rentalPayment?.nextBillingDate;
  const frequency = media.rentalPayment?.paymentFrequency;
  const monthsToAdd = FREQUENCY_MONTHS_MAP[frequency] || 1;

  const baseDate = currentNextBillingDate
    ? new Date(currentNextBillingDate)
    : new Date();

  media.rentalPayment.lastBillPaidDate = baseDate;
  media.rentalPayment.nextBillingDate = addMonths(baseDate, monthsToAdd);

  // reset live agreement verification flags for the new cycle
  media.agreementDocVerified = { staff: false, teamLead: false, owner: false };
  media.markModified("agreementDocVerified");

  if (Array.isArray(media.ledger) && media.ledger.length > 0) {
    media.ledger = [];
    media.markModified("ledger");
  }
  if (Array.isArray(media.withGst1Ledger) && media.withGst1Ledger.length > 0) {
    media.withGst1Ledger = [];
    media.markModified("withGst1Ledger");
  }
}

function recomputePendingMonths(media) {
  const mediaObj = media.toObject ? media.toObject() : media;

  const referenceDateRaw =
    mediaObj.rentalPayment?.lastBillPaidDate ||
    mediaObj.rentalPayment?.nextBillingDate ||
    null;

  if (!referenceDateRaw) {
    media.pendingMonths = [];
    media.markModified("pendingMonths");
    return;
  }

  const refDate = new Date(referenceDateRaw);
  const referenceYear = refDate.getUTCFullYear();
  const referenceMonthIndex = refDate.getUTCMonth();

  const savedLedgerMonthKeys = new Set();
  (mediaObj.ledgerHistory || []).forEach((yearBucket) => {
    (yearBucket.months || []).forEach((monthBucket) => {
      const monthIdx = MONTH_NAMES.findIndex(
        (m) => m.toLowerCase() === monthBucket.month.toLowerCase(),
      );
      const entries = monthBucket.entries || [];
      // ✅ IMPROVED — look for any rent entry (not a GST-only record)
      const rentEntries = entries.filter((e) => e.isUtrEntry !== true && e.paymentMode);

      const allOwnersComplete =
        (mediaObj.landOwners || []).length > 0 &&
        (mediaObj.landOwners || []).every((owner) => {
          const ownerEntries = rentEntries.filter(
            (e) => String(e.landOwnerId) === String(owner._id),
          );
          const hasCash = ownerEntries.some((e) => e.paymentMode === "Cash");
          const hasOnline = ownerEntries.some(
            (e) => e.paymentMode === "Online",
          );
          const paymentCategory = paidCategoryForCycle(ownerEntries, owner) ?? Number(owner.paymentCategory || 1); // ✅ NEW — fully paid month keeps its paid mode(s)
          if (paymentCategory === 1) return hasCash;
          if (paymentCategory === 2) return hasOnline;
          if (paymentCategory === 3) return hasCash && hasOnline;
          return hasCash || hasOnline;
        });

      if (allOwnersComplete) {
        savedLedgerMonthKeys.add(`${yearBucket.year}-${monthIdx}`);
      }
    });
  });

  const neededMonthKeys = new Set();
  if (Array.isArray(mediaObj.rentalDue)) {
    mediaObj.rentalDue.forEach((due) => {
      if (!due.dueDate) return;
      const d = new Date(due.dueDate);
      if (isNaN(d.getTime())) return;
      neededMonthKeys.add(`${d.getUTCFullYear()}-${d.getUTCMonth()}`);
    });
  }
  if (mediaObj.rentalPayment?.lastBillPaidDate) {
    const d = new Date(mediaObj.rentalPayment.lastBillPaidDate);
    if (!isNaN(d.getTime())) {
      neededMonthKeys.add(`${d.getUTCFullYear()}-${d.getUTCMonth()}`);
    }
  }
  (mediaObj.ledgerHistory || []).forEach((yearBucket) => {
    (yearBucket.months || []).forEach((monthBucket) => {
      const monthIdx = MONTH_NAMES.findIndex(
        (m) => m.toLowerCase() === monthBucket.month.toLowerCase(),
      );
      neededMonthKeys.add(`${yearBucket.year}-${monthIdx}`);
    });
  });

  const pendingKeys = [];
  for (const key of neededMonthKeys) {
    const [yrStr, monthIdxStr] = key.split("-");
    const yr = Number(yrStr);
    const monthIdx = Number(monthIdxStr);
    // ✅ MUST be <= here, not
    const isUpToAndIncludingReference =
      yr < referenceYear ||
      (yr === referenceYear && monthIdx <= referenceMonthIndex);
    if (isUpToAndIncludingReference && !savedLedgerMonthKeys.has(key)) {
      pendingKeys.push({ yr, monthIdx });
    }
  }
  pendingKeys.sort((a, b) => a.yr - b.yr || a.monthIdx - b.monthIdx);

  const pendingMonths = [];

  pendingKeys.forEach((pendingMonth) => {
    const targetYear = String(pendingMonth.yr);
    const targetMonthName = MONTH_NAMES[pendingMonth.monthIdx];
    const targetMonthLabel = `${targetMonthName} ${pendingMonth.yr}`;
    const pendingCycleDate = new Date(
      Date.UTC(pendingMonth.yr, pendingMonth.monthIdx, 1),
    );

    const yearBucket = (mediaObj.ledgerHistory || []).find(
      (y) => String(y.year).trim() === targetYear,
    );
    const monthBucket = yearBucket?.months.find(
      (m) => m.month.toLowerCase() === targetMonthName.toLowerCase(),
    );
    const monthEntries = monthBucket?.entries || [];
    const gst2Entries = monthEntries.filter((e) => e.withGst === 2);

    const owners = [];

    // ✅ FIXED — owner amounts as of this month (pre-appraisal months keep old rent)
    landOwnersAsOfDate(mediaObj, pendingCycleDate).forEach((owner) => {
      const paymentCategory = Number(owner.paymentCategory || 1);
      const ownerEntries = gst2Entries.filter(
        (e) => String(e.landOwnerId) === String(owner._id),
      );
      const cashEntry = ownerEntries.some((e) => e.paymentMode === "Cash");
      const onlineEntry = ownerEntries.some((e) => e.paymentMode === "Online");
      const ownerCashAmount =
        paymentCategory === 3
          ? Number(owner.cashAmount || 0)
          : Number(owner.shareAmount || 0);
      const ownerOnlineAmount =
        paymentCategory === 3
          ? Number(owner.onlineAmount || 0)
          : Number(owner.shareAmount || 0);
      if (paymentCategory === 1) {
        if (!cashEntry) {
          owners.push({
            landOwnerId: owner._id,
            landOwnerName: owner.name,
            paymentCategory,
            paymentMode: "Cash",
            cashAmount: ownerCashAmount,
            cashEntry,
            pendingType: "cashPending",
          });
        }
      } else if (paymentCategory === 2) {
        if (!onlineEntry) {
          owners.push({
            landOwnerId: owner._id,
            landOwnerName: owner.name,
            paymentCategory,
            paymentMode: "Online",
            onlineAmount: ownerOnlineAmount,
            onlineEntry,
            pendingType: "onlinePending",
          });
        }
      } else if (paymentCategory === 3) {
        if (!cashEntry) {
          owners.push({
            landOwnerId: owner._id,
            landOwnerName: owner.name,
            paymentCategory,
            paymentMode: "Cash",
            cashAmount: ownerCashAmount,
            cashEntry,
            pendingType: "cashPending",
          });
        }
        if (!onlineEntry) {
          owners.push({
            landOwnerId: owner._id,
            landOwnerName: owner.name,
            paymentCategory,
            paymentMode: "Online",
            onlineAmount: ownerOnlineAmount,
            onlineEntry,
            pendingType: "onlinePending",
          });
        }
      }
    });

    if (owners.length > 0) {
      pendingMonths.push({
        month: targetMonthLabel,
        cycle: pendingCycleDate,
        owners,
      });
    }
  });

  media.pendingMonths = pendingMonths;
  media.markModified("pendingMonths");
}

function parseMonthYearParam(monthYearStr) {
  if (!monthYearStr) return null;
  const match = /^(0[1-9]|1[0-2])-([0-9]{4})$/.exec(monthYearStr);
  if (!match) return null;
  return { month: Number(match[1]), year: Number(match[2]) };
}

/** "August 2026" -> { monthIdx, year } | null */
function parseDueMonthLabel(label) {
  if (!label) return null;
  const parts = String(label).trim().split(/\s+/);
  if (parts.length < 2) return null;
  const monthIdx = MONTH_NAMES.findIndex(
    (m) => m.toLowerCase() === parts[0].toLowerCase(),
  );
  const year = Number(parts[1]);
  if (monthIdx === -1 || Number.isNaN(year)) return null;
  return { monthIdx, year };
}


function getCurrentBillDate(media, requestedMonthYear) {
  let targetMonth, targetYear;
  if (requestedMonthYear) {
    targetMonth = requestedMonthYear.month - 1;
    targetYear = requestedMonthYear.year;
  } else {
    const now = nowIST();
    targetMonth = now.getUTCMonth();
    targetYear = now.getUTCFullYear();
  }

  // ✅ FIXED — currentBillDate should only show if a cycle falls in the target month.
  // 1. Check for a matching entry in rentalDue (representing that month's bill)
  const label = `${MONTH_NAMES[targetMonth]} ${targetYear}`;
  const matchedDue = (media.rentalDue || []).find(
    (due) =>
      String(due.dueMonth).trim().toLowerCase() === label.toLowerCase(),
  );
  if (matchedDue) return matchedDue.dueDate;

  // 2. Fallback: check if the next scheduled billing date falls in this month
  const nb = media.rentalPayment?.nextBillingDate;
  if (nb) {
    const dnb = new Date(nb);
    if (dnb.getUTCMonth() === targetMonth && dnb.getUTCFullYear() === targetYear) {
      return nb;
    }
  }

  return "";
}
/** Sum of unpaid rows in rentalPayment.gstOutstandingHistory (pre-onboarding legacy GST debt) */
function sumUnpaidGstOutstanding(media) {
  return (media.rentalPayment?.gstOutstandingHistory || []).reduce(
    (sum, row) => {
      if (row.isPaid) return sum;
      return sum + Number(row.gstOutStandingAmount || 0);
    },
    0,
  );
}

/** Sum of unpaid rows in rentalPayment.rentalOutstandingHistory (pre-onboarding legacy rent debt) */
function sumUnpaidRentalOutstanding(media) {
  const owners = media.landOwners || [];
  return (media.rentalPayment?.rentalOutstandingHistory || []).reduce(
    (sum, row) => {
      if (row.isPaid) return sum;
      let amt = Number(row.baseRentOutstandingAmount || 0);

      // Removed TDS deduction here per user request to include TDS in the total amount.

      return sum + amt;
    },
    0,
  );
}

function getCurrentBaseRent(media) {
  // ✅ FIXED — was zeroing out currentBaseRent the moment ANY single
  // Cash/Online entry existed, even if the owner's other required mode
  // (paymentCategory:3 needs BOTH) was still unpaid. Now checks
  // per-owner, per-required-mode completeness — same rule already used
  // by recomputePendingMonths/List API's isFullyPaid logic — and sums
  // only the genuinely remaining unpaid amount.
  const liveLedger = media.ledger || [];
  const owners = media.landOwners || [];

  if (owners.length === 0) {
    const netPayable = Number(media.rentalPayment?.totalRentalAmount || 0);
    const anyPaidThisCycle = liveLedger.some((e) => e.status === 1);
    return anyPaidThisCycle ? 0 : netPayable;
  }

  const getRequiredModes = (paymentCategory) => {
    if (paymentCategory === 1) return ["Cash"];
    if (paymentCategory === 2) return ["Online"];
    if (paymentCategory === 3) return ["Cash", "Online"];
    return ["Cash"];
  };

  let remainingDue = 0;
  owners.forEach((owner) => {
    const paymentCategory = Number(owner.paymentCategory || 1);
    const requiredModes = getRequiredModes(paymentCategory);

    requiredModes.forEach((mode) => {
      const isPaid = liveLedger.some(
        (e) =>
          e.status === 1 &&
          String(e.landOwnerId) === String(owner._id) &&
          e.paymentMode === mode,
      );
      if (isPaid) return;

      const modeAmount =
        mode === "Cash"
          ? Number(owner.cashAmount || owner.shareAmount || 0)
          : Number(owner.onlineAmount || owner.shareAmount || 0);
      remainingDue += modeAmount;
    });
  });

  return remainingDue;
}

/**
 * TotalOutstandingAmount = CurrentBaseRent + CurrentGSTDue
 *                         + PreviousBaseRentDue + PreviousGSTDue
 * where Previous* = (post-onboarding unpaid past cycles) + (pre-onboarding
 * legacy outstanding snapshot).
 */
function getLiveKeyForOutstanding(media, requestedMonthYear) {
  if (requestedMonthYear) {
    return `${requestedMonthYear.year}-${requestedMonthYear.month - 1}`;
  }
  const liveCycleDate = media.rentalPayment?.nextBillingDate;
  if (!liveCycleDate) return null;
  const liveDate = new Date(liveCycleDate);
  return `${liveDate.getUTCFullYear()}-${liveDate.getUTCMonth()}`;
}

function sumUnpaidPastCycleGst(media, requestedMonthYear) {
  const liveKey = getLiveKeyForOutstanding(media, requestedMonthYear);
  if (!liveKey) return 0;

  return (media.gstBalanceHistory || []).reduce((sum, row) => {
    // ✅ CHANGED — an entry is considered paid if isPaid is true OR it has a real UTR.
    const isPaid = row.isPaid || (row.utrNumber && row.utrNumber.trim() !== "");
    if (isPaid) return sum;

    const parsed = parseDueMonthLabel(row.dueMonth);
    if (!parsed) return sum;
    const rowKey = `${parsed.year}-${parsed.monthIdx}`;
    if (rowKey === liveKey) return sum; // this is the CURRENT (requested) month, not past
    // ✅ also guard: only count rows strictly BEFORE the requested month as "previous"
    const [liveYr, liveMonthIdx] = liveKey.split("-").map(Number);
    const isBeforeLive =
      parsed.year < liveYr ||
      (parsed.year === liveYr && parsed.monthIdx < liveMonthIdx);
    if (!isBeforeLive) return sum; // future rows relative to requested month — ignore
    return sum + Number(row.gstAmount || 0);
  }, 0);
}

function getCurrentGstDue(media, requestedMonthYear) {
  const liveKey = getLiveKeyForOutstanding(media, requestedMonthYear);
  if (!liveKey) return 0;

  return (media.gstBalanceHistory || []).reduce((sum, row) => {
    if (row.isPaid) return sum;
    const parsed = parseDueMonthLabel(row.dueMonth);
    if (!parsed) return sum;
    const rowKey = `${parsed.year}-${parsed.monthIdx}`;
    if (rowKey !== liveKey) return sum;
    return sum + Number(row.gstAmount || 0);
  }, 0);
}

function sumUnpaidPastCycleRent(media, requestedMonthYear) {
  const liveKey = getLiveKeyForOutstanding(media, requestedMonthYear);
  if (!liveKey) return 0;
  const [liveYr, liveMonthIdx] = liveKey.split("-").map(Number);

  const pendingMonths = Array.isArray(media.pendingMonths)
    ? repricePendingMonths(media, media.pendingMonths)
    : [];

  return pendingMonths.reduce((sum, pm) => {
    const parts = String(pm.month || "")
      .trim()
      .split(/\s+/);
    const monthIdx = MONTH_NAMES.findIndex(
      (m) => m.toLowerCase() === parts[0]?.toLowerCase(),
    );
    const yr = Number(parts[1]);
    if (monthIdx === -1 || Number.isNaN(yr)) return sum;

    const isBeforeLive =
      yr < liveYr || (yr === liveYr && monthIdx < liveMonthIdx);
    if (!isBeforeLive) return sum;

    (pm.owners || []).forEach((o) => {
      if (o.pendingType === "cashPending") sum += Number(o.cashAmount || 0);
      else if (o.pendingType === "onlinePending")
        sum += Number(o.onlineAmount || 0);
    });
    return sum;
  }, 0);
}

function computeOutstandingSummary(media, requestedMonthYear) {
  if (!media.mediaDetails?.some(d => d.status === 1)) {
    return {
      currentBaseRent: 0,
      currentGSTDue: 0,
      previousBaseRentDue: 0,
      previousGSTDue: 0,
      fectureBaseReant: 0,
      fectureGstDue: 0,
      totalOutstandingAmount: 0,
    };
  }
  const rentResult = getUnpaidRentForCycle(media, requestedMonthYear);
  const gstResult = getGstDueForCycles(media, requestedMonthYear);

  const currentBaseRent = rentResult.currentBaseRent;
  const currentGSTDue = gstResult.currentGSTDue;
  const previousBaseRentDue = rentResult.previousBaseRentDue + sumUnpaidRentalOutstanding(media);
  const previousGSTDue = gstResult.previousGSTDue + sumUnpaidGstOutstanding(media);

  // ✅ NEW — Future (fecture) dues: unpaid items past the current requested cycle
  // Only calculate future dues if the site is not currently outstanding (current or previous)
  // This satisfies the rule: "don't current month cannot taken only fecture amount will be added"
  let fectureBaseReant = 0;
  let fectureGstDue = 0;

  const totalOutstandingForCheck = currentBaseRent + currentGSTDue + previousBaseRentDue + previousGSTDue;

  if (totalOutstandingForCheck === 0) {
    const liveKey = getLiveKeyForOutstanding(media, requestedMonthYear);
    if (liveKey) {
      const [liveYr, liveMonthIdx] = liveKey.split("-").map(Number);

      // 1) Future GST from gstBalanceHistory
      fectureGstDue = (media.gstBalanceHistory || []).reduce((sum, row) => {
        if (row.isPaid) return sum;
        const parsed = parseDueMonthLabel(row.dueMonth);
        if (!parsed) return sum;
        const isFuture = parsed.year > liveYr || (parsed.year === liveYr && parsed.monthIdx > liveMonthIdx);
        if (!isFuture) return sum;
        return sum + Number(row.gstAmount || 0);
      }, 0);

      // 2) Future Rent from rentalDue
      fectureBaseReant = (media.rentalDue || []).reduce((sum, due) => {
        const parsed = parseDueMonthLabel(due.dueMonth);
        if (!parsed) return sum;
        const isFuture = parsed.year > liveYr || (parsed.year === liveYr && parsed.monthIdx > liveMonthIdx);
        if (!isFuture) return sum;

        const isPaid = (media.ledger || []).some(e => e.status === 1 && (String(e.rentalDueId) === String(due._id) || e.dueMonth === due.dueMonth));
        if (isPaid) return sum;

        return sum + Number(due.netPayable || 0);
      }, 0);

      // 3) Fallback for nextBillingDate if it's future and not represented in the arrays above
      const nextBillingDate = media.rentalPayment?.nextBillingDate;
      if (nextBillingDate) {
        const nextD = new Date(nextBillingDate);
        const nextYr = nextD.getUTCFullYear();
        const nextMonthIdx = nextD.getUTCMonth();
        if (nextYr > liveYr || (nextYr === liveYr && nextMonthIdx > liveMonthIdx)) {
          const nextMonthLabel = `${MONTH_NAMES[nextMonthIdx]} ${nextYr}`;

          // Check if already counted in rent loop
          const inRentalDue = (media.rentalDue || []).some((d) => d.dueMonth === nextMonthLabel);
          if (!inRentalDue) {
            const isPaid = (media.ledger || []).some((e) => e.status === 1 && (e.dueMonth === nextMonthLabel || e.month === nextMonthLabel));
            if (!isPaid) {
              fectureBaseReant += Number(media.rentalPayment?.totalRentalAmount || 0);
            }
          }

          // Check if already counted in GST loop
          const inGstHistory = (media.gstBalanceHistory || []).some((g) => g.dueMonth === nextMonthLabel);
          if (!inGstHistory) {
            const isGstPaid = (media.gstBalanceHistory || []).some((g) => g.dueMonth === nextMonthLabel && g.isPaid);
            if (!isGstPaid) {
              fectureGstDue += resolveExpectedGstForCycle(media);
            }
          }
        }
      }
    }
  }

  return {
    currentBaseRent,
    currentGSTDue,
    previousBaseRentDue,
    previousGSTDue,
    fectureBaseReant,
    fectureGstDue,
    totalOutstandingAmount:
      Math.round(currentBaseRent + currentGSTDue + previousBaseRentDue + previousGSTDue),
  };
}


function splitAmountForOwner(owner, totalAmount) {
  const cashAmount = Number(owner?.cashAmount || 0);
  const onlineAmount = Number(owner?.onlineAmount || 0);
  if (cashAmount > 0 || onlineAmount > 0) {
    return { cash: cashAmount, online: onlineAmount };
  }
  const half = Math.floor((totalAmount / 2) * 100) / 100;
  return { cash: half, online: totalAmount - half };
}
function getCycleMonthsForFrequency(paymentFrequency, customPaymentFrequency) {
  switch (Number(paymentFrequency)) {
    case 1: return 1;   // Monthly
    case 2: return 3;   // Quarterly
    case 3: return 6;   // Half-Yearly
    case 4: return 12;  // Yearly
    case 5: return 24;  // 2 Year
    case 6: return Number(customPaymentFrequency) || 1; // Custom
    default: return 1;
  }
}

function addMonthsUTC(date, months) {
  const d = new Date(date);
  const originalDay = d.getUTCDate();
  d.setUTCMonth(d.getUTCMonth() + months);
  // Handle month-end overflow (e.g., Jan 31 + 1 month -> March 3)
  if (d.getUTCDate() !== originalDay) {
    d.setUTCDate(0);
  }
  return d;
}
function getAllDueCycles(media, requestedMonthYear) {
  // ✅ CHANGED — anchor is now billingStartDate (immutable, set once at
  // onboarding, never touched by any approval/advance flow) instead of
  // lastBillPaidDate (which other code silently advances, breaking
  // cycle-walking for any media that already got advanced without a
  // genuine payment). Falls back to lastBillPaidDate only for OLD media
  // documents that haven't been backfilled with billingStartDate yet.
  const billingStartDate = media.rentalPayment?.billingStartDate;
  const lastBillPaidDate = media.rentalPayment?.lastBillPaidDate;
  const anchorRaw = billingStartDate || lastBillPaidDate;
  if (!anchorRaw) return [];

  const cycles = [];
  const cycleMonths = getCycleMonthsForFrequency(
    media.rentalPayment?.paymentFrequency,
    media.rentalPayment?.customPaymentFrequency,
  );

  const referenceDate = requestedMonthYear
    ? new Date(
        Date.UTC(requestedMonthYear.year, requestedMonthYear.month - 1, 1),
      )
    : new Date();

  const anchorDateObj = new Date(anchorRaw);
  let monthOffset = cycleMonths;

  let guard = 0;
  while (guard < 240) {
    // ✅ FIXED — use monthOffset from anchorDateObj to preserve the day
    // (e.g. 14th) across iterations and handle month-end transitions
    // correctly (Jan 31 -> Feb 28 -> Mar 31).
    const cursor = addMonthsUTC(anchorDateObj, monthOffset);

    const cursorIsPastReference =
      cursor.getUTCFullYear() > referenceDate.getUTCFullYear() ||
      (cursor.getUTCFullYear() === referenceDate.getUTCFullYear() &&
        cursor.getUTCMonth() > referenceDate.getUTCMonth());
    if (cursorIsPastReference) break;

    cycles.push(new Date(cursor));

    const cursorKey = `${cursor.getUTCFullYear()}-${cursor.getUTCMonth()}`;
    const refKey = `${referenceDate.getUTCFullYear()}-${referenceDate.getUTCMonth()}`;
    if (cursorKey === refKey) break;

    monthOffset += cycleMonths;
    guard++;
  }

  // ✅ NEW — Ensure existing rentalDue records for past months are always
  // included in the cycle list, even if the billing anchor was advanced
  // or shifted. This prevents history from "disappearing" when a site
  // configuration is updated (e.g. July doesn't vanish just because August's
  // start date was edited).
  if (Array.isArray(media.rentalDue)) {
    media.rentalDue.forEach((due) => {
      if (!due.dueDate) return;
      const dDate = new Date(due.dueDate);
      if (Number.isNaN(dDate.getTime())) return;

      const isBeforeOrInRequested =
        dDate.getUTCFullYear() < referenceDate.getUTCFullYear() ||
        (dDate.getUTCFullYear() === referenceDate.getUTCFullYear() &&
          dDate.getUTCMonth() <= referenceDate.getUTCMonth());

      if (isBeforeOrInRequested) {
        const alreadyIn = cycles.some(
          (c) =>
            c.getUTCFullYear() === dDate.getUTCFullYear() &&
            c.getUTCMonth() === dDate.getUTCMonth(),
        );
        if (!alreadyIn) {
          cycles.push(new Date(dDate));
        }
      }
    });
  }

  cycles.sort((a, b) => a - b);
  return cycles;
}
const MONTH_NAMES_FOR_CYCLES = MONTH_NAMES;

function getRequiredModesShared(paymentCategory) {
  if (paymentCategory === 1) return ["Cash"];
  if (paymentCategory === 2) return ["Online"];
  if (paymentCategory === 3) return ["Cash", "Online"];
  return ["Cash"];
}

function isOwnerModePaidForCycle(media, owner, mode, cycleDate) {
  // ✅ FIXED — Shift to IST before extracting month/year to match cycle-label strings
  const istCycle = new Date(cycleDate.getTime() + IST_OFFSET_MS);
  const cycleMonthName = MONTH_NAMES[istCycle.getUTCMonth()];
  const cycleYear = String(istCycle.getUTCFullYear());
  const cycleMonthLabel = `${cycleMonthName} ${cycleYear}`;

  const ownerIdStr = String(owner._id || "");
  const ownerMasterIdStr = owner.landOwnerMasterId ? String(owner.landOwnerMasterId) : null;

  const matchesOwner = (id) => {
    const s = String(id || "");
    return s === ownerIdStr || (ownerMasterIdStr && s === ownerMasterIdStr);
  };

  // 1) Check active/pending Ledger entries (recently paid but not yet archived)
  if (Array.isArray(media.ledger)) {
    const inLedger = media.ledger.some(
      (e) =>
        e.status === 1 &&
        !e.isVirtual && // ✅ Revenue must come from real payment records
        matchesOwner(e.landOwnerId) &&
        e.paymentMode === mode &&
        (String(e.dueMonth || e.month || "").trim().toLowerCase() === cycleMonthLabel.toLowerCase())
    );
    if (inLedger) return true;
  }

  // 2) Check Ledger History (Archived payments)
  const yearBucket = (media.ledgerHistory || []).find((y) => String(y.year) === cycleYear);
  const monthBucket = yearBucket?.months?.find(
    (m) => m.month.toLowerCase() === cycleMonthName.toLowerCase(),
  );
  if (monthBucket) {
    const inHistory = (monthBucket.entries || []).some(
      (e) =>
        e.isUtrEntry !== true &&
        e.paymentMode === mode &&
        matchesOwner(e.landOwnerId)
    );
    if (inHistory) return true;
  }

  return false;
}
function isGstPaidForCycle(media, owner, cycleMonthLabel) {
  const history = media.gstBalanceHistory || [];
  const ownerIdStr = String(owner._id || "");
  const ownerMasterIdStr = owner.landOwnerMasterId ? String(owner.landOwnerMasterId) : null;

  const matchesOwner = (id) => {
    const s = String(id || "");
    return s === ownerIdStr || (ownerMasterIdStr && s === ownerMasterIdStr);
  };

  const rows = history.filter(
    (row) =>
      row.dueMonth === cycleMonthLabel &&
      (matchesOwner(row.ownerId) || matchesOwner(row.landOwnerId))
  );

  if (rows.length === 0) return false;

  return rows.every((row) => row.isPaid || (row.utrNumber && row.utrNumber.trim() !== ""));
}
function getUnpaidRentForCycle(media, requestedMonthYear) {
  const owners = media.landOwners || [];
  const cycles = getAllDueCycles(media, requestedMonthYear);
  if (cycles.length === 0) {
    return { currentBaseRent: 0, previousBaseRentDue: 0 };
  }

  const liveCycleKey = `${cycles[cycles.length - 1].getUTCFullYear()}-${cycles[cycles.length - 1].getUTCMonth()}`;

  let currentBaseRent = 0;
  let previousBaseRentDue = 0;

  cycles.forEach((cycleDate) => {
    const cycleKey = `${cycleDate.getUTCFullYear()}-${cycleDate.getUTCMonth()}`;
    const isLiveCycle = cycleKey === liveCycleKey;
    // ✅ FIXED — rent/owner/GST amounts as of this cycle (appraisal-aware)
    const cycleMedia = mediaAsOfDate(media, cycleDate);
    const cycleOwners = cycleMedia.landOwners || [];

    let cycleUnpaid = 0;
    if (owners.length === 0) {
      cycleUnpaid = isLiveCycle ? Number(cycleMedia.rentalPayment?.totalRentalAmount || 0) : 0;
    } else {
      const cycleMonthLabel = `${MONTH_NAMES_FOR_CYCLES[cycleDate.getUTCMonth()]} ${cycleDate.getUTCFullYear()}`;
      // ✅ FIXED — pick best match (Approved wins) to avoid miscounting duplicates
      const matchedDue = (media.rentalDue || [])
        .filter((d) => d.dueMonth === cycleMonthLabel)
        .sort((a, b) => {
          const sA = Number(a.approvalStatus || 0);
          const sB = Number(b.approvalStatus || 0);
          if (sA === 3 && sB !== 3) return -1;
          if (sB === 3 && sA !== 3) return 1;
          return new Date(b.updatedAt) - new Date(a.updatedAt);
        })[0];

      const effectiveWithGst = matchedDue?.withGst ?? (resolveExpectedGstForCycle(cycleMedia) > 0 ? 1 : 0);
      const isDirectGst = Number(effectiveWithGst) === 2;

      cycleOwners.forEach((owner) => {
        owner = paidOwnerOfCycle(media, owner, cycleDate); // ✅ NEW — fully paid month keeps its paid mode(s) + amounts
        const paymentCategory = Number(owner.paymentCategory || 1);
        getRequiredModesShared(paymentCategory).forEach((mode) => {
          const isPaid = isOwnerModePaidForCycle(media, owner, mode, cycleDate);
          if (isPaid) return;

          let modeAmount =
            mode === "Cash"
              ? Number(owner.cashAmount || owner.shareAmount || 0)
              : Number(owner.onlineAmount || owner.shareAmount || 0);

          if (isDirectGst) {
            let gstFlag = Number(media.gstApplicableFlag || 0);
            if (gstFlag === 0) {
              const siteGst = Number(media.rentalPayment?.gstApplicable) === 1;
              const ownerGstAny = owners.some(
                (o) => Number(o.gstApplicable) === 1,
              );
              if (ownerGstAny) gstFlag = 2;
              else if (siteGst) gstFlag = 1;
            }
            let ownerGst = 0;
            const expectedGstPerCycle = resolveExpectedGstForCycle(cycleMedia);
            if (gstFlag === 1) {
              ownerGst = expectedGstPerCycle / (owners.length || 1);
            } else {
              ownerGst = Number(owner.gstAmount || 0);
              if (ownerGst <= 0 && owners.length > 0) {
                ownerGst = expectedGstPerCycle / owners.length;
              }
            }
            if (paymentCategory !== 3 || mode === "Online") {
              modeAmount += ownerGst;
            }
          }

          cycleUnpaid += modeAmount;
        });
      });
    }

    if (isLiveCycle) currentBaseRent += cycleUnpaid;
    else previousBaseRentDue += cycleUnpaid;
  });

  return { currentBaseRent, previousBaseRentDue };
}

function resolveExpectedGstForCycle(media) {
  const envGstPct = parseFloat(process.env.GST_PERCENTAGE || "18");
  const rentalGstApplicable = Number(media.rentalPayment?.gstApplicable) === 1;
  const rentalGstAmount = Number(media.rentalPayment?.gstAmount || 0);

  if (rentalGstApplicable) {
    if (rentalGstAmount > 0) return rentalGstAmount;
    // ✅ NEW — Calculate if flag is on but amount is 0 (First time case)
    const totalRental = Number(media.rentalPayment?.totalRentalAmount || 0);
    if (totalRental > 0) return Math.floor((totalRental * envGstPct) / 100);
  }

  // Fallback to owner level
  const ownerGstTotal = (media.landOwners || [])
    .filter((o) => Number(o.gstApplicable) === 1)
    .reduce((sum, o) => {
      let oAmt = Number(o.gstAmount || 0);
      if (oAmt <= 0) {
        const pc = Number(o.paymentCategory || 1);
        let base = 0;
        if (pc === 2) base = Number(o.shareAmount || 0);
        else if (pc === 3) base = Number(o.onlineAmount || 0);
        oAmt = Math.floor((base * envGstPct) / 100);
      }
      return sum + oAmt;
    }, 0);

  if (ownerGstTotal > 0) return ownerGstTotal;

  // Check rentalDue entries for any explicit gstAmount > 0 or withGst / gstApplicableFlag in [1, 2]
  if (Array.isArray(media.rentalDue)) {
    const dueWithGst = media.rentalDue.find(
      (d) => Number(d.gstAmount || 0) > 0 || [1, 2].includes(Number(d.withGst || 0)) || [1, 2].includes(Number(d.gstApplicableFlag || 0))
    );
    if (dueWithGst) {
      const explicitAmt = Number(dueWithGst.gstAmount || 0);
      if (explicitAmt > 0) return explicitAmt;
      if (rentalGstAmount > 0) return rentalGstAmount;
      const totalRental = Number(media.rentalPayment?.totalRentalAmount || 0);
      if (totalRental > 0) return Math.floor((totalRental * envGstPct) / 100);
    }
  }

  // Final check: site-level discovery from siteGstFlag or pastgstApplicableFlag
  const siteGstFlag = Number(media.gstApplicableFlag || 0);
  const pastGstFlag = Number(media.pastgstApplicableFlag || 0);
  if ([1, 2].includes(siteGstFlag) || [1, 2].includes(pastGstFlag)) {
     if (rentalGstAmount > 0) return rentalGstAmount;
     const allOwnerGstSum = (media.landOwners || []).reduce((sum, o) => sum + Number(o.gstAmount || 0), 0);
     if (allOwnerGstSum > 0) return allOwnerGstSum;
     const totalRental = Number(media.rentalPayment?.totalRentalAmount || 0);
     if (totalRental > 0) return Math.floor((totalRental * envGstPct) / 100);
  }

  return 0;
}

function getGstDueForCycles(media, requestedMonthYear) {
  const cycles = getAllDueCycles(media, requestedMonthYear);
  if (cycles.length === 0) {
    return { currentGSTDue: 0, previousGSTDue: 0 };
  }
  const liveCycleKey = `${cycles[cycles.length - 1].getUTCFullYear()}-${cycles[cycles.length - 1].getUTCMonth()}`;

  // ✅ Deduped history for accurate outstanding matching
  const dedupedHistory = dedupeGstBalanceHistory(media.gstBalanceHistory || []);

  let currentGSTDue = 0;
  let previousGSTDue = 0;

  cycles.forEach((cycleDate) => {
    // ✅ FIXED — expected GST as of this cycle (appraisal-aware)
    const expectedGstPerCycle = resolveExpectedGstForCycle(mediaAsOfDate(media, cycleDate));
    const cycleKey = `${cycleDate.getUTCFullYear()}-${cycleDate.getUTCMonth()}`;
    const isLiveCycle = cycleKey === liveCycleKey;
    const cycleMonthLabel = `${MONTH_NAMES_FOR_CYCLES[cycleDate.getUTCMonth()]} ${cycleDate.getUTCFullYear()}`;

    // 1) Sum up what is actually paid for this cycle
    const paidAmountForCycle = dedupedHistory
      .filter(row => row.dueMonth === cycleMonthLabel && (row.isPaid || (row.utrNumber && row.utrNumber.trim() !== "")))
      .reduce((sum, row) => sum + Number(row.gstAmount || 0), 0);

    // 2) Identify if this cycle is Direct GST (withGst: 2)
    const matchedDue = (media.rentalDue || [])
      .filter((d) => d.dueMonth === cycleMonthLabel)
      .sort((a, b) => {
        const sA = Number(a.approvalStatus || 0);
        const sB = Number(b.approvalStatus || 0);
        if (sA === 3 && sB !== 3) return -1;
        if (sB === 3 && sA !== 3) return 1;
        return new Date(b.updatedAt) - new Date(a.updatedAt);
      })[0];
    const effectiveWithGst = matchedDue?.withGst ?? (expectedGstPerCycle > 0 ? 1 : 0);
    const isDirectGst = Number(effectiveWithGst) === 2;

    let cycleOutstanding = 0;
    if (isDirectGst) {
      // ✅ FIXED — for Direct GST (withGst: 2), GST is already folded into Rent buckets
      // in getUnpaidRentForCycle(). We must not add it here too, otherwise it double-counts
      // in totalOutstandingAmount.
      cycleOutstanding = 0;
    } else {
      // Standard Tracked GST logic
      // Check for "Without GST" approval that blocks future demand for this month
      const matchedApprovedWithoutGst =
        matchedDue &&
        Number(matchedDue.withGst) === 2 &&
        Number(matchedDue.approvalStatus) === 3;

      if (!matchedApprovedWithoutGst) {
        // Outstanding = Total Expected - Amount already paid.
        // This correctly handles partially paid multi-face sites.
        cycleOutstanding = Math.max(0, expectedGstPerCycle - paidAmountForCycle);
      }
    }

    if (isLiveCycle) currentGSTDue += cycleOutstanding;
    else previousGSTDue += cycleOutstanding;

  });

  return { currentGSTDue, previousGSTDue };
}

function buildAutoRentalDueEntries(media, requestedMonthYear) {
  const cycles = getAllDueCycles(media, requestedMonthYear);
  if (cycles.length === 0) return [];

  const liveCycleKey = `${cycles[cycles.length - 1].getUTCFullYear()}-${cycles[cycles.length - 1].getUTCMonth()}`;

  return cycles.map((cycleDate) => {
    const cycleKey = `${cycleDate.getUTCFullYear()}-${cycleDate.getUTCMonth()}`;
    const isLiveCycle = cycleKey === liveCycleKey;
    const cycleMonthLabel = `${MONTH_NAMES_FOR_CYCLES[cycleDate.getUTCMonth()]} ${cycleDate.getUTCFullYear()}`;
    // ✅ FIXED — rent/owner/GST amounts as of this cycle (appraisal-aware)
    const cycleMedia = mediaAsOfDate(media, cycleDate);
    const expectedGstPerCycle = resolveExpectedGstForCycle(cycleMedia);
    const owners = cycleMedia.landOwners || [];

    let cycleUnpaidRent = 0;
    let cashAmount = 0;
    let onlineAmount = 0;

    if (owners.length === 0) {
      cycleUnpaidRent = isLiveCycle ? Number(cycleMedia.rentalPayment?.totalRentalAmount || 0) : 0;
    } else {
      owners.forEach((owner) => {
        owner = paidOwnerOfCycle(media, owner, cycleDate); // ✅ NEW — fully paid month keeps its paid mode(s) + amounts
        const paymentCategory = Number(owner.paymentCategory || 1);
        getRequiredModesShared(paymentCategory).forEach((mode) => {
          const isPaid = isOwnerModePaidForCycle(media, owner, mode, cycleDate, isLiveCycle);
          const modeAmount =
            mode === "Cash"
              ? Number(owner.cashAmount || owner.shareAmount || 0)
              : Number(owner.onlineAmount || owner.shareAmount || 0);
          if (!isPaid) {
            cycleUnpaidRent += modeAmount;
            if (mode === "Cash") cashAmount += modeAmount;
            else onlineAmount += modeAmount;
          }
        });
      });
    }

    const dedupedHistory = dedupeGstBalanceHistory(media.gstBalanceHistory || []);

    const paidGstRow = dedupedHistory.find(
      (row) => row.dueMonth === cycleMonthLabel && row.isPaid,
    );
    const unpaidGstRow = dedupedHistory.find(
      (row) => row.dueMonth === cycleMonthLabel && !row.isPaid,
    );

    // ✅ FIXED — pick the best matching rentalDue if duplicates exist:
    // Approved (3) wins, otherwise the most recently updated.
    const matchedRealDue = (media.rentalDue || [])
      .filter((d) => d.dueMonth === cycleMonthLabel)
      .sort((a, b) => {
        const sA = Number(a.approvalStatus || 0);
        const sB = Number(b.approvalStatus || 0);
        if (sA === 3 && sB !== 3) return -1;
        if (sB === 3 && sA !== 3) return 1;
        return new Date(b.updatedAt) - new Date(a.updatedAt);
      })[0];

    const effectiveWithGst = matchedRealDue?.withGst ?? (expectedGstPerCycle > 0 ? 1 : 0);
    const isDirectGst = Number(effectiveWithGst) === 2;

    // ✅ FIXED — rent in force for this cycle (pre-appraisal cycles keep old rent)
    let cycleNetPayable = getRentForDueDate(media, cycleDate);
    if (isDirectGst) {
        cycleNetPayable += expectedGstPerCycle;
    }

    let cycleGstAmount = 0;
    const inferredWithGst = expectedGstPerCycle > 0 ? 0 : null;
    const isApproved = Number(matchedRealDue?.approvalStatus) === 3;
    // ✅ FIXED: Only skip cycleGstAmount if withGst is 2 AND owner has appraised it.
    if (!(matchedRealDue && Number(matchedRealDue.withGst) === 2 && isApproved)) {
      // ✅ UPDATED — resolveExpectedGstForCycle already handles fallback to site level if needed,
      // but ensure we pick the best source here if unpaidGstRow exists.
      cycleGstAmount = paidGstRow
        ? 0
        : unpaidGstRow
          ? Number(unpaidGstRow.gstAmount || expectedGstPerCycle || 0)
          : expectedGstPerCycle;
    }

    return {
      _id: matchedRealDue?._id || null, // ✅ NEW — real rentalDueId, now that ensureRentalDueForCycles guarantees it exists
      dueMonth: cycleMonthLabel,
      dueDate: cycleDate,
      netPayable: cycleNetPayable,
      withGst: (matchedRealDue && matchedRealDue.withGst !== null && matchedRealDue.withGst !== undefined)
        ? Number(matchedRealDue.withGst)
        : inferredWithGst,
      gstAmount: cycleGstAmount,
      cashAmount,
      onlineAmount,
      isPaid: cycleUnpaidRent === 0,
      isCurrentCycle: isLiveCycle,
    };
  });
}


function dedupeGstBalanceHistory(gstBalanceHistoryArr) {
  const list = gstBalanceHistoryArr || [];
  const byKey = new Map();

  // Step 1: Identify which months already have real owner entries
  list.forEach((row) => {
    const ownerId = row.ownerId || row.landOwnerId;
    if (ownerId) {
      const key = `${row.dueMonth || ""}_${ownerId}`;
      byKey.set(key, true);
    }
  });

  const result = [];
  list.forEach((row) => {
    const isPlaceholder = !row.ownerId && !row.landOwnerId;
    if (isPlaceholder) {
      // If ANY owner has a real entry for this month, drop the generic site-level placeholder
      const monthKeyPrefix = `${row.dueMonth || ""}_`;
      const anyOwnerHasEntry = [...byKey.keys()].some((k) =>
        k.startsWith(monthKeyPrefix),
      );
      if (anyOwnerHasEntry) return;
    }
    result.push(row);
  });
  return result;
}

function classifyDueMonthTargetType(dueMonthLabel, nextBillingDate) {
  if (!dueMonthLabel || !nextBillingDate) return "current";
  const parsed = parseDueMonthLabel(dueMonthLabel);
  if (!parsed) return "current";
  const liveDate = new Date(nextBillingDate);
  const liveKey = `${liveDate.getUTCFullYear()}-${liveDate.getUTCMonth()}`;
  const rowKey = `${parsed.year}-${parsed.monthIdx}`;
  return rowKey === liveKey ? "current" : "pastCycle";
}
function isLiveCycleMonthLabel(media, monthLabel) {
  if (!monthLabel) return true; // no month given -> default/original behavior (live)
  const liveDate = media.rentalPayment?.nextBillingDate;
  if (!liveDate) return true;
  const d = new Date(liveDate);
  const liveLabel = `${MONTH_NAMES[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  return String(monthLabel).trim().toLowerCase() === liveLabel.toLowerCase();
}
async function syncWithOverDueHistory(mediaId, rentalDueId, entryDate, withGst, userName) {
  try {
    if (!rentalDueId) return;

    const updatePayload = {
      updatedBy: userName,
      updatedAt: nowIST()
    };

    // withGst === 1 means GST Payment, withGst === 2 (or other) means Rent/Ledger Payment
    if (Number(withGst) === 1) {
      updatePayload.gstEntryDate = entryDate;
    } else {
      updatePayload.ledgerEntryDate = entryDate;
      updatePayload.status = 1; // Mark as Ledger Entered
    }

    await OverDueHistory.findOneAndUpdate(
      { mediaId, rentalDueId },
      { $set: updatePayload }
    );
  } catch (err) {
    console.error("❌ Error syncing OverDue History:", err.message);
  }
}

// ✅ NEW — rentalDueId of a rent revision ARREARS bill → that payment is saved on
// the arrears bill only (media.arrearsDue[]). Returns null when rentalDueId is not
// an arrears bill (normal ledger flow continues unchanged).
// ✅ NEW — ledger-save remark: first non-empty value (item, then batch / body)
const remarkText = (...values) => {
  for (const v of values) {
    if (v !== undefined && v !== null && String(v).trim() !== "") return String(v).trim();
  }
  return "";
};

async function payArrearsBillIfArrears(req, res) {
  const { mediaId, entryType, landOwnerId, paymentMode, utrNumber, date, remark } = req.body || {};
  // arrears GST row in gstBalanceHistory has _id = arrears bill id → either id works
  const rentalDueId = req.body?.rentalDueId || req.body?.gstBalanceHistoryId;
  if (!rentalDueId || !mongoose.Types.ObjectId.isValid(String(rentalDueId))) return null;
  if (!mediaId || !mongoose.Types.ObjectId.isValid(String(mediaId))) return null;
  const billId = new mongoose.Types.ObjectId(String(rentalDueId));
  const media = await Media.findOne({ _id: mediaId, "arrearsDue._id": billId }).select("arrearsDue rentalDue._id rentalDue.withGst landOwners._id landOwners.paymentCategory").lean();
  if (!media) return null;
  const bill = (media.arrearsDue || []).find((b) => String(b._id) === String(billId));
  if (!bill) return null;
  if (Number(bill.approvalStatus) !== 3) {
    return errorResponse(res, "Rent revision not approved yet — arrears cannot be paid", null, 400);
  }
  const kind = bill.type === "advance" ? "advance" : "newBill"; // ✅ CHANGED — shown as "newBill" (was "arrears")
  const blockKey = bill.type === "advance" ? "advance" : "arrears"; // response key name unchanged
  let paid;
  try {
    paid = applyArrearsPayment(bill, {
      entryType: entryType === "gst" ? "gst" : "rental",
      landOwnerId,
      paymentMode,
      utrNumber,
      date: date ? combineDateWithCurrentTime(date) : nowIST(),
      userName: req.user?.userName || "",
      remark: remarkText(remark), // ✅ NEW
      bankRefNo: String((req.body || {}).bankRefNo || "").trim(),
      parentWithGst: (media.rentalDue || []).find((d) => String(d._id) === String(bill.parentRentalDueId))?.withGst,
      siteOwners: media.landOwners || [], // ✅ NEW — Cash + Online owner: 0-mode entry allowed
    });
  } catch (e) {
    if (e && e.statusCode) return errorResponse(res, e.message, null, e.statusCode);
    throw e;
  }
  await Media.updateOne(
    { _id: mediaId },
    { $set: { "arrearsDue.$[a]": paid.bill } },
    { arrayFilters: [{ "a._id": billId }], strict: false },
  );
  const block = arrearsBlock([paid.bill]);
  const b0 = block.bills[0];
  return successResponse(
    res,
    "Ledger entry created successfully",
    {
      mediaId,
      ledgerEntries: paid.saved.map((p) => ({
        _id: p._id,
        rentalDueId: paid.bill._id,
        billType: kind,
        label: p.type === "gst" ? `${newBillLabel(paid.bill.label)} GST` : newBillLabel(paid.bill.label),
        month: paid.bill.dueMonth,
        landOwnerId: p.landOwnerId || null,
        landOwnerName: p.landOwnerName || "",
        amount: p.amount,
        rentAmount: p.rentAmount,
        tdsAmount: p.tdsAmount,
        paymentMode: p.paymentMode,
        utrNumber: p.utrNumber,
        remark: p.remark || "", // ✅ NEW
        withGst: Number(paid.bill.withGst || 0),
        gstAmount: Number(p.gstAmount || 0),
        date: p.date,
        createdBy: p.createdBy,
      })),
      tdsRecords: paid.saved
        .filter((p) => Number(p.tdsAmount || 0) > 0)
        .map((p) => ({ rentalDueId: paid.bill._id, month: paid.bill.dueMonth, billType: kind, landOwnerId: p.landOwnerId, tdsAmount: p.tdsAmount })),
      [blockKey]: {
        rentalDueId: b0.rentalDueId,
        ...(kind === "advance" ? { adjustInMonth: paid.bill.adjustInMonth || "" } : {}),
        dueMonth: b0.dueMonth,
        rentAmount: b0.rentAmount,
        rentPaid: b0.rentPaid,
        rentPending: Math.max(0, b0.rentAmount - b0.rentPaid),
        gstAmount: b0.gstAmount,
        gstPaid: b0.gstPaid,
        gstPending: Math.max(0, b0.gstAmount - b0.gstPaid),
        status: b0.status,
      },
    },
    201,
  );
}

// ✅ NEW — bulk / multi-batch ledger-save: one payment item whose rentalDueId
// (or gstBalanceHistoryId) is a rent revision arrears / advance bill → paid on
// that bill (same as payArrearsBillIfArrears). Returns a savedEntries row
// ({ status: "saved" | "failed" }); never throws.
async function payExtraBillInBatch(mediaId, item, entryType, entryDate, updatedBy, batchRemark = "", batchBankRef = "") {
  const billId = String(item.rentalDueId || item.gstBalanceHistoryId || "");
  const remark = remarkText(item.remark, batchRemark); // ✅ NEW
  const base = {
    mediaId,
    landOwnerId: item.landOwnerId || null,
    targetType: item.targetType,
    paymentMode: item.paymentMode,
    utrNumber: item.paymentMode === "Online" ? item.utrNumber : null,
    remark, // ✅ NEW
    rentalDueId: billId,
  };
  try {
    const media = await Media.findById(mediaId).select("arrearsDue rentalDue._id rentalDue.withGst landOwners._id landOwners.paymentCategory").lean();
    const bill = (media?.arrearsDue || []).find((b) => String(b._id) === billId);
    if (!bill) throw new Error("Arrears / advance bill not found");
    const kind = bill.type === "advance" ? "advance" : "newBill"; // ✅ CHANGED — was "arrears"
    if (Number(bill.approvalStatus) !== 3) throw new Error(`Rent revision not approved yet — ${kind} cannot be paid`);
    const paid = applyArrearsPayment(bill, {
      entryType: entryType === "gst" ? "gst" : "rental",
      landOwnerId: entryType === "gst" && item.gstScope !== "landlord" ? null : item.landOwnerId, // ✅ CHANGED — landlord-wise GST only when asked
      gstScope: entryType === "gst" && item.gstScope === "landlord" ? "landlord" : "",
      paymentMode: item.paymentMode,
      utrNumber: item.utrNumber,
      date: entryDate,
      userName: updatedBy,
      remark, // ✅ NEW
      bankRefNo: String(item.bankRefNo || batchBankRef || "").trim(),
      parentWithGst: (media.rentalDue || []).find((d) => String(d._id) === String(bill.parentRentalDueId))?.withGst,
      siteOwners: media.landOwners || [], // ✅ NEW — Cash + Online owner: 0-mode entry allowed
    });
    await Media.updateOne(
      { _id: mediaId },
      { $set: { "arrearsDue.$[a]": paid.bill } },
      { arrayFilters: [{ "a._id": bill._id }], strict: false },
    );
    return {
      ...base,
      billType: kind,
      label: entryType === "gst" ? `${newBillLabel(String(bill.label || "").split(" (")[0])} GST` : newBillLabel(bill.label),
      dueMonth: bill.dueMonth,
      amount: paid.saved.reduce((s, p) => s + Number(p.amount || 0), 0),
      status: "saved",
    };
  } catch (e) {
    return { ...base, status: "failed", error: e?.message || "Arrears / advance payment failed" };
  }
}

exports.createLedgerEntry = async (req, res) => {
  try {
    // ✅ NEW — license payments: [ { entryType: "license", licenseRequestId, … } ]
    // (or one object). Only when EVERY item is entryType "license"; a mix with
    // rent / GST items → 400. All other bodies → the flows below, unchanged.
    {
      const LicenseReq = require("./LicenseMaster/LicenseRequestController");
      if (LicenseReq.isLicenseLedgerBody(req.body) || LicenseReq.hasMixedLicenseItems(req.body)) {
        return LicenseReq.saveLicenseLedgerPayments(req, res);
      }
    }
    // ✅ NEW — handle array of batches
    if (Array.isArray(req.body)) {
      return handleMultiBatchLedgerEntry(req, res);
    }
    // ✅ Existing bulk flow (single batch with payments[] at top level)
    if (Array.isArray(req.body.payments)) {
      return runBulkLedgerEntry(req, res);
    }

    // ✅ NEW — rent revision arrears bill → own payment flow
    const arrearsHandled = await payArrearsBillIfArrears(req, res);
    if (arrearsHandled) return arrearsHandled;
    const { mediaId } = req.body;
    let { entries, outstandingEntries } = req.body;
    const {
      entryType,
      targetType,
      landOwnerId,
      rentalDueId,
      paymentMode,
      utrNumber,
      date,
      paymentSplits,
      remark, // ✅ NEW
    } = req.body;
    if (entryType && targetType && !entries && !outstandingEntries) {
      if (entryType === "rental" && targetType === "current") {
        entries = [
          {
            landOwnerId,
            rentalDueId,
            paymentMode,
            utrNumber,
            date,
            remark, // ✅ NEW
            // withGst: 2,
          },
        ];
      } else if (entryType === "gst" && targetType === "current") {
        entries = [
          {
            landOwnerId,
            rentalDueId,
            paymentMode,
            utrNumber,
            date,
            remark, // ✅ NEW
            withGst: 1,
          },
        ];
      } else {
        // pastCycle / outstanding (gst or rental) — route through outstandingEntries[]
        outstandingEntries = [
          {
            entryType,
            targetType,
            landOwnerId,
            paymentMode,
            utrNumber,
            date,
            paymentSplits,
            remark, // ✅ NEW
            gstBalanceHistoryId: req.body.gstBalanceHistoryId,
            gstOutstandingId: req.body.gstOutstandingId,
            rentalOutstandingId: req.body.rentalOutstandingId,
            rentalDueId: req.body.rentalDueId,
          },
        ];
      }
    }
    if (!mediaId) return errorResponse(res, "mediaId is required", null, 400);
    if (!mongoose.Types.ObjectId.isValid(mediaId)) {
      return errorResponse(res, "mediaId is not a valid ObjectId", null, 400);
    }

    const media = await Media.findById(mediaId);
    if (!media)
      return errorResponse(res, "Media not found for given mediaId", null, 404);

    const isActive = (media.mediaDetails || []).some(d => d.status === 1);
    if (!isActive) {
      return errorResponse(res, "Ledger can only be created for active media", null, 400);
    }

    if (!Array.isArray(media.ledger)) media.ledger = [];
    if (!Array.isArray(media.withGst1Ledger)) media.withGst1Ledger = [];
    if (!Array.isArray(media.ledgerHistory)) media.ledgerHistory = [];
    if (!Array.isArray(media.gstBalanceHistory)) media.gstBalanceHistory = [];
    if (!Array.isArray(media.tdsBalanceHistory)) media.tdsBalanceHistory = [];
    if (!media.rentalPayment.gstOutstandingHistory)
      media.rentalPayment.gstOutstandingHistory = [];
    if (!media.rentalPayment.rentalOutstandingHistory)
      media.rentalPayment.rentalOutstandingHistory = [];

    const hasEntries = Array.isArray(entries) && entries.length > 0;
    const hasOutstandingEntries =
      Array.isArray(outstandingEntries) && outstandingEntries.length > 0;

    if (!hasEntries && !hasOutstandingEntries) {
      return errorResponse(
        res,
        "Provide entries[] and/or outstandingEntries[] (at least one, non-empty)",
        null,
        400,
      );
    }

    const savedLedgerEntries = [];
    const savedTdsRecords = [];
    const historyBuckets = [];
    const updatedGstBalanceRecords = [];
    const savedOutstandingResults = []; // ← NEW

    if (hasEntries) {
      // ── Validate every entry ── (UNCHANGED from your original code)
      for (let i = 0; i < entries.length; i++) {
        const item = entries[i];

        const hasPaymentMode =
          item.paymentMode !== undefined && item.paymentMode !== null;
        const hasWithTds = item.withTds !== undefined && item.withTds !== null;

        if (!hasPaymentMode && !hasWithTds) {
          return errorResponse(
            res,
            `entries[${i}] must include paymentMode or withTds`,
            null,
            400,
          );
        }

        if (hasPaymentMode) {
          if (!["Cash", "Online"].includes(item.paymentMode)) {
            return errorResponse(
              res,
              `entries[${i}].paymentMode must be "Cash" or "Online"`,
              null,
              400,
            );
          }
          if (item.paymentMode === "Online" && !item.utrNumber) {
            return errorResponse(
              res,
              `entries[${i}].utrNumber is required when paymentMode is "Online"`,
              null,
              400,
            );
          }
          if (![0, 1, 2].includes(Number(item.withGst ?? item.withGst))) {
            return errorResponse(
              res,
              `entries[${i}].withGst (or withGst) must be 0, 1 or 2 when paymentMode is present`,
              null,
              400,
            );
          }
          const withGstValue = Number(item.withGst ?? item.withGst);
          if (withGstValue === 1 && !item.rentalDueId) {
            return errorResponse(
              res,
              `entries[${i}].rentalDueId is required when withGst (or withGst) is 1`,
              null,
              400,
            );
          }
        }

        if (hasWithTds && Number(item.withTds) === 1 && !item.utrNumber) {
          return errorResponse(
            res,
            `entries[${i}].utrNumber is required when withTds is 1`,
            null,
            400,
          );
        }
        if (hasWithTds && Number(item.withTds) === 1 && !item.landOwnerId) {
          return errorResponse(
            res,
            `entries[${i}].landOwnerId is required when withTds is 1`,
            null,
            400,
          );
        }
        if (item.landOwnerId) {
          if (!mongoose.Types.ObjectId.isValid(item.landOwnerId)) {
            return errorResponse(
              res,
              `entries[${i}].landOwnerId is not a valid ObjectId`,
              null,
              400,
            );
          }
          // ✅ CHANGED — accept EITHER the embedded landOwners._id OR the
          // landOwnerMasterId (what the client is actually sending)
          let matchedOwner =
            media.landOwners.id(item.landOwnerId) ||
            media.landOwners.find(
              (o) => String(o.landOwnerMasterId) === String(item.landOwnerId),
            );
          if (!matchedOwner && item.landOwnerName) {
            matchedOwner = media.landOwners.find(
              (o) => o.name === item.landOwnerName,
            );
          }

          if (!matchedOwner) {
            return errorResponse(
              res,
              `entries[${i}].landOwnerId does not match any landOwner on this media (checked both landOwners._id and landOwnerMasterId)`,
              null,
              400,
            );
          }
        }
      }

      const currentCycle = getCurrentCycle(
        media.rentalPayment?.nextBillingDate,
      );

      let gst2SlotIndex = 0;

      for (let i = 0; i < entries.length; i++) {
        const item = entries[i];
        const entryDate = item.date ? combineDateWithCurrentTime(item.date) : nowIST();
        const itemRemark = remarkText(item.remark, req.body.remark); // ✅ NEW
        const matchedOwner = item.landOwnerId
          ? media.landOwners.id(item.landOwnerId) ||
            media.landOwners.find(
              (o) => String(o.landOwnerMasterId) === String(item.landOwnerId),
            )
          : null;
        const withGst = Number(item.withGst ?? item.withGst);

        // ══════════════════════════════════════════════════════
        // LEDGER (paymentMode: Cash / Online) — routes to `ledger`
        // (withGst===2) or `withGst1Ledger` (withGst===1)
        // ══════════════════════════════════════════════════════
        if (item.paymentMode) {
          const ledgerEntryData = {
            landOwnerId: matchedOwner ? matchedOwner._id : null,
            landOwnerName: matchedOwner ? matchedOwner.name : "",
            utrNumber: item.paymentMode === "Online" ? item.utrNumber : null,
            paymentMode: item.paymentMode,
            date: entryDate,
            status: 1,
            cycle: currentCycle,
            updatedBy: req.user?.userName || "Admin",
            updatedAt: nowIST(),
            withGst,
            // isUtrEntry: Number(withGst) === 1, // ✅ ADDED — identifies GST records
            month: item.month || null,
            rentalDueId: item.rentalDueId || null,
            // ✅ NEW field only — amount, when caller supplies it (optional,
            // does not affect any existing matching/upsert logic below)
            amount: item.amount !== undefined ? Number(item.amount) : 0,
            remark: itemRemark, // ✅ NEW
          };

          let savedLedgerEntry;

          if (withGst === 2) {
            const existingIdx = media.ledger.findIndex(
              (e) =>
                String(e.landOwnerId || "") ===
                  String(ledgerEntryData.landOwnerId || "") &&
                e.paymentMode === ledgerEntryData.paymentMode,
            );

            if (existingIdx !== -1) {
              const preservedIndex = media.ledger[existingIdx].index;
              ledgerEntryData.index = preservedIndex;
              Object.assign(media.ledger[existingIdx], ledgerEntryData);
              savedLedgerEntry = media.ledger[existingIdx];
            } else {
              ledgerEntryData.index = media.ledger.length;
              media.ledger.push(ledgerEntryData);
              savedLedgerEntry = media.ledger[media.ledger.length - 1];
            }
            media.markModified("ledger");
          } else {
            const existingIndex = media.withGst1Ledger.findIndex((existing) => {
              if (item.rentalDueId) {
                return (
                  String(existing.rentalDueId || "") ===
                  String(item.rentalDueId)
                );
              }
              return (
                String(existing.landOwnerId || "") ===
                  String(ledgerEntryData.landOwnerId || "") &&
                existing.month === item.month
              );
            });

            if (existingIndex !== -1) {
              Object.assign(
                media.withGst1Ledger[existingIndex],
                ledgerEntryData,
              );
              savedLedgerEntry = media.withGst1Ledger[existingIndex];
            } else {
              media.withGst1Ledger.push(ledgerEntryData);
              savedLedgerEntry =
                media.withGst1Ledger[media.withGst1Ledger.length - 1];
            }
            media.markModified("withGst1Ledger");
          }

          savedLedgerEntries.push(savedLedgerEntry);

          if (item.rentalDueId) {
            let matchingGstRecords = media.gstBalanceHistory.filter(
              (g) => String(g.rentalDueId) === String(item.rentalDueId),
            );

            // ✅ IMPROVED — if no record found for this face ID, but it's single bill mode, look for month placeholder
            if (matchingGstRecords.length === 0) {
              const billMode = Number(
                (media.landOwners || [])[0]?.agreementBillMode || 1,
              );
              if (billMode === 1) {
                const rentalDue = (media.rentalDue || []).find(
                  (d) => String(d._id) === String(item.rentalDueId),
                );
                if (rentalDue) {
                  const placeholder = media.gstBalanceHistory.find(
                    (g) =>
                      g.dueMonth === rentalDue.dueMonth &&
                      !g.ownerId &&
                      !g.landOwnerId,
                  );
                  if (placeholder) {
                    placeholder.rentalDueId = item.rentalDueId; // link it to the face being paid
                    matchingGstRecords = [placeholder];
                  }
                }
              }
            }

            matchingGstRecords.forEach((g) => {
              g.utrNumber = item.utrNumber;
              g.date = entryDate;
              g.remark = itemRemark; // ✅ NEW
              g.isUtrEntry = true;
              g.isPaid = true; // ✅ ADDED — mark as paid
              g.updatedBy = req.user?.userName || "";
              g.updatedAt = nowIST();
              // Adopt the placeholder if it has no owner
              if (!g.ownerId && !g.landOwnerId && matchedOwner) {
                g.ownerId = matchedOwner._id;
                g.ownerName = matchedOwner.name;
                g.source = "owner";
              }
              updatedGstBalanceRecords.push(g);
            });
            if (matchingGstRecords.length > 0)
              media.markModified("gstBalanceHistory");
          }

          let bucketYear;
          let bucketMonthName;

          if (item.month) {
            const parts = item.month.trim().split(/\s+/);
            const monthToken = parts[0];
            const yearToken = parts[1];

            const matchedMonthIdx = MONTH_NAMES.findIndex(
              (m) =>
                m.toLowerCase() === monthToken.toLowerCase() ||
                m.toLowerCase().startsWith(monthToken.toLowerCase()),
            );

            if (
              matchedMonthIdx !== -1 &&
              yearToken &&
              /^\d{4}$/.test(yearToken)
            ) {
              bucketYear = yearToken;
              bucketMonthName = MONTH_NAMES[matchedMonthIdx];
            }
          }

          if (!bucketYear || !bucketMonthName) {
            const fallback = getYearAndMonthName(entryDate);
            bucketYear = fallback.year;
            bucketMonthName = fallback.month;
          }

          let yearBucket = media.ledgerHistory.find(
            (y) => y.year === bucketYear,
          );
          if (!yearBucket) {
            media.ledgerHistory.push({ year: bucketYear, months: [] });
            yearBucket = media.ledgerHistory[media.ledgerHistory.length - 1];
          }
          let monthBucket = yearBucket.months.find(
            (m) => m.month === bucketMonthName,
          );
          if (!monthBucket) {
            yearBucket.months.push({ month: bucketMonthName, entries: [] });
            monthBucket = yearBucket.months[yearBucket.months.length - 1];
          }
          monthBucket.entries.push({
            landOwnerId: matchedOwner ? matchedOwner._id : null,
            landOwnerName: matchedOwner ? matchedOwner.name : "",
            mediaName: media.mediaDetails?.map(d => d.mediaName).join(", ") || "",
            paymentFrequency: media.rentalPayment.paymentFrequency,
            netPayable: media.rentalPayment.netPayable,
            nextBillingDate: media.rentalPayment.nextBillingDate,
            lastBillPaidDate: media.rentalPayment.lastBillPaidDate,
            utrNumber: savedLedgerEntry.utrNumber,
            paymentMode: item.paymentMode,
            date: savedLedgerEntry.date,
            updatedBy: req.user?.userName || "Admin",
            updatedAt: nowIST(),
            withGst,
            // isUtrEntry: Number(withGst) === 1, // ✅ ADDED — identifies GST records
            month: item.month || null,
            rentalDueId: item.rentalDueId || null,
            index: withGst === 2 ? ledgerEntryData.index : null,
            amount: ledgerEntryData.amount, // ✅ NEW field only
            remark: itemRemark, // ✅ NEW
          });
          historyBuckets.push({ year: bucketYear, month: bucketMonthName });
        }

        // ══════════════════════════════════════════════════════
        // ✅ TDS — withTds: 1, UPSERT by landOwnerId + month
        // ══════════════════════════════════════════════════════
        if (Number(item.withTds) === 1) {
          const { year, month: monthName } = getYearAndMonthName(entryDate);
          const dueMonth = item.month || `${monthName} ${year}`;

          let tdsAmount = matchedOwner
            ? Number(matchedOwner.tdsAmount || 0)
            : 0;

          let tdsRecord = media.tdsBalanceHistory.find(
            (t) =>
              String(t.landOwnerId) === String(matchedOwner?._id) &&
              t.dueMonth === dueMonth,
          );

          if (!tdsRecord) {
            media.tdsBalanceHistory.push({
              dueMonth,
              cycle: currentCycle,
              tdsAmount,
              isUtrEntry: true,
              paidAmount: tdsAmount,
              paidAt: entryDate,
              paidBy: req.user?.userName || "Admin",
              createdAt: nowIST(),
              createdBy: req.user?.userName || "Admin",
              landOwnerId: matchedOwner ? matchedOwner._id : null,
              landOwnerName: matchedOwner ? matchedOwner.name : "",
              utrNumber: item.utrNumber,
              date: item.date,
              remark: itemRemark, // ✅ NEW
            });
            tdsRecord =
              media.tdsBalanceHistory[media.tdsBalanceHistory.length - 1];
          } else {
            tdsRecord.tdsAmount = tdsAmount;
            tdsRecord.isUtrEntry = true;
            tdsRecord.paidAmount = tdsAmount;
            tdsRecord.paidAt = entryDate;
            tdsRecord.paidBy = req.user?.userName || "Admin";
            tdsRecord.utrNumber = item.utrNumber;
            tdsRecord.date = entryDate;
            tdsRecord.remark = itemRemark; // ✅ NEW
            tdsRecord.dueMonth = dueMonth;
          }
          media.markModified("tdsBalanceHistory");
          savedTdsRecords.push(tdsRecord);
        }
      }
    }

    
    if (hasOutstandingEntries) {
      for (let i = 0; i < outstandingEntries.length; i++) {
        const item = outstandingEntries[i];
        const {
          entryType,
          targetType,
          landOwnerId,
          paymentMode,
          utrNumber,
          date,
          paymentSplits,
          gstBalanceHistoryId,
          gstOutstandingId,
          rentalOutstandingId,
          rentalDueId,
        } = item;
        const outstandingRemark = remarkText(item.remark, req.body.remark); // ✅ NEW

        if (!["gst", "rental"].includes(entryType)) {
          return errorResponse(
            res,
            `outstandingEntries[${i}].entryType must be "gst" or "rental"`,
            null,
            400,
          );
        }
        if (!["pastCycle", "outstanding"].includes(targetType)) {
          return errorResponse(
            res,
            `outstandingEntries[${i}].targetType must be "pastCycle" or "outstanding"`,
            null,
            400,
          );
        }
        if (!landOwnerId || !mongoose.Types.ObjectId.isValid(landOwnerId)) {
          return errorResponse(
            res,
            `outstandingEntries[${i}].landOwnerId is required and must be valid`,
            null,
            400,
          );
        }
        const owner = media.landOwners.id(landOwnerId);
        if (!owner) {
          return errorResponse(
            res,
            `outstandingEntries[${i}].landOwnerId does not match any landOwner`,
            null,
            400,
          );
        }

        const hasSingleMode = !!paymentMode;
        const hasSplits =
          Array.isArray(paymentSplits) && paymentSplits.length > 0;
        if (hasSingleMode === hasSplits) {
          return errorResponse(
            res,
            `outstandingEntries[${i}] must provide exactly one of paymentMode or paymentSplits`,
            null,
            400,
          );
        }
        if (hasSingleMode && !["Cash", "Online"].includes(paymentMode)) {
          return errorResponse(
            res,
            `outstandingEntries[${i}].paymentMode must be "Cash" or "Online"`,
            null,
            400,
          );
        }
        if (hasSingleMode && paymentMode === "Online" && !utrNumber) {
          return errorResponse(
            res,
            `outstandingEntries[${i}].utrNumber is required when paymentMode is Online`,
            null,
            400,
          );
        }
        let onlineSplit = null;
        if (hasSplits) {
          const modes = paymentSplits.map((s) => s.paymentMode);
          if (
            !modes.includes("Cash") ||
            !modes.includes("Online") ||
            modes.length !== 2
          ) {
            return errorResponse(
              res,
              `outstandingEntries[${i}].paymentSplits must contain exactly one Cash and one Online entry`,
              null,
              400,
            );
          }
          onlineSplit = paymentSplits.find((s) => s.paymentMode === "Online");
          if (!onlineSplit?.utrNumber) {
            return errorResponse(
              res,
              `outstandingEntries[${i}].paymentSplits Online entry requires utrNumber`,
              null,
              400,
            );
          }
        }

        const entryDate = date ? combineDateWithCurrentTime(date) : nowIST();
        const updatedBy = req.user?.userName || "Admin";

        if (entryType === "gst" && targetType === "pastCycle") {
          let row;
          if (gstBalanceHistoryId) {
            row = media.gstBalanceHistory.id(gstBalanceHistoryId);
          } else if (rentalDueId) {
            row = media.gstBalanceHistory.find(
              (g) =>
                String(g.rentalDueId) === String(rentalDueId) &&
                String(g.ownerId || g.landOwnerId || "") === String(owner._id),
            );

            if (!row) {
              const rentalDue = media.rentalDue?.find(
                (d) => String(d._id) === String(rentalDueId),
              );
              if (rentalDue) {
                const billMode = Number(
                  (media.landOwners || [])[0]?.agreementBillMode || 1,
                );
                // In single bill mode, look for ANY placeholder for this month
                if (billMode === 1) {
                  row = media.gstBalanceHistory.find(
                    (g) =>
                      g.dueMonth === rentalDue.dueMonth &&
                      !g.ownerId &&
                      !g.landOwnerId,
                  );
                }

                if (row) {
                  // Adopt existing placeholder
                  row.ownerId = owner._id;
                  row.ownerName = owner.name;
                  row.source = "owner";
                  row.rentalDueId = rentalDueId;
                } else {
                  // Push new owner-specific record
                  media.gstBalanceHistory.push({
                    rentalDueId: rentalDueId,
                    dueMonth: rentalDue.dueMonth,
                    cycle: rentalDue.dueDate,
                    gstAmount: Number(rentalDue.gstAmount || 0),
                    isPaid: false,
                    source: "owner",
                    ownerId: owner._id,
                    ownerName: owner.name,
                    createdAt: nowIST(),
                    createdBy: updatedBy,
                  });
                  row =
                    media.gstBalanceHistory[media.gstBalanceHistory.length - 1];
                }
              }
            }
          }

          if (!row) {
            return errorResponse(
              res,
              `outstandingEntries[${i}].gstBalanceHistoryId or rentalDueId is required for gst+pastCycle`,
              null,
              400,
            );
          }
          const totalAmount = Number(row.gstAmount || 0);
          if (hasSplits) {
            const { cash, online } = splitAmountForOwner(owner, totalAmount);
            row.paymentBreakup = [
              {
                paymentMode: "Cash",
                amount: cash,
                utrNumber: null,
                date: entryDate,
              },
              {
                paymentMode: "Online",
                amount: online,
                utrNumber: onlineSplit.utrNumber,
                date: entryDate,
              },
            ];
            row.paymentMode = "Cash+Online";
            row.utrNumber = onlineSplit.utrNumber;
          } else {
            row.paymentMode = paymentMode;
            row.utrNumber = paymentMode === "Online" ? utrNumber : "";
          }
          row.isPaid = true;
          row.isUtrEntry = true;
          row.date = entryDate;
          row.remark = outstandingRemark; // ✅ NEW
          row.updatedBy = updatedBy;
          row.updatedAt = nowIST();
          media.markModified("gstBalanceHistory");
          savedOutstandingResults.push({
            entryType,
            targetType,
            updatedGstBalanceEntry: row.toObject(),
          });
        } else if (entryType === "gst" && targetType === "outstanding") {
          if (!gstOutstandingId) {
            return errorResponse(
              res,
              `outstandingEntries[${i}].gstOutstandingId is required for gst+outstanding`,
              null,
              400,
            );
          }
          const row =
            media.rentalPayment.gstOutstandingHistory.id(gstOutstandingId);
          if (!row) {
            return errorResponse(
              res,
              `outstandingEntries[${i}].gstOutstandingId does not match any gstOutstandingHistory record`,
              null,
              400,
            );
          }
          const totalAmount = Number(row.gstOutStandingAmount || 0);
          if (hasSplits) {
            const { cash, online } = splitAmountForOwner(owner, totalAmount);
            row.paymentBreakup = [
              {
                paymentMode: "Cash",
                amount: cash,
                utrNumber: null,
                date: entryDate,
              },
              {
                paymentMode: "Online",
                amount: online,
                utrNumber: onlineSplit.utrNumber,
                date: entryDate,
              },
            ];
            row.paymentMode = "Cash+Online";
            row.utrNumber = onlineSplit.utrNumber;
          } else {
            row.paymentMode = paymentMode;
            row.utrNumber = paymentMode === "Online" ? utrNumber : null;
          }
          row.isPaid = true;
          row.date = entryDate;
          row.remark = outstandingRemark; // ✅ NEW
          row.updatedBy = updatedBy;
          row.updatedAt = nowIST();
          media.markModified("rentalPayment");
          savedOutstandingResults.push({
            entryType,
            targetType,
            updatedGstOutstandingEntry: row.toObject(),
          });
        } else if (entryType === "rental" && targetType === "outstanding") {
          if (!rentalOutstandingId) {
            return errorResponse(
              res,
              `outstandingEntries[${i}].rentalOutstandingId is required for rental+outstanding`,
              null,
              400,
            );
          }
          const row =
            media.rentalPayment.rentalOutstandingHistory.id(
              rentalOutstandingId,
            );
          if (!row) {
            return errorResponse(
              res,
              `outstandingEntries[${i}].rentalOutstandingId does not match any rentalOutstandingHistory record`,
              null,
              400,
            );
          }
          const totalAmount = Number(row.baseRentOutstandingAmount || 0);
          if (hasSplits) {
            const { cash, online } = splitAmountForOwner(owner, totalAmount);
            row.paymentBreakup = [
              {
                paymentMode: "Cash",
                amount: cash,
                utrNumber: null,
                date: entryDate,
              },
              {
                paymentMode: "Online",
                amount: online,
                utrNumber: onlineSplit.utrNumber,
                date: entryDate,
              },
            ];
            row.paymentMode = "Cash+Online";
            row.utrNumber = onlineSplit.utrNumber;
          } else {
            row.paymentMode = paymentMode;
            row.utrNumber = paymentMode === "Online" ? utrNumber : null;
          }
          row.isPaid = true;
          row.date = entryDate;
          row.remark = outstandingRemark; // ✅ NEW
          row.updatedBy = updatedBy;
          row.updatedAt = nowIST();
          media.markModified("rentalPayment");
          savedOutstandingResults.push({
            entryType,
            targetType,
            updatedRentalOutstandingEntry: row.toObject(),
          });
        } else {
          return errorResponse(
            res,
            `outstandingEntries[${i}]: rental+pastCycle is not handled here — send it through entries[] with an explicit "month" field instead (reuses your existing ledgerHistory bucketing logic)`,
            null,
            400,
          );
        }
      }
    }

    recomputePendingMonths(media);
    await media.save({ timestamps: false });

    // ✅ NEW — Sync with OverDueHistory
    if (hasEntries) {
      for (const item of entries) {
        if (item.rentalDueId) {
          const eDate = item.date ? combineDateWithCurrentTime(item.date) : nowIST();
          await syncWithOverDueHistory(media._id, item.rentalDueId, eDate, item.withGst, req.user?.userName);
        }
      }
    }
    if (hasOutstandingEntries) {
      for (const item of outstandingEntries) {
        if (item.rentalDueId) {
           const eDate = item.date ? combineDateWithCurrentTime(item.date) : nowIST();
           // In outstandingEntries, entryType === "gst" maps to withGst: 1
           const resolvedWithGst = item.entryType === "gst" ? 1 : 2;
           await syncWithOverDueHistory(media._id, item.rentalDueId, eDate, resolvedWithGst, req.user?.userName);
        }
      }
    }

    // ✅ NEW — outstanding summary + currentBillDate appended to response
    const outstanding = computeOutstandingSummary(media, null); // save response always reflects the site's actual live cycle, not a requested month
    const currentBillDate = getCurrentBillDate(media, null);
    const currentCycleForResponse = getCurrentCycle(
      media.rentalPayment?.nextBillingDate,
    );

    return successResponse(
      res,
      "Ledger entry created successfully",
      {
        mediaId: media._id,
        mediaName: media.mediaName,
        ledgerEntries: savedLedgerEntries,
        tdsRecords: savedTdsRecords,
        ledgerHistoryBuckets: historyBuckets,
        currentCycle: formatDate(currentCycleForResponse),
        currentLedger: media.ledger,
        currentWithGst1Ledger: media.withGst1Ledger,
        updatedGstBalanceRecords,
        gstBalanceHistory: media.gstBalanceHistory,
        tdsBalanceHistory: media.tdsBalanceHistory,

        // ══ NEW ══
        outstandingResults: savedOutstandingResults,
        outstanding,
        lastBillDate: formatDate(media.rentalPayment?.lastBillPaidDate),
        nextBillingDate: formatDate(media.rentalPayment?.nextBillingDate),
        currentBillDate: currentBillDate ? formatDate(currentBillDate) : "",
        gstOutstandingHistory: media.rentalPayment?.gstOutstandingHistory || [],
        rentalOutstandingHistory:
          media.rentalPayment?.rentalOutstandingHistory || [],
      },
      201,
    );
  } catch (error) {
    console.error("createLedgerEntry error:", error);
    return errorResponse(
      res,
      "Something went wrong while creating ledger entry",
      { error: error.message },
      500,
    );
  }
};


const { assignBillNoToNewBill, withBillNos } = require("../../../utils/billNo"); // ✅ NEW

async function atomicallyEnsureRentalDue(mediaId, newEntry) {
  // 1) Try to find an existing entry for this month that IS NOT approved.
  //    If found, we update its dueDate just in case (syncing).
  const updated = await Media.findOneAndUpdate(
    {
      _id: mediaId,
      rentalDue: {
        $elemMatch: { dueMonth: newEntry.dueMonth, approvalStatus: { $ne: 3 } },
      },
    },
    {
      $set: {
        "rentalDue.$[elem].dueDate": newEntry.dueDate,
      },
    },
    {
      returnDocument: "after",
      timestamps: false,
      arrayFilters: [
        { "elem.dueMonth": newEntry.dueMonth, "elem.approvalStatus": { $ne: 3 } },
      ],
    },
  );
  if (updated) return { result: updated, action: "updated" };

  // 2) If no entry exists for this month at all (including approved ones),
  //    push the new entry. The $not $elemMatch guard prevents duplication
  //    even if another request just created one.
  const created = await Media.findOneAndUpdate(
    {
      _id: mediaId,
      rentalDue: { $not: { $elemMatch: { dueMonth: newEntry.dueMonth } } },
    },
    {
      $push: { rentalDue: newEntry },
    },
    { returnDocument: "after", timestamps: false },
  );
  if (created) await assignBillNoToNewBill(Media, created, newEntry); // ✅ NEW — bill number

  return created
    ? { result: created, action: "created" }
    : { result: null, action: "none" };
}

async function ensureRentalDueForCycles(media, requestedMonthYear, updatedBy) {
  if (media.status !== 1) return false;
  const cycles = getAllDueCycles(media, requestedMonthYear);
  if (cycles.length === 0) return false;

  const expectedGstPerCycle = resolveExpectedGstForCycle(media);
  let anyCreated = false;

  for (const cycleDate of cycles) {
    const cycleMonthLabel = `${MONTH_NAMES[cycleDate.getUTCMonth()]} ${cycleDate.getUTCFullYear()}`;

    // Local check first to avoid unnecessary DB calls
    const alreadyExistsLocally = (media.rentalDue || []).some(
      (d) => d.dueMonth === cycleMonthLabel,
    );
    if (alreadyExistsLocally) continue;

    const cycleGst = resolveExpectedGstForCycle(mediaAsOfDate(media, cycleDate));
    const newEntry = {
      dueMonth: cycleMonthLabel,
      dueDate: cycleDate,
      // ✅ FIXED — rent in force for this cycle (pre-appraisal cycles keep old rent)
      netPayable: getRentForDueDate(media, cycleDate),
      // Default to 0 (Pending) initially
      withGst: expectedGstPerCycle > 0 ? 0 : null,
      gstAmount: cycleGst,
      baseAmount: getRentForDueDate(media, cycleDate),
      paymentFrequency: media.rentalPayment?.paymentFrequency,
      status: 1,
      createdAt: nowIST(),
      updatedAt: nowIST(),
    };

    const { result: atomicResult } = await atomicallyEnsureRentalDue(
      media._id,
      newEntry,
    );
    if (atomicResult) {
      // Sync the in-memory document with the DB state
      media.rentalDue = atomicResult.rentalDue;
      anyCreated = true;
    }
  }

  return anyCreated;
}

/**
 * ✅ NEW — Internal logic for processing a single batch of bulk payments.
 * Extracted from runBulkLedgerEntry to support multi-batch processing.
 */
async function executeBulkPaymentBatch(req, batchData) {
  const { siteBillMode, entryType, payments, date } = batchData;

  // 1) Validation
  if (![1, 2].includes(Number(siteBillMode))) {
    throw { message: "siteBillMode must be 1 (single bill) or 2 (separate)", statusCode: 400 };
  }
  if (!["rental", "gst"].includes(entryType)) {
    throw { message: `entryType must be "rental" or "gst"`, statusCode: 400 };
  }
  if (!Array.isArray(payments) || payments.length === 0) {
    throw { message: "payments must be a non-empty array", statusCode: 400 };
  }

  for (let i = 0; i < payments.length; i++) {
    // ✅ CHANGED — "arrears" / "advance": rent revision bill (rentalDueId = that bill's id)
    if (!["current", "pastCycle", "outstanding", "newBill", "arrears", "advance"].includes(payments[i].targetType)) {
      throw { message: `payments[${i}].targetType must be "current", "pastCycle", "outstanding", "newBill" or "advance"`, statusCode: 400 };
    }
    if (!payments[i].paymentMode || !["Cash", "Online"].includes(payments[i].paymentMode)) {
      throw { message: `payments[${i}].paymentMode must be "Cash" or "Online"`, statusCode: 400 };
    }
    if (payments[i].paymentMode === "Online" && !payments[i].utrNumber) {
      throw { message: `payments[${i}].utrNumber is required when paymentMode is Online`, statusCode: 400 };
    }
  }

  const distinctMediaIds = [...new Set(payments.map((p) => String(p.mediaId)))];
  if (Number(siteBillMode) === 2 && distinctMediaIds.length !== 1) {
    throw { message: `siteBillMode 2 (separate) requires all payments[] items to share the same mediaId — found ${distinctMediaIds.length} distinct sites.`, statusCode: 400 };
  }

  // 2) Processing — Group payments by mediaId to avoid stale document state and multiple saves
  const entryDate = date ? combineDateWithCurrentTime(date) : nowIST();
  const updatedBy = req.user?.userName || "Admin";
  const savedEntries = [];
  let totalAmountSaved = 0;

  const paymentsByMedia = {};
  payments.forEach(p => {
    const mId = String(p.mediaId);
    if (!paymentsByMedia[mId]) paymentsByMedia[mId] = [];
    paymentsByMedia[mId].push(p);
  });

  for (const mId of Object.keys(paymentsByMedia)) {
    const sitePayments = paymentsByMedia[mId];
    try {
      const media = await Media.findById(mId);
      if (!media) throw new Error(`Media not found: ${mId}`);

      // ✅ FIXED — Status and Name check for MediaOnboardingSchema structure
      const details = media.mediaDetails || [];
      const isActive = details.some(d => d.status === 1);
      const siteDisplayName = details.map(d => d.mediaName).join(", ") || "Unknown Site";

      if (!isActive) throw new Error(`Active media required: ${siteDisplayName}`);

      // ✅ Initialize arrays if missing
      if (!Array.isArray(media.ledger)) media.ledger = [];
      if (!Array.isArray(media.withGst1Ledger)) media.withGst1Ledger = [];
      if (!Array.isArray(media.ledgerHistory)) media.ledgerHistory = [];
      if (!Array.isArray(media.gstBalanceHistory)) media.gstBalanceHistory = [];
      if (!media.rentalPayment.gstOutstandingHistory) media.rentalPayment.gstOutstandingHistory = [];
      if (!media.rentalPayment.rentalOutstandingHistory) media.rentalPayment.rentalOutstandingHistory = [];

      // ✅ NEW — rentalDueId of a rent revision arrears / advance bill
      // (media.arrearsDue[]) → paid on that bill after this site's normal
      // payments are saved (normal payments unchanged)
      const extraBillIds = new Set((media.arrearsDue || []).map((b) => String(b && b._id)));
      const extraBillItems = sitePayments.filter(
        (p) =>
          p.targetType === "arrears" ||
          p.targetType === "newBill" ||
          p.targetType === "advance" ||
          extraBillIds.has(String(p.rentalDueId || p.gstBalanceHistoryId || "")),
      );
      const normalSitePayments = sitePayments.filter((p) => !extraBillItems.includes(p));

      for (const item of normalSitePayments) {
        const targetType = item.targetType;
        const itemRemark = remarkText(item.remark, batchData.remark); // ✅ NEW
        const itemBankRef = String(item.bankRefNo || batchData.bankRefNo || "").trim(); // Bank Reference of the Finance payment row (unique per row)
        const result = {
          mediaId: mId,
          mediaName: media.mediaName,
          landOwnerId: item.landOwnerId,
          targetType,
          paymentMode: item.paymentMode,
          utrNumber: item.paymentMode === "Online" ? item.utrNumber : null,
          remark: itemRemark, // ✅ NEW
          bankRefNo: itemBankRef,
          status: "saved"
        };

        const owner = media.landOwners.id(item.landOwnerId) || media.landOwners.find(o => String(o.landOwnerMasterId) === String(item.landOwnerId));
        if (!owner) throw new Error(`Owner ${item.landOwnerId} not found on site ${media.mediaName}`);

        result.landOwnerId = owner._id;
        result.landOwnerName = owner.name;

        let amount = 0;
        let dueMonthLabel = "";
        let cycleDateVal = null;

        if (entryType === "rental" && (targetType === "current" || targetType === "pastCycle")) {
          if (!item.rentalDueId) throw new Error("rentalDueId required");
          const rentalDue = media.rentalDue?.find(d => String(d._id) === String(item.rentalDueId));
          if (!rentalDue) throw new Error("rentalDue record not found");

          dueMonthLabel = rentalDue.dueMonth;
          cycleDateVal = rentalDue.dueDate;

          const ownerCat = Number(owner.paymentCategory || 1);
          let baseAmt = ownerCat === 3 ? (item.paymentMode === "Cash" ? Number(owner.cashAmount || 0) : Number(owner.onlineAmount || 0)) : Number(owner.shareAmount || 0);

          const isApproved = Number(rentalDue?.approvalStatus) === 3;
          const effectiveWithGst = rentalDue?.withGst ?? 0;

          if (Number(effectiveWithGst) === 2 && isApproved) {
              let gstFlag = Number(media.gstApplicableFlag || 0);
              if (gstFlag === 0) {
                const siteGst = Number(media.rentalPayment?.gstApplicable) === 1;
                const anyOwnerGst = (media.landOwners || []).some(o => Number(o.gstApplicable) === 1);
                if (anyOwnerGst) gstFlag = 2;
                else if (siteGst) gstFlag = 1;
              }
              let ownerGst = 0;
              if (gstFlag === 1) {
                ownerGst = Number(media.rentalPayment?.gstAmount || 0) / (media.landOwners?.length || 1);
              } else {
                ownerGst = Number(owner.gstAmount || 0);
              }
              if (ownerCat !== 3 || item.paymentMode === "Online") {
                  baseAmt += ownerGst;
              }
          }

          // Removed TDS deduction here per user request to include TDS in the total amount.
          amount = baseAmt;

          if (targetType === "current") {
            media.ledger.push({
              landOwnerId: owner._id, landOwnerName: owner.name, paymentMode: item.paymentMode, utrNumber: item.utrNumber,
              date: entryDate, status: 1, month: dueMonthLabel, cycle: cycleDateVal, rentalDueId: item.rentalDueId,
              amount, updatedBy, updatedAt: nowIST(), index: media.ledger.length, withGst: effectiveWithGst,
              isUtrEntry: false, remark: itemRemark, bankRefNo: itemBankRef // ✅ NEW
            });
            media.markModified("ledger");
          }

          const parsed = parseDueMonthLabel(dueMonthLabel);
          const bYear = parsed ? String(parsed.year) : String(new Date(cycleDateVal).getUTCFullYear());
          const bMonth = parsed ? MONTH_NAMES[parsed.monthIdx] : MONTH_NAMES[new Date(cycleDateVal).getUTCMonth()];

          let yBucket = (media.ledgerHistory || []).find(y => y.year === bYear);
          if (!yBucket) { media.ledgerHistory.push({ year: bYear, months: [] }); yBucket = media.ledgerHistory[media.ledgerHistory.length - 1]; }
          let mBucket = yBucket.months.find(m => m.month === bMonth);
          if (!mBucket) { yBucket.months.push({ month: bMonth, entries: [] }); mBucket = yBucket.months[yBucket.months.length - 1]; }

          mBucket.entries.push({
            landOwnerId: owner._id, landOwnerName: owner.name, mediaName: media.mediaName, paymentFrequency: media.rentalPayment.paymentFrequency,
            netPayable: rentalDue.netPayable, rentalDueId: item.rentalDueId, withGst: effectiveWithGst, month: dueMonthLabel, cycle: cycleDateVal,
            paymentMode: item.paymentMode, utrNumber: item.utrNumber, status: 1, date: entryDate, amount, updatedBy, updatedAt: nowIST(),
            isUtrEntry: false, index: targetType === "current" ? media.ledger.length - 1 : null, remark: itemRemark, bankRefNo: itemBankRef // ✅ NEW
          });
          media.markModified("ledgerHistory");
        }
        else if (entryType === "rental" && targetType === "outstanding") {
          if (!item.rentalOutstandingId) throw new Error("rentalOutstandingId required");
          const row = media.rentalPayment.rentalOutstandingHistory.id(item.rentalOutstandingId);
          if (!row) throw new Error("rentalOutstandingHistory record not found");

          dueMonthLabel = row.dueMonth;
          cycleDateVal = null;
          amount = Number(row.baseRentOutstandingAmount || 0);

          if (item.paymentMode === "Online") {
            const siteTds = (media.landOwners || []).reduce((sum, o) => sum + Number(o.tdsAmount || 0), 0);
            amount -= siteTds;
          }

          row.paymentMode = item.paymentMode; row.utrNumber = item.utrNumber; row.isPaid = true; row.date = entryDate;
          row.remark = itemRemark; // ✅ NEW
          row.bankRefNo = itemBankRef;
          row.updatedBy = updatedBy; row.updatedAt = nowIST();
          media.markModified("rentalPayment");

          // ✅ Record outstanding rent in history bucket too
          const parsed = parseDueMonthLabel(dueMonthLabel);
          if (parsed) {
            const bYear = String(parsed.year);
            const bMonth = MONTH_NAMES[parsed.monthIdx];
            let yBucket = (media.ledgerHistory || []).find(y => y.year === bYear);
            if (!yBucket) { media.ledgerHistory.push({ year: bYear, months: [] }); yBucket = media.ledgerHistory[media.ledgerHistory.length - 1]; }
            let mBucket = yBucket.months.find(m => m.month === bMonth);
            if (!mBucket) { yBucket.months.push({ month: bMonth, entries: [] }); mBucket = yBucket.months[yBucket.months.length - 1]; }

            mBucket.entries.push({
              landOwnerId: owner._id, landOwnerName: owner.name, mediaName: media.mediaName, paymentFrequency: media.rentalPayment.paymentFrequency,
              netPayable: amount, rentalDueId: null, withGst: 2, month: dueMonthLabel, cycle: null,
              paymentMode: item.paymentMode, utrNumber: item.utrNumber, status: 1, date: entryDate, amount, updatedBy, updatedAt: nowIST(),
              isUtrEntry: false, remark: itemRemark, bankRefNo: itemBankRef // ✅ NEW
            });
            media.markModified("ledgerHistory");
          }
        }
        else if (entryType === "gst" && (targetType === "current" || targetType === "pastCycle")) {
          if (!item.rentalDueId) throw new Error("rentalDueId required");
          const rentalDue = media.rentalDue?.find(d => String(d._id) === String(item.rentalDueId));
          if (!rentalDue) throw new Error("rentalDue record not found");

          dueMonthLabel = rentalDue.dueMonth;
          cycleDateVal = rentalDue.dueDate;

          // ✅ IMPROVED — find existing row, looking for site-level placeholder if owner-specific row doesn't exist yet
          let row = media.gstBalanceHistory.find(g =>
            String(g.rentalDueId) === String(item.rentalDueId) &&
            String(g.ownerId || g.landOwnerId || "") === String(owner._id)
          );

          if (!row && Number(siteBillMode) === 1) {
            // In single bill mode, look for ANY placeholder for this month
            row = media.gstBalanceHistory.find(g =>
              g.dueMonth === dueMonthLabel &&
              !g.ownerId && !g.landOwnerId
            );
          }

          if (!row) {
            media.gstBalanceHistory.push({
              rentalDueId: item.rentalDueId, dueMonth: dueMonthLabel, cycle: cycleDateVal,
              gstAmount: Number(rentalDue.gstAmount || 0), isPaid: false, source: "owner",
              ownerId: owner._id, ownerName: owner.name, createdAt: nowIST(), createdBy: updatedBy
            });
            row = media.gstBalanceHistory[media.gstBalanceHistory.length - 1];
          } else {
            // Adopt the placeholder and ensure it matches the current face's ID
            if (!row.ownerId && !row.landOwnerId) {
              row.ownerId = owner._id;
              row.ownerName = owner.name;
              row.source = "owner";
              row.rentalDueId = item.rentalDueId;
            }
          }
          amount = Number(row.gstAmount || 0);
          row.paymentMode = item.paymentMode; row.utrNumber = item.utrNumber; row.isPaid = true; row.isUtrEntry = true;
          row.date = entryDate; row.updatedBy = updatedBy; row.updatedAt = nowIST();
          row.remark = itemRemark; // ✅ NEW
          row.bankRefNo = itemBankRef;
          media.markModified("gstBalanceHistory");

          if (targetType === "current") {
            media.withGst1Ledger.push({
              landOwnerId: owner._id, landOwnerName: owner.name, paymentMode: item.paymentMode, utrNumber: item.utrNumber,
              date: entryDate, status: 1, month: dueMonthLabel, cycle: cycleDateVal, rentalDueId: item.rentalDueId,
              amount, updatedBy, updatedAt: nowIST(), withGst: 1, isUtrEntry: true, remark: itemRemark, bankRefNo: itemBankRef // ✅ NEW
            });
            media.markModified("withGst1Ledger");
          }

          const parsed = parseDueMonthLabel(dueMonthLabel);
          const bYear = parsed ? String(parsed.year) : String(new Date(cycleDateVal).getUTCFullYear());
          const bMonth = parsed ? MONTH_NAMES[parsed.monthIdx] : MONTH_NAMES[new Date(cycleDateVal).getUTCMonth()];

          let yBucket = (media.ledgerHistory || []).find(y => y.year === bYear);
          if (!yBucket) { media.ledgerHistory.push({ year: bYear, months: [] }); yBucket = media.ledgerHistory[media.ledgerHistory.length - 1]; }
          let mBucket = yBucket.months.find(m => m.month === bMonth);
          if (!mBucket) { yBucket.months.push({ month: bMonth, entries: [] }); mBucket = yBucket.months[yBucket.months.length - 1]; }

          mBucket.entries.push({
            landOwnerId: owner._id, landOwnerName: owner.name, mediaName: media.mediaName, paymentFrequency: media.rentalPayment.paymentFrequency,
            netPayable: rentalDue.netPayable, rentalDueId: item.rentalDueId, withGst: 1, month: dueMonthLabel, cycle: cycleDateVal,
            paymentMode: item.paymentMode, utrNumber: item.utrNumber, status: 1, date: entryDate, amount, updatedBy, updatedAt: nowIST(),
            isUtrEntry: true, remark: itemRemark, bankRefNo: itemBankRef // ✅ NEW
          });
          media.markModified("ledgerHistory");
        }
        else if (entryType === "gst" && targetType === "outstanding") {
          if (!item.gstOutstandingId) throw new Error("gstOutstandingId required");
          const row = media.rentalPayment.gstOutstandingHistory.id(item.gstOutstandingId);
          if (!row) throw new Error("gstOutstandingHistory record not found");

          dueMonthLabel = row.dueMonth;
          amount = Number(row.gstOutStandingAmount || 0);
          row.paymentMode = item.paymentMode; row.utrNumber = item.utrNumber; row.isPaid = true; row.date = entryDate;
          row.remark = itemRemark; // ✅ NEW
          row.bankRefNo = itemBankRef;
          row.updatedBy = updatedBy; row.updatedAt = nowIST();
          media.markModified("rentalPayment");

          // ✅ Record outstanding GST in history bucket too
          const parsed = parseDueMonthLabel(dueMonthLabel);
          if (parsed) {
            const bYear = String(parsed.year);
            const bMonth = MONTH_NAMES[parsed.monthIdx];
            let yBucket = (media.ledgerHistory || []).find(y => y.year === bYear);
            if (!yBucket) { media.ledgerHistory.push({ year: bYear, months: [] }); yBucket = media.ledgerHistory[media.ledgerHistory.length - 1]; }
            let mBucket = yBucket.months.find(m => m.month === bMonth);
            if (!mBucket) { yBucket.months.push({ month: bMonth, entries: [] }); mBucket = yBucket.months[yBucket.months.length - 1]; }

            mBucket.entries.push({
              landOwnerId: owner._id, landOwnerName: owner.name, mediaName: media.mediaName, paymentFrequency: media.rentalPayment.paymentFrequency,
              netPayable: 0, rentalDueId: null, withGst: 1, month: dueMonthLabel, cycle: null,
              paymentMode: item.paymentMode, utrNumber: item.utrNumber, status: 1, date: entryDate, amount, updatedBy, updatedAt: nowIST(),
              isUtrEntry: true, remark: itemRemark, bankRefNo: itemBankRef // ✅ NEW
            });
            media.markModified("ledgerHistory");
          }
        }

        result.dueMonth = dueMonthLabel;
        result.amount = amount;
        totalAmountSaved += amount;
        savedEntries.push(result);
      }

      recomputePendingMonths(media);
      await media.save({ timestamps: false });

      // ✅ NEW — arrears / advance bill payments of this site
      for (const item of extraBillItems) {
        const r = await payExtraBillInBatch(mId, item, entryType, entryDate, updatedBy, batchData.remark, batchData.bankRefNo); // ✅ CHANGED — + batch remark
        if (r.status === "saved") totalAmountSaved += r.amount;
        savedEntries.push(r);
      }

      // ✅ NEW — Sync with OverDueHistory for bulk batch
      for (const item of normalSitePayments) {
          if (item.rentalDueId) {
              const resolvedWithGst = entryType === "gst" ? 1 : 2;
              await syncWithOverDueHistory(mId, item.rentalDueId, entryDate, resolvedWithGst, updatedBy);
          }
      }

    } catch (siteError) {
      console.error(`Site ${mId} error:`, siteError);
      savedEntries.push({ mediaId: mId, status: "failed", error: siteError.message });
    }
  }

  const sitesSucceeded = savedEntries.filter(e => e.status === "saved").length;
  const sitesFailed = savedEntries.filter(e => e.status === "failed").length;

  const breakdown = savedEntries.reduce((acc, e) => {
    if (e.status !== "saved") return acc;
    if (e.targetType === "current") acc.currentAmount += e.amount;
    else if (e.targetType === "pastCycle") acc.pastCycleAmount += e.amount;
    else if (e.targetType === "outstanding") acc.outstandingAmount += e.amount;
    // ✅ NEW — rent revision bills (by the bill's own type)
    else if (e.billType === "advance") acc.advanceAmount += e.amount;
    else if (e.billType === "arrears" || e.billType === "newBill") acc.arrearsAmount += e.amount;
    return acc;
  }, { currentAmount: 0, pastCycleAmount: 0, outstandingAmount: 0, arrearsAmount: 0, advanceAmount: 0 });

  const distinctMonths = [...new Set(savedEntries.filter(e => e.status === "saved").map(e => e.dueMonth).filter(Boolean))];
  const distinctUtrGroups = [...new Set(savedEntries.filter(e => e.status === "saved" && e.paymentMode === "Online" && e.utrNumber).map(e => `${e.utrNumber}_${entryDate.getUTCMonth() + 1}-${entryDate.getUTCFullYear()}`))];

  return {
    statusCode: (sitesFailed === 0) ? 201 : 207,
    message: (sitesFailed === 0) ? "Payment saved successfully" : `Payment saved with ${sitesFailed} failure(s)`,
    data: {
      siteBillMode: Number(siteBillMode), billGroupIds: distinctUtrGroups, entryType, date: formatDate(entryDate),
      savedEntries, totalAmountSaved, breakdown, distinctSitesCovered: distinctMediaIds.length,
      distinctMonthsCovered: distinctMonths, sitesSucceeded, sitesFailed
    }
  };
}

/**
 * ✅ NEW — Handler for multiple payment batches in a single array.
 */
async function handleMultiBatchLedgerEntry(req, res) {
  try {
    const batches = req.body;
    const batchResults = [];
    let totalAmountSavedOverall = 0;

    for (let i = 0; i < batches.length; i++) {
      try {
        const result = await executeBulkPaymentBatch(req, batches[i]);
        batchResults.push({ batchIndex: i, entryType: batches[i].entryType, status: "success", ...result });
        totalAmountSavedOverall += result.data.totalAmountSaved;
      } catch (batchError) {
        batchResults.push({
          batchIndex: i, entryType: batches[i].entryType, status: "failed",
          message: batchError.message || "Error processing batch",
          statusCode: batchError.statusCode || 500
        });
      }
    }

    const failedCount = batchResults.filter(b => b.status === "failed").length;
    const partialCount = batchResults.filter(b => b.statusCode === 207).length;

    return successResponse(res, failedCount === 0 ? "All payment batches processed successfully" : `Processed with ${failedCount} batch failure(s)`, {
      overallSummary: {
        totalBatchesProcessed: batches.length,
        batchesSucceeded: batches.length - failedCount,
        batchesFailed: failedCount,
        totalAmountSaved: totalAmountSavedOverall
      },
      batchResults
    }, (failedCount === 0 && partialCount === 0) ? 201 : 207);
  } catch (error) {
    console.error("handleMultiBatchLedgerEntry error:", error);
    return errorResponse(res, "Something went wrong while processing multiple batches", { error: error.message }, 500);
  }
}

async function runBulkLedgerEntry(req, res) {
  try {
    const result = await executeBulkPaymentBatch(req, req.body);
    return successResponse(res, result.message, result.data, result.statusCode);
  } catch (error) {
    console.error("runBulkLedgerEntry error:", error);
    return errorResponse(res, error.message || "Bulk ledger entry failed", null, error.statusCode || 500);
  }
}
// ✅ NEW — the rentalDue bill of a month for the ledger list. A site can hold
// one bill PER FACE for the same month (single-bill sites included); CMD
// approving one of them left the others pending, and `.find` by month picked
// whichever came first (status 3 one time, 1 the next). Prefer the most
// approved bill — same rule as landOwnerSiteFilter ("approved wins over a
// waiting duplicate"). One bill / equal statuses → same bill as before.
const RENTAL_DUE_STATUS_RANK = { 3: 3, 2: 2 };
// ✅ NEW — payment category a cycle was actually PAID in: when an owner's saved rent entries of that month
// cover the owner's share, the month keeps the mode(s) it was paid in (1 Cash, 2 Online, 3 Cash + Online)
// even if the owner's paymentCategory was changed later. null → not fully paid: the owner's current category.
// monthLabel null → [entries] are already that month's entries.
function paidCategoryForCycle(entries, owner, monthLabel = null) {
  const share = Number(owner?.shareAmount || 0);
  if (!owner || share <= 0) return null;
  const mine = (entries || []).filter(
    (e) =>
      e && !e.isVirtual && e.isUtrEntry !== true && (e.paymentMode === "Cash" || e.paymentMode === "Online") &&
      (monthLabel === null || e.dueMonth === monthLabel || e.month === monthLabel) &&
      (String(e.landOwnerId) === String(owner._id) ||
        (owner.landOwnerMasterId && String(e.landOwnerId) === String(owner.landOwnerMasterId)) ||
        (!e.landOwnerId && owner.name && e.landOwnerName === owner.name)),
  );
  if (!mine.length) return null;
  const paid = mine.reduce((sum, e) => sum + Number(e.amount || 0), 0);
  if (paid + 0.5 < share) return null;
  const modes = new Set(mine.map((e) => e.paymentMode));
  return modes.has("Cash") && modes.has("Online") ? 3 : modes.has("Cash") ? 1 : 2;
}

// ✅ NEW — a cycle's saved rent entries (live ledger + ledgerHistory, same sources as isOwnerModePaidForCycle),
// de-duplicated (a payment can be in both), then paidCategoryForCycle for this owner
function paidCategoryOfCycle(media, owner, cycleDate) {
  if (!media || !owner || !cycleDate) return null;
  const ist = new Date(new Date(cycleDate).getTime() + IST_OFFSET_MS);
  const monthName = MONTH_NAMES[ist.getUTCMonth()];
  const year = String(ist.getUTCFullYear());
  const label = `${monthName} ${year}`.toLowerCase();
  const live = (media.ledger || []).filter((e) => e && e.status === 1 && String(e.dueMonth || e.month || "").trim().toLowerCase() === label);
  const hist = (((media.ledgerHistory || []).find((y) => String(y.year) === year)?.months || [])
    .find((m) => String(m.month || "").toLowerCase() === monthName.toLowerCase())?.entries) || [];
  const seen = new Set();
  const entries = [...live, ...hist].filter((e) => {
    const key = `${e.landOwnerId}|${e.paymentMode}|${Number(e.amount || 0)}|${e.utrNumber || ""}|${e.date ? new Date(e.date).getTime() : ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return paidCategoryForCycle(entries, owner);
}

// ✅ NEW — owner as of a fully paid cycle: paid in a category other than the current one → that category, with
// the single paid mode carrying the whole share (1 Cash / 2 Online). Otherwise the owner unchanged.
function paidOwnerOfCycle(media, owner, cycleDate) {
  const pc = paidCategoryOfCycle(media, owner, cycleDate);
  if (pc === null || pc === Number(owner.paymentCategory || 1)) return owner;
  const share = Number(owner.shareAmount || 0);
  return {
    ...owner,
    paymentCategory: pc,
    cashAmount: pc === 1 ? share : pc === 3 ? owner.cashAmount : 0,
    onlineAmount: pc === 2 ? share : pc === 3 ? owner.onlineAmount : 0,
  };
}

function findRentalDueForMonth(rentalDue, dueMonth) {
  let best = null;
  for (const d of rentalDue || []) {
    if (d.dueMonth !== dueMonth) continue;
    if (!best || (RENTAL_DUE_STATUS_RANK[d.approvalStatus] || 0) > (RENTAL_DUE_STATUS_RANK[best.approvalStatus] || 0)) {
      best = d;
    }
  }
  return best || undefined;
}

// ✅ NEW — ledger-list cmdApproval: a CMD approved month is settled once every
// owner's required rent mode(s) are entered for that cycle AND, when GST is held
// (withGst 1), every GST row of that month is paid. Same rule as
// landowner/site-filter isCmdDueFullySettled (direct GST is paid with the rent).
function cmdDueSettledForLedger(mediaLike, owners, due) {
  const ownerList = owners || [];
  if (!due?.dueDate || ownerList.length === 0) return false;
  const cycleDate = new Date(due.dueDate);
  if (Number.isNaN(cycleDate.getTime())) return false;
  const isRentPaid = ownerList.every((owner) =>
    getRequiredModesShared(Number(owner.paymentCategory || 1)).every((mode) => isOwnerModePaidForCycle(mediaLike, owner, mode, cycleDate)),
  );
  if (!isRentPaid) return false;
  if (Number(due.withGst) === 1) {
    const gstRows = (mediaLike.gstBalanceHistory || []).filter((r) => r.dueMonth === due.dueMonth);
    return gstRows.every((r) => r.isPaid || (r.utrNumber && String(r.utrNumber).trim() !== ""));
  }
  return true;
}

exports.listMediaByLedger = async (req, res) => {
  try {
    const {
      pageNumber = 1,
      count = 10,
      search,
      status,
      dateRange,
      currentMonth,
      isPending,
      isGstPending,
      isTdsPending,
      landOwnerMasterId, // ✅ NEW
      mediaId, // ✅ NEW
      city,
      totalLedgerAmount, // ✅ NEW
      totalLedgerGstAmount, // ✅ NEW
      totalLedgerPendingAmount, // ✅ NEW
      totalGstPendingAmount, // ✅ NEW
      cmdApproval, // ✅ NEW — 1: CMD approved bills whose payment is not entered yet
      paymentInfoStatus, // ✅ NEW — 1: Yet to Payment / 2: Completed (rows with payment details)
    } = req.body;
    // ✅ NEW — row filters (ledger[] / gstBalanceHistory[] rows): every site is built,
    // filtered by its rows, then paged. Not sent → unchanged.
    const wantCmdApprovalRows = Number(cmdApproval) === 1;
    const wantPaymentInfoStatus = [1, 2, 3, 4].includes(Number(paymentInfoStatus)) ? Number(paymentInfoStatus) : null; // ✅ CHANGED — + 3 Partial Paid (rent or GST paid, not both), 4 Unpaid (nothing paid)
    const rowFilterMode = wantCmdApprovalRows || wantPaymentInfoStatus !== null;

    const pageNumbers = parseInt(pageNumber) || 1;
    const pageSize = parseInt(count) || 10;

    const filter = { "mediaDetails.status": 1 };
    if (!(Array.isArray(req.body.mediaId) && req.body.mediaId.length > 0)) {
      filter.rentalStatus = 3;
    }

    if (search) {
      filter.$or = [
        { "mediaDetails.mediaName": { $regex: search, $options: "i" } },
        { "mediaDetails.mediaCode": { $regex: search, $options: "i" } },
        { "landOwners.name": { $regex: search, $options: "i" } }, // ✅ NEW — landowner name
      ];
    }
if (city) {
      if (Array.isArray(city)) {
        filter["mediaDetails.city"] = {
          $in: city.map((c) => new RegExp(`^${escapeRegex(String(c).trim())}$`, "i")),
        };
      } else {
        filter["mediaDetails.city"] = new RegExp(`^${escapeRegex(String(city).trim())}$`, "i");
      }
    }
    // ✅ NEW — mediaId[] filter
    if (Array.isArray(mediaId) && mediaId.length > 0) {
      const validMediaIds = mediaId.filter((id) =>
        mongoose.Types.ObjectId.isValid(id),
      );
      if (validMediaIds.length !== mediaId.length) {
        return errorResponse(
          res,
          "mediaId array contains an invalid ObjectId",
          null,
          400,
        );
      }
      filter._id = {
        $in: validMediaIds.map((id) => new mongoose.Types.ObjectId(id)),
      };
    }

    if (Array.isArray(landOwnerMasterId) && landOwnerMasterId.length > 0) {
      const validOwnerIds = landOwnerMasterId.filter((id) =>
        mongoose.Types.ObjectId.isValid(id),
      );
      if (validOwnerIds.length !== landOwnerMasterId.length) {
        return errorResponse(
          res,
          "landOwnerMasterId array contains an invalid ObjectId",
          null,
          400,
        );
      }
      filter["landOwners.landOwnerMasterId"] = {
        $in: validOwnerIds.map((id) => new mongoose.Types.ObjectId(id)),
      };
    }

    // ✅ NEW — snapshot the base filter BEFORE any status-specific (0-5)
    // conditions get merged into `filter`. This is used ONLY for the
    // overallPastMonthPendingCount query below, so that count stays
    // constant no matter what `status` value is passed in the request.
    const baseFilterForOverallCounts = { ...filter };

    let tdsStatusFilter = null;
    if (status !== undefined && status !== null && status !== "") {
      const statusNum = Number(status);
      if ([4, 5].includes(statusNum)) {
        tdsStatusFilter = statusNum;
      }
    }

    if (status !== undefined && status !== null && status !== "") {
      const statusNum = Number(status);
      if (![0, 1, 2, 3, 4, 5].includes(statusNum)) {
        return errorResponse(
          res,
          "status must be one of 0 (Not approve), 1 (Approve), 2 (GST Pending), 3 (GST Completed), 4 (TDS Pending), 5 (TDS Completed)",
          null,
          400,
        );
      }
      if (statusNum === 1) {
        filter["ledger"] = {
          $exists: true,
          $not: { $size: 0 },
          $elemMatch: { status: 1 },
        };
      } else if (statusNum === 0) {
        if (!filter.$and) filter.$and = [];
        filter.$and.push({
          $or: [
            { ledger: { $exists: false } },
            { ledger: { $size: 0 } },
            { "ledger.status": 0 },
          ],
        });
      } else if (statusNum === 2) {
        filter["gstBalanceHistory"] = {
          $exists: true,
          $not: { $size: 0 },
          $elemMatch: { isPaid: false },
        };
      } else if (statusNum === 3) {
        filter["gstBalanceHistory"] = {
          $exists: true,
          $not: { $size: 0 },
          $all: [{ $elemMatch: { isPaid: true, utrNumber: { $ne: "" } } }],
        };
        filter["gstBalanceHistory.isPaid"] = { $ne: false };
        filter["gstBalanceHistory.utrNumber"] = { $ne: "" };
      }
    }

    const validateMonthYear = (monthYear) =>
      /^(0[1-9]|1[0-2])-([0-9]{4})$/.test(monthYear);

    const getMonthDateRange = (monthYear) => {
      const [month, year] = monthYear.split("-").map(Number);
      const startDate = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0));
      const endDate = new Date(Date.UTC(year, month, 0, 23, 59, 59, 999));
      return { startDate, endDate };
    };

    let requestedMonthRange = null;
    let requestedMonthYearParsed = null; // ✅ NEW — for getCurrentBillDate

    const isPendingFilter = Number(isPending) === 1;
    const isGstPendingFilter = Number(isGstPending) === 1;
    const isTdsPendingFilter = Number(isTdsPending) === 1;

    const isTotalLedgerAmountFilter = Number(totalLedgerAmount) === 1;
    const isTotalLedgerGstAmountFilter = Number(totalLedgerGstAmount) === 1;
    const isTotalLedgerPendingAmountFilter = Number(totalLedgerPendingAmount) === 1;
    const isTotalGstPendingAmountFilter = Number(totalGstPendingAmount) === 1;

    let isPendingExplicitCutoff = null;
    const refMonthYear = dateRange || currentMonth || null;
    if (refMonthYear) {
      if (!validateMonthYear(refMonthYear)) {
        return errorResponse(
          res,
          "Invalid format. Use MM-YYYY format (e.g., 07-2026)",
          null,
          400,
        );
      }
      const [refMonth, refYear] = refMonthYear.split("-").map(Number);
      isPendingExplicitCutoff = { year: refYear, monthIndex: refMonth - 1 };

      const { startDate, endDate } = getMonthDateRange(refMonthYear);
      requestedMonthRange = { startDate, endDate };
    }
    if (currentMonth) {
      requestedMonthYearParsed = parseMonthYearParam(currentMonth); // ✅ NEW
    }

    const skip = (pageNumbers - 1) * pageSize;
    const needsFullFetchForTdsFilter = tdsStatusFilter !== null;
      const needsFullFetch =
      needsFullFetchForTdsFilter ||
      isPendingFilter ||
      isGstPendingFilter ||
      isTdsPendingFilter ||
      isTotalLedgerAmountFilter ||
      isTotalLedgerGstAmountFilter ||
      isTotalLedgerPendingAmountFilter ||
      isTotalGstPendingAmountFilter ||
      !!isPendingExplicitCutoff ||
      rowFilterMode; // ✅ NEW — rows filtered after the build

    const MONTH_NAME_TO_INDEX_FOR_HELPER = MONTH_NAMES.reduce(
      (acc, name, idx) => {
        acc[name.toLowerCase()] = idx;
        return acc;
      },
      {},
    );

    function hasAnyPastMonthPending(mediaObj, explicitCutoff) {
      let referenceYear = null;
      let referenceMonthIndex = null;

      if (explicitCutoff) {
        referenceYear = explicitCutoff.year;
        referenceMonthIndex = explicitCutoff.monthIndex;
      } else {
        const referenceDateRaw =
          mediaObj.rentalPayment?.lastBillPaidDate ||
          mediaObj.rentalPayment?.nextBillingDate ||
          null;
        if (referenceDateRaw) {
          const refDate = new Date(referenceDateRaw);
          referenceYear = refDate.getUTCFullYear();
          referenceMonthIndex = refDate.getUTCMonth();
        }
      }

      if (referenceYear === null) return false;

      const savedLedgerMonthKeys = new Set();
      (mediaObj.ledgerHistory || []).forEach((yearBucket) => {
        (yearBucket.months || []).forEach((monthBucket) => {
          const monthIdx =
            MONTH_NAME_TO_INDEX_FOR_HELPER[monthBucket.month.toLowerCase()];
          const entries = monthBucket.entries || [];

          // ✅ REFACTORED — identify Rent entries by isUtrEntry (fallback to status if missing)
          const rentEntries = entries.filter((e) => e.isUtrEntry !== true && e.paymentMode);

          const allOwnersComplete =
            (mediaObj.landOwners || []).length > 0 &&
            (mediaObj.landOwners || []).every((owner) => {
              const ownerEntries = rentEntries.filter(
                (e) => String(e.landOwnerId) === String(owner._id),
              );
              const hasCash = ownerEntries.some(
                (e) => e.paymentMode === "Cash",
              );
              const hasOnline = ownerEntries.some(
                (e) => e.paymentMode === "Online",
              );
              const paymentCategory = paidCategoryForCycle(ownerEntries, owner) ?? Number(owner.paymentCategory || 1); // ✅ NEW — fully paid month keeps its paid mode(s)
              if (paymentCategory === 1) return hasCash;
              if (paymentCategory === 2) return hasOnline;
              if (paymentCategory === 3) return hasCash && hasOnline;
              return hasCash || hasOnline;
            });

          if (allOwnersComplete) {
            savedLedgerMonthKeys.add(`${yearBucket.year}-${monthIdx}`);
          }
        });
      });

      const neededMonthKeys = new Set();

      if (Array.isArray(mediaObj.rentalDue)) {
        mediaObj.rentalDue.forEach((due) => {
          if (!due.dueDate) return;
          const d = new Date(due.dueDate);
          if (isNaN(d.getTime())) return;
          neededMonthKeys.add(`${d.getUTCFullYear()}-${d.getUTCMonth()}`);
        });
      }

      if (mediaObj.rentalPayment?.lastBillPaidDate) {
        const d = new Date(mediaObj.rentalPayment.lastBillPaidDate);
        if (!isNaN(d.getTime())) {
          neededMonthKeys.add(`${d.getUTCFullYear()}-${d.getUTCMonth()}`);
        }
      }

      (mediaObj.ledgerHistory || []).forEach((yearBucket) => {
        (yearBucket.months || []).forEach((monthBucket) => {
          const monthIdx =
            MONTH_NAME_TO_INDEX_FOR_HELPER[monthBucket.month.toLowerCase()];
          neededMonthKeys.add(`${yearBucket.year}-${monthIdx}`);
        });
      });

      for (const key of neededMonthKeys) {
        const [yrStr, monthIdxStr] = key.split("-");
        const yr = Number(yrStr);
        const monthIdx = Number(monthIdxStr);

        const isBeforeReference =
          yr < referenceYear ||
          (yr === referenceYear && monthIdx < referenceMonthIndex);

        if (isBeforeReference && !savedLedgerMonthKeys.has(key)) {
          return true;
        }
      }

      return false;
    }

    // ✅ PERF — every active site is downloaded ONCE (was up to 3 times: page
    // results + overall pending docs + global docs). The global docs (same
    // query { "mediaDetails.status": 1 }) are fetched first with the fields
    // of all three; results / overallPendingDocs keep their own filter, sort,
    // skip, limit (ids only) and get exactly their old fields from those docs
    // as mongoose documents (same as before). Calculations unchanged.
    const LEDGER_LIST_RESULT_FIELDS =
      "mediaDetails gstApplicableFlag rentalStatus rentalPayment gstBalanceHistory tdsBalanceHistory landOwners ledger withGst1Ledger ledgerHistory rentalDue pendingMonths appraisal createdAt updatedAt";
    const LEDGER_LIST_OVERALL_FIELDS =
      "gstApplicableFlag rentalPayment ledgerHistory landOwners rentalDue gstBalanceHistory tdsBalanceHistory ledger mediaDetails appraisal";
    const LEDGER_LIST_GLOBAL_FIELDS =
      "status gstApplicableFlag mediaDetails updatedAt rentalPayment landOwners ledger ledgerHistory gstBalanceHistory rentalDue rentalDueEntries";
    const globalBaseDocs = await Media.find(
      { "mediaDetails.status": 1 },
      [...new Set(`${LEDGER_LIST_GLOBAL_FIELDS} ${LEDGER_LIST_RESULT_FIELDS} ${LEDGER_LIST_OVERALL_FIELDS}`.split(" "))].join(" "),
    ).lean();
    const [results, totalCount, overallPendingDocs] = await Promise.all([
      needsFullFetch
        ? findFromBaseDocs(Media, filter, LEDGER_LIST_RESULT_FIELDS, globalBaseDocs, { sort: { updatedAt: -1, _id: -1 }, hydrate: true })
        : findFromBaseDocs(Media, filter, LEDGER_LIST_RESULT_FIELDS, globalBaseDocs, { sort: { updatedAt: -1, _id: -1 }, skip, limit: pageSize, hydrate: true }),
      Media.countDocuments(filter),
      findFromBaseDocs(Media, baseFilterForOverallCounts, LEDGER_LIST_OVERALL_FIELDS, globalBaseDocs, { hydrate: true }),
    ]);
    // global docs: only their own old fields (same as the old find below)
    const globalFieldSet = new Set(["_id", ...LEDGER_LIST_GLOBAL_FIELDS.split(" ")]);
    globalBaseDocs.forEach((d) => Object.keys(d).forEach((k) => { if (!globalFieldSet.has(k)) delete d[k]; }));
    const ownerMasterIdsInResults = [
      ...new Set(
        results.flatMap((m) =>
          (m.landOwners || [])
            .filter((o) => o.landOwnerMasterId)
            .map((o) => String(o.landOwnerMasterId)),
        ),
      ),
    ];
    const allMediaSharingOwners = ownerMasterIdsInResults.length
      ? await Media.find({
          "landOwners.landOwnerMasterId": {
            $in: ownerMasterIdsInResults.map(
              (id) => new mongoose.Types.ObjectId(id),
            ),
          },
        })
          .select(
            "mediaDetails landOwners._id landOwners.landOwnerMasterId landOwners.paymentCategory landOwners.shareAmount landOwners.cashAmount landOwners.onlineAmount landOwners.updatedAt" +
              // ✅ NEW — each linked site's own bank details (bank account used on that site)
              " landOwners.bankAccountId landOwners.bankName landOwners.ifsc landOwners.accountNumber landOwners.bankPassbook landOwners.cancelCheckLeaf",
          )
          .lean()
      : [];
    let overallGstPendingAmount = 0;
    let overallPastMonthPendingCount = 0;
    const MONTH_NAME_TO_INDEX = MONTH_NAMES.reduce((acc, name, idx) => {
      acc[name.toLowerCase()] = idx;
      return acc;
    }, {});

    overallPastMonthPendingCount = overallPendingDocs.reduce((cnt, doc) => {
      const obj = doc.toObject();
      return hasAnyPastMonthPending(obj, isPendingExplicitCutoff)
        ? cnt + 1
        : cnt;
    }, 0);

for (const media of results) {
      await ensureRentalDueForCycles(media, requestedMonthYearParsed, req.user?.userName || "Admin");
    }

    const mediaListData = results.map((media) => {
      const mediaObj = media.toObject();

      const inRequestedMonth = (date) => {
        if (!requestedMonthRange || !date) return true;
        const d = new Date(date);
        return (
          d >= requestedMonthRange.startDate && d <= requestedMonthRange.endDate
        );
      };

      const siteLiveCycleDate =
        mediaObj.rentalPayment?.lastBillPaidDate ||
        mediaObj.rentalPayment?.nextBillingDate;

      let isPendingAcrossPastMonths = false;
      let earliestPendingMonthKey = null;
      let allPendingMonthKeys = [];
      let pastMonthPendingCount = 0;
      {
        let referenceYear = null;
        let referenceMonthIndex = null;

        if (isPendingExplicitCutoff) {
          referenceYear = isPendingExplicitCutoff.year;
          referenceMonthIndex = isPendingExplicitCutoff.monthIndex;
        } else {
          const referenceDateRaw =
            mediaObj.rentalPayment?.lastBillPaidDate ||
            mediaObj.rentalPayment?.nextBillingDate ||
            null;
          if (referenceDateRaw) {
            const refDate = new Date(referenceDateRaw);
            referenceYear = refDate.getUTCFullYear();
            referenceMonthIndex = refDate.getUTCMonth();
          }
        }

        if (referenceYear !== null) {
          const savedLedgerMonthKeys = new Set();
          (mediaObj.ledgerHistory || []).forEach((yearBucket) => {
            (yearBucket.months || []).forEach((monthBucket) => {
              const monthIdx = MONTH_NAMES.findIndex(
                (m) => m.toLowerCase() === monthBucket.month.toLowerCase(),
              );
              const entries = monthBucket.entries || [];

              // ✅ FIXED — Only trust withGst: 2 (Direct to Owner) if owner has appraised (3).
              const monthLabel = `${monthBucket.month} ${yearBucket.year}`;
              const matchedDue = findRentalDueForMonth(mediaObj.rentalDue, monthLabel);
              const isApproved = Number(matchedDue?.approvalStatus) === 3;

              const gst2Entries = entries.filter((e) => {
                  if (Number(e.withGst) === 2) return isApproved;
                  return false;
              });

              const allOwnersComplete =
                (mediaObj.landOwners || []).length > 0 &&
                (mediaObj.landOwners || []).every((owner) => {
                  const ownerEntries = gst2Entries.filter(
                    (e) => String(e.landOwnerId) === String(owner._id),
                  );
                  const hasCash = ownerEntries.some(
                    (e) => e.paymentMode === "Cash",
                  );
                  const hasOnline = ownerEntries.some(
                    (e) => e.paymentMode === "Online",
                  );
                  const paymentCategory = paidCategoryForCycle(ownerEntries, owner) ?? Number(owner.paymentCategory || 1); // ✅ NEW — fully paid month keeps its paid mode(s)
                  if (paymentCategory === 1) return hasCash;
                  if (paymentCategory === 2) return hasOnline;
                  if (paymentCategory === 3) return hasCash && hasOnline;
                  return hasCash || hasOnline;
                });

              if (allOwnersComplete) {
                savedLedgerMonthKeys.add(`${yearBucket.year}-${monthIdx}`);
              }
            });
          });

          const neededMonthKeys = new Set();

          if (Array.isArray(mediaObj.rentalDue)) {
            mediaObj.rentalDue.forEach((due) => {
              if (!due.dueDate) return;
              const d = new Date(due.dueDate);
              if (isNaN(d.getTime())) return;
              neededMonthKeys.add(`${d.getUTCFullYear()}-${d.getUTCMonth()}`);
            });
          }

          if (mediaObj.rentalPayment?.lastBillPaidDate) {
            const d = new Date(mediaObj.rentalPayment.lastBillPaidDate);
            if (!isNaN(d.getTime())) {
              neededMonthKeys.add(`${d.getUTCFullYear()}-${d.getUTCMonth()}`);
            }
          }

          (mediaObj.ledgerHistory || []).forEach((yearBucket) => {
            (yearBucket.months || []).forEach((monthBucket) => {
              const monthIdx = MONTH_NAMES.findIndex(
                (m) => m.toLowerCase() === monthBucket.month.toLowerCase(),
              );
              neededMonthKeys.add(`${yearBucket.year}-${monthIdx}`);
            });
          });

          const pendingKeys = [];
          for (const key of neededMonthKeys) {
            const [yrStr, monthIdxStr] = key.split("-");
            const yr = Number(yrStr);
            const monthIdx = Number(monthIdxStr);

            const isBeforeReference =
              yr < referenceYear ||
              (yr === referenceYear && monthIdx < referenceMonthIndex);

            if (isBeforeReference && !savedLedgerMonthKeys.has(key)) {
              pendingKeys.push({ key, yr, monthIdx });
            }
          }

          pendingKeys.sort((a, b) => a.yr - b.yr || a.monthIdx - b.monthIdx);

          if (pendingKeys.length > 0) {
            isPendingAcrossPastMonths = true;
            earliestPendingMonthKey = pendingKeys[0];
            allPendingMonthKeys = pendingKeys;
            pastMonthPendingCount = pendingKeys.length;
          }
        }
      }

      let pendingMonths = Array.isArray(mediaObj.pendingMonths)
        ? repricePendingMonths(mediaObj, mediaObj.pendingMonths)
        : [];

      if (pendingMonths.length === 0 && allPendingMonthKeys.length > 0) {
        pendingMonths = [];

        allPendingMonthKeys.forEach((pendingMonth) => {
          const targetYear = String(pendingMonth.yr);
          const targetMonthName = MONTH_NAMES[pendingMonth.monthIdx];
          const targetMonthLabel = `${targetMonthName} ${pendingMonth.yr}`;
          const pendingCycleDate = new Date(
            Date.UTC(pendingMonth.yr, pendingMonth.monthIdx, 1),
          );

          const yearBucket = (mediaObj.ledgerHistory || []).find(
            (y) => String(y.year).trim() === targetYear,
          );
          const monthBucket = yearBucket?.months.find(
            (m) => m.month.toLowerCase() === targetMonthName.toLowerCase(),
          );
          const monthEntries = monthBucket?.entries || [];
          const gst2Entries = monthEntries.filter((e) => e.withGst === 2);

          const owners = [];

          // ✅ FIXED — owner amounts as of this month (appraisal-aware)
          landOwnersAsOfDate(mediaObj, pendingCycleDate).forEach((owner) => {
            const paymentCategory = Number(owner.paymentCategory || 1);
            const ownerEntries = gst2Entries.filter(
              (e) => String(e.landOwnerId) === String(owner._id),
            );
            const cashEntry = ownerEntries.some(
              (e) => e.paymentMode === "Cash",
            );
            const onlineEntry = ownerEntries.some(
              (e) => e.paymentMode === "Online",
            );
            const ownerCashAmount =
              paymentCategory === 3
                ? Number(owner.cashAmount || 0)
                : Number(owner.shareAmount || 0);
            const ownerOnlineAmount =
              paymentCategory === 3
                ? Number(owner.onlineAmount || 0)
                : Number(owner.shareAmount || 0);
            if (paymentCategory === 1) {
              if (!cashEntry) {
                owners.push({
                  landOwnerId: owner._id,
                  landOwnerName: owner.name,
                  paymentCategory,
                  paymentMode: "Cash",
                  cashAmount: ownerCashAmount,
                  cashEntry,
                  pendingType: "cashPending",
                });
              }
            } else if (paymentCategory === 2) {
              if (!onlineEntry) {
                owners.push({
                  landOwnerId: owner._id,
                  landOwnerName: owner.name,
                  paymentCategory,
                  paymentMode: "Online",
                  onlineAmount: ownerOnlineAmount,
                  onlineEntry,
                  pendingType: "onlinePending",
                });
              }
            } else if (paymentCategory === 3) {
              if (!cashEntry) {
                owners.push({
                  landOwnerId: owner._id,
                  landOwnerName: owner.name,
                  paymentCategory,
                  paymentMode: "Cash",
                  cashAmount: ownerCashAmount,
                  cashEntry,
                  pendingType: "cashPending",
                });
              }
              if (!onlineEntry) {
                owners.push({
                  landOwnerId: owner._id,
                  landOwnerName: owner.name,
                  paymentCategory,
                  paymentMode: "Online",
                  onlineAmount: ownerOnlineAmount,
                  onlineEntry,
                  pendingType: "onlinePending",
                });
              }
            }
          });

          if (owners.length > 0) {
            pendingMonths.push({
              month: targetMonthLabel,
              cycle: pendingCycleDate,
              owners,
            });
          }
        });
      }
      {
        let referenceYear = null;
        let referenceMonthIndex = null;

        if (isPendingExplicitCutoff) {
          referenceYear = isPendingExplicitCutoff.year;
          referenceMonthIndex = isPendingExplicitCutoff.monthIndex;
        } else {
          const referenceDateRaw =
            mediaObj.rentalPayment?.lastBillPaidDate ||
            mediaObj.rentalPayment?.nextBillingDate ||
            null;
          if (referenceDateRaw) {
            const refDate = new Date(referenceDateRaw);
            referenceYear = refDate.getUTCFullYear();
            referenceMonthIndex = refDate.getUTCMonth();
          }
        }

        if (referenceYear !== null) {
          pendingMonths = pendingMonths.filter((pm) => {
            const parts = pm.month.trim().split(/\s+/);
            const pmMonthName = parts[0];
            const pmYear = Number(parts[1]);
            const pmMonthIdx = MONTH_NAMES.findIndex(
              (m) => m.toLowerCase() === pmMonthName.toLowerCase(),
            );
            if (pmMonthIdx === -1 || isNaN(pmYear)) return true;

            const isStrictlyBeforeReference =
              pmYear < referenceYear ||
              (pmYear === referenceYear && pmMonthIdx < referenceMonthIndex);

            return isStrictlyBeforeReference;
          });
        }
      }

      const isSiteCurrentLiveCycleMonth =
        requestedMonthRange &&
        siteLiveCycleDate &&
        (() => {
          const d = new Date(siteLiveCycleDate);
          return (
            d.getUTCFullYear() ===
              requestedMonthRange.startDate.getUTCFullYear() &&
            d.getUTCMonth() === requestedMonthRange.startDate.getUTCMonth()
          );
        })();

      let gst2SourceEntries;
      let gst1SourceEntries;
      let monthHistoryEntries = [];

      if (requestedMonthRange) {
        const requestedMonthName =
          MONTH_NAMES[requestedMonthRange.startDate.getUTCMonth()];
        const requestedYear = String(
          requestedMonthRange.startDate.getUTCFullYear(),
        );

        const yearBucket = (mediaObj.ledgerHistory || []).find(
          (y) => String(y.year).trim() === requestedYear,
        );
        const monthBucket = yearBucket?.months.find(
          (m) =>
            String(m.month).trim().toLowerCase() ===
            requestedMonthName.toLowerCase(),
        );

        monthHistoryEntries = [...(monthBucket?.entries || [])].sort(
          (a, b) => new Date(b.updatedAt) - new Date(a.updatedAt),
        );

        if (isSiteCurrentLiveCycleMonth) {
          gst2SourceEntries = (mediaObj.ledger || []).filter((e) => e && e.isUtrEntry !== true);
          gst1SourceEntries = (mediaObj.withGst1Ledger || []).filter((e) => e && e.isUtrEntry === true);
        } else {
          const allMonthEntries = monthBucket?.entries || [];
          // ✅ REFACTORED — separation by entry type (Rent vs GST) rather than withGst value
          gst2SourceEntries = allMonthEntries.filter((e) => e.isUtrEntry !== true);
          gst1SourceEntries = allMonthEntries.filter((e) => e.isUtrEntry === true);
        }
      } else {
        gst2SourceEntries = (mediaObj.ledger || []).filter((e) => e && e.isUtrEntry !== true);
        gst1SourceEntries = (mediaObj.withGst1Ledger || []).filter((e) => e && e.isUtrEntry === true);
      }

      const dedupeByKey = (entries, getKey) => {
        const withPos = entries.map((entry, pos) => ({ entry, pos }));
        const sorted = withPos.sort(
          (a, b) => new Date(b.entry.updatedAt) - new Date(a.entry.updatedAt),
        );
        const seen = new Set();
        const deduped = [];
        for (const { entry, pos } of sorted) {
          const key = getKey(entry, pos);
          if (!seen.has(key)) {
            seen.add(key);
            deduped.push(entry);
          }
        }
        return deduped;
      };

      const gst2Key = (entry, pos) =>
        entry.index !== undefined && entry.index !== null
          ? `idx_${entry.index}`
          : entry._id
            ? `id_${String(entry._id)}`
            : `pos_${pos}`;

      const gst1Key = (entry, pos) =>
        entry.rentalDueId
          ? `rd_${String(entry.rentalDueId)}`
          : entry.landOwnerId
            ? `owner_${String(entry.landOwnerId)}_${entry.month || ""}`
            : entry._id
              ? `id_${String(entry._id)}`
              : `pos_${pos}`;

      let latestLedger = [];
      let withGst1Ledger = [];

      if (isPendingFilter && earliestPendingMonthKey) {
        const targetYear = String(earliestPendingMonthKey.yr);
        const targetMonthName = MONTH_NAMES[earliestPendingMonthKey.monthIdx];

        const yearBucket = (mediaObj.ledgerHistory || []).find(
          (y) => String(y.year).trim() === targetYear,
        );
        const monthBucket = yearBucket?.months.find(
          (m) => m.month.toLowerCase() === targetMonthName.toLowerCase(),
        );
        const monthEntries = monthBucket?.entries || [];

        // ✅ REFACTORED — separation by entry type (Rent vs GST) rather than withGst value
        latestLedger = monthEntries.filter((e) => e.isUtrEntry !== true);
        withGst1Ledger = monthEntries.filter((e) => e.isUtrEntry === true);
      } else {
        const sourcedFromLiveLedger =
          !requestedMonthRange || isSiteCurrentLiveCycleMonth;

        if (gst2SourceEntries.length > 0) {
          const monthScoped = requestedMonthRange
            ? gst2SourceEntries
            : gst2SourceEntries.filter((entry) => inRequestedMonth(entry.date));
          latestLedger = sourcedFromLiveLedger
            ? [...monthScoped].sort(
                (a, b) => new Date(b.updatedAt) - new Date(a.updatedAt),
              )
            : dedupeByKey(monthScoped, gst2Key);
        }

        if (gst1SourceEntries.length > 0) {
          const monthScoped = requestedMonthRange
            ? gst1SourceEntries
            : gst1SourceEntries.filter((entry) => inRequestedMonth(entry.date));
          withGst1Ledger = sourcedFromLiveLedger
            ? [...monthScoped].sort(
                (a, b) => new Date(b.updatedAt) - new Date(a.updatedAt),
              )
            : dedupeByKey(monthScoped, gst1Key);
        }
      }

      // ✅ NEW — build one Cash + one Online virtual row (or just the required
      // mode, per paymentCategory) for EVERY owner-approved rentalDue that has
      // no matching real ledger entry yet. Sourced directly from rentalDue
      // (dueMonth, dueDate, _id, cashAmount, onlineAmount) rather than
      // pendingMonths, so each row carries the exact rentalDueId + per-month
      // cash/online split to save against.
      latestLedger = latestLedger.map((entry) => {
        // ✅ NEW — attach cashAmount/onlineAmount to real (already-saved)
        // ledger rows too, sourced the same way as the virtual placeholder
        // rows below: rentalDue.cashAmount/onlineAmount first, falling
        // back to the landOwner's configured cashAmount/onlineAmount.
        // ✅ FIXED — price the row by its own month (appraisal-aware)
        const entryAmtMedia = mediaAsOfDate(
          mediaObj,
          entry.cycle || dueMonthLabelToDate(entry.dueMonth || entry.month),
        );
        const matchedOwnerForAmt = (entryAmtMedia.landOwners || []).find(
          (o) => String(o._id) === String(entry.landOwnerId),
        );
        const paymentCategory = Number(
          matchedOwnerForAmt?.paymentCategory || 1,
        );

        // ✅ ADDED — rentalDueApprovalStatus must ALWAYS be present on
        // every ledger entry, real or virtual — this line was the gap.
        // dueVirtualEntries (below) and the history-matched branch
        // already set this field, but entries sourced straight from
        // the live mediaObj.ledger array (the most common case — this
        // is the FIRST place any entry gets shaped) never had it
        // attached at all, so the key silently disappeared depending
        // on which code path produced a given row. Resolved the same
        // way those other two spots do: match this entry's own
        // dueMonth against mediaObj.rentalDue[] and read
        // approvalStatus from there, defaulting to 0 if no match.
        const dueMonthForMatch = entry.dueMonth || entry.month || null;
        const matchedDueForApproval = findRentalDueForMonth(mediaObj.rentalDue, dueMonthForMatch);

        // ✅ FIXED — Only trust withGst: 2 (Direct to Owner) if owner has appraised (3).
        let resolvedWithGst =
          entry.withGst ?? (matchedDueForApproval?.approvalStatus === 3 ? (matchedDueForApproval?.withGst ?? 0) : 0);
        if (Number(resolvedWithGst) === 2 && Number(matchedDueForApproval?.approvalStatus) !== 3) {
            resolvedWithGst = 1; // Fallback to tracked GST until appraisal.
        }

        // ✅ Calculate expected GST amount to show even if withGst is 0
        let resolvedGstAmount = 0;
        if (Number(resolvedWithGst) === 1) {
          resolvedGstAmount = Number(matchedDueForApproval?.gstAmount || 0);
        }

        // ✅ FIXED — if withGst is 1 but amount is still 0 (common for virtual rows),
        // OR if withGst is 0 (Pending), infer the potential amount from site/owner settings.
        if (resolvedGstAmount === 0 && (Number(resolvedWithGst) === 1 || Number(resolvedWithGst) === 0)) {
           // Infer potential GST amount for pending display or missing value
           let gstFlag = Number(mediaObj.gstApplicableFlag || 0);
           if (gstFlag === 0) {
               const siteGst = Number(mediaObj.rentalPayment?.gstApplicable) === 1;
               const ownerGst = (mediaObj.landOwners || []).some((o) => Number(o.gstApplicable) === 1);
               if (ownerGst) gstFlag = 2;
               else if (siteGst) gstFlag = 1;
           }

           if (gstFlag === 1 || (gstFlag === 2 && Number(entryAmtMedia.rentalPayment?.gstAmount || 0) > 0)) {
               // ✅ UPDATED — fallback to site-level share if owner amount is missing
               const ownerCount = (mediaObj.landOwners || []).length || 1;
               resolvedGstAmount = Number(entryAmtMedia.rentalPayment?.gstAmount || 0) / ownerCount;
           } else {
               resolvedGstAmount = (entryAmtMedia.landOwners || []).filter(o => String(o._id) === String(entry.landOwnerId)).reduce((sum, o) => sum + Number(o.gstAmount || 0), 0);
           }
        }

        return {
          ...entry,
          dueMonth: dueMonthForMatch,
          paymentCategory, // ✅ NEW — was missing on real/live ledger rows
          cashAmount:
            entry.paymentMode === "Cash"
              ? Number(matchedOwnerForAmt?.cashAmount ?? 0)
              : entry.cashAmount,
          onlineAmount:
            entry.paymentMode === "Online"
              ? Number(matchedOwnerForAmt?.onlineAmount ?? 0)
              : entry.onlineAmount,
          shareAmount: Number(matchedOwnerForAmt?.shareAmount || 0), // ✅ NEW
          tdsAmount: Number(matchedOwnerForAmt?.tdsAmount || 0), // ✅ NEW
          // ✅ ADDED — always present now, on every entry regardless
          // of source. Preserves an already-set value on the entry
          // (e.g. if it came from a source that already computed it)
          // before falling back to the freshly matched rentalDue.
          rentalDueApprovalStatus:
            entry.rentalDueApprovalStatus ??
            matchedDueForApproval?.approvalStatus ??
            0,
          withGst: resolvedWithGst,
          gstAmount: resolvedGstAmount,
        };
      });

      const getRequiredModesForOwner = (paymentCategory) => {
        if (paymentCategory === 1) return ["Cash"];
        if (paymentCategory === 2) return ["Online"];
        if (paymentCategory === 3) return ["Cash", "Online"];
        return ["Cash"];
      };

       const autoDueCycles = getAllDueCycles(mediaObj, requestedMonthYearParsed);
      const liveCycleKey = autoDueCycles.length > 0
        ? `${autoDueCycles[autoDueCycles.length - 1].getUTCFullYear()}-${autoDueCycles[autoDueCycles.length - 1].getUTCMonth()}`
        : null;

      const realLedgerHistoryEntries = [];
      (mediaObj.ledgerHistory || []).forEach((yearBucket) => {
        (yearBucket.months || []).forEach((monthBucket) => {
          (monthBucket.entries || []).forEach((entry) => {
            // ✅ IMPROVED — gather any rent entry (not marked as GST-only)
            if (entry.paymentMode && entry.isUtrEntry !== true) {
              realLedgerHistoryEntries.push({ ...entry, dueMonth: entry.month, status: 1 });
            }
          });
        });
      });

      const dueVirtualEntries = [];
      autoDueCycles.forEach((cycleDate) => {
        const cycleKey = `${cycleDate.getUTCFullYear()}-${cycleDate.getUTCMonth()}`;
        const targetType = cycleKey === liveCycleKey ? "current" : "pastCycle";
        const cycleMonthLabel = `${MONTH_NAMES[cycleDate.getUTCMonth()]} ${cycleDate.getUTCFullYear()}`;
        // ✅ FIXED — rent/owner/GST amounts as of this cycle (appraisal-aware)
        const cycleMedia = mediaAsOfDate(mediaObj, cycleDate);

        (cycleMedia.landOwners || []).forEach((owner) => {
          const paidCategory = paidCategoryForCycle(realLedgerHistoryEntries, owner, cycleMonthLabel); // ✅ NEW — fully paid month keeps its paid mode(s)
          const paymentCategory = paidCategory ?? Number(owner.paymentCategory || 1);
          const requiredModes = getRequiredModesForOwner(paymentCategory);

          requiredModes.forEach((mode) => {
            const alreadyRealInLiveLedger = latestLedger.some(
              (e) =>
                !e.isVirtual &&
                String(e.landOwnerId) === String(owner._id) &&
                e.paymentMode === mode &&
                (e.dueMonth === cycleMonthLabel || e.month === cycleMonthLabel),
            );
            if (alreadyRealInLiveLedger && targetType === "current") return;

            const realHistoryEntry = realLedgerHistoryEntries.find(
              (e) =>
                e.paymentMode === mode &&
                String(e.landOwnerId) === String(owner._id) &&
                e.dueMonth === cycleMonthLabel,
            );
            if (realHistoryEntry) {
              const matchedDueForApproval = findRentalDueForMonth(mediaObj.rentalDue, cycleMonthLabel);

              const resolvedWithGst =
                realHistoryEntry.withGst ?? matchedDueForApproval?.withGst ?? 0;
              let resolvedGstAmount = 0;
              if (Number(resolvedWithGst) === 1) {
                resolvedGstAmount = Number(matchedDueForApproval?.gstAmount || 0);
              }

              latestLedger.push({
                ...realHistoryEntry,
                isVirtual: false,
                targetType,
                paymentCategory,
                cashAmount:
                  mode === "Cash" ? Number(owner.cashAmount || 0) : undefined,
                onlineAmount:
                  mode === "Online" ? Number(owner.onlineAmount || 0) : undefined,
                shareAmount: Number(owner.shareAmount || 0), // ✅ NEW
                tdsAmount: Number(owner.tdsAmount || 0), // ✅ NEW
                // ✅ NEW — paid in a category other than the current one: amount paid in this mode
                ...(paidCategory !== null && paidCategory !== Number(owner.paymentCategory || 1)
                  ? { cashAmount: mode === "Cash" ? Number(realHistoryEntry.amount || 0) : undefined, onlineAmount: mode === "Online" ? Number(realHistoryEntry.amount || 0) : undefined }
                  : {}),
                rentalDueApprovalStatus:
                  matchedDueForApproval?.approvalStatus ?? 0,
                withGst: resolvedWithGst,
                gstAmount: resolvedGstAmount,
              });
              return;
            }

            const isSplitCategory = paymentCategory === 3;
            const resolvedCashAmount =
              isSplitCategory && mode === "Cash"
                ? Number(owner.cashAmount || 0)
                : undefined;
            const resolvedOnlineAmount =
              isSplitCategory && mode === "Online"
                ? Number(owner.onlineAmount || 0)
                : undefined;
            const resolvedShareAmount = !isSplitCategory
              ? Number(owner.shareAmount || 0)
              : undefined;

            const matchedRealDueForLedger = findRentalDueForMonth(mediaObj.rentalDue, cycleMonthLabel);
            const matchedDueForApproval = findRentalDueForMonth(mediaObj.rentalDue, cycleMonthLabel);

            const isOwnerApprovedVirtual = matchedDueForApproval?.approvalStatus === 3;
            const resolvedWithGstVirtual = isOwnerApprovedVirtual ? (matchedDueForApproval?.withGst ?? 0) : 0;

            // ✅ NEW — check if this virtual entry is covered by lastBillPaidDate
            let virtualStatus = 0;
            const lbp = mediaObj.rentalPayment?.lastBillPaidDate;
            if (lbp && cycleDate && new Date(cycleDate).getTime() <= new Date(lbp).getTime()) {
              virtualStatus = 1;
            }

            // Calculate potential GST amount for display
            let ownerGst = 0;
            let gstFlag = Number(mediaObj.gstApplicableFlag || 0);
            if (gstFlag === 0) {
                const siteGst = Number(mediaObj.rentalPayment?.gstApplicable) === 1;
                const ownerGstArr = (mediaObj.landOwners || []).some((o) => Number(o.gstApplicable) === 1);
                if (ownerGstArr) gstFlag = 2;
                else if (siteGst) gstFlag = 1;
            }

            if (gstFlag === 1 || (gstFlag === 2 && Number(cycleMedia.rentalPayment?.gstAmount || 0) > 0)) {
              // ✅ UPDATED — fallback to site-level share if owner amount is missing
              const ownerCount = (mediaObj.landOwners || []).length || 1;
              ownerGst = Number(cycleMedia.rentalPayment?.gstAmount || 0) / ownerCount;
            } else if (Number(owner.gstApplicable) === 1) {
              ownerGst = Number(owner.gstAmount || 0);
            }

            const resolvedGstAmountVirtual = ownerGst;

            dueVirtualEntries.push({
              landOwnerId: owner._id,
              landOwnerName: owner.name,
              paymentCategory,
              paymentMode: mode,
              utrNumber: "",
              date: null,
              status: virtualStatus,
              dueMonth: cycleMonthLabel,
              cycle: cycleDate,
              rentalDueId: matchedRealDueForLedger?._id || null, // ✅ NEW
              index: null,
              updatedBy: "",
              updatedAt: null,
              cashAmount: resolvedCashAmount,
              onlineAmount: resolvedOnlineAmount,
              shareAmount: resolvedShareAmount,
              tdsAmount: Number(owner.tdsAmount || 0), // ✅ NEW
              isVirtual: true,
              targetType,
              rentalDueApprovalStatus: matchedDueForApproval?.approvalStatus ?? 0, // ✅ NEW
              withGst: resolvedWithGstVirtual,
              gstAmount: resolvedGstAmountVirtual,
            });
          });
        });
      });

      latestLedger = [...latestLedger, ...dueVirtualEntries];
      // AFTER
latestLedger = latestLedger.sort((a, b) => {
  // 1) Group by month/cycle first — earliest month first (July before August)
  const cycleA = a.cycle ? new Date(a.cycle).getTime() : 0;
  const cycleB = b.cycle ? new Date(b.cycle).getTime() : 0;
  if (cycleA !== cycleB) return cycleA - cycleB;

  // 2) Within the same month: Cash before Online
  if (a.paymentMode && b.paymentMode) {
    if (a.paymentMode === 'Cash' && b.paymentMode === 'Online') return -1;
    if (a.paymentMode === 'Online' && b.paymentMode === 'Cash') return 1;
  }

  // 3) Within same month+mode (shouldn't normally tie): paid before unpaid
  if (a.status === 1 && b.status !== 1) return -1;
  if (a.status !== 1 && b.status === 1) return 1;

  return 0;
});
      // if (
      //   latestLedger.length === 0 &&
      //   (mediaObj.landOwners || []).length > 0 &&
      //   currentCycleDueMonth
      // ) {
      //   const getRequiredModesForOwner = (paymentCategory) => {
      //     if (paymentCategory === 1) return ["Cash"];
      //     if (paymentCategory === 2) return ["Online"];
      //     if (paymentCategory === 3) return ["Cash", "Online"];
      //     return ["Cash"];
      //   };

      //   (mediaObj.landOwners || []).forEach((owner) => {
      //     const paymentCategory = Number(owner.paymentCategory || 1);
      //     getRequiredModesForOwner(paymentCategory).forEach((mode) => {
      //       latestLedger.push({
      //         landOwnerId: owner._id,
      //         landOwnerName: owner.name,
      //         paymentCategory,
      //         paymentMode: mode,
      //         utrNumber: "",
      //         date: null,
      //         status: 0,
      //       //   withGst: 2,
      //         dueMonth: currentCycleDueMonth,
      //         cycle: mediaObj.rentalPayment?.nextBillingDate || null,
      //         rentalDueId: null,
      //         index: null,
      //         updatedBy: "",
      //         updatedAt: null,
      //         amount: 0,
      //         isVirtual: true,
      //       });
      //     });
      //   });
      // }
      let rentalDueWithApproval = [];
      if (Array.isArray(mediaObj.rentalDue) && mediaObj.rentalDue.length > 0) {
        const sortedDue = [...mediaObj.rentalDue].sort((a, b) => {
          const dateA = a.ownerApprovalDate
            ? new Date(a.ownerApprovalDate)
            : new Date(0);
          const dateB = b.ownerApprovalDate
            ? new Date(b.ownerApprovalDate)
            : new Date(0);
          return dateB - dateA;
        });
        rentalDueWithApproval = sortedDue
          .filter((due) => due.ownerApprovalDate)
          .map((due) => {
            // ✅ FIXED — owner/GST amounts as of this due's month (appraisal-aware)
            const dueMedia = mediaAsOfDate(mediaObj, due.dueDate);
            // ✅ NEW — cashAmount/onlineAmount live on the landOwner subdocument,
            // not on rentalDue itself. Match by due.landOwnerId if it exists on
            // your rentalDue schema; otherwise fall back to summing across every
            // landOwner on this media (covers the common single-owner-per-site case
            // and multi-owner sites where the due isn't owner-scoped).
            let cashAmount = 0;
            let onlineAmount = 0;

            if (due.landOwnerId) {
              const matchedOwner = (dueMedia.landOwners || []).find(
                (o) => String(o._id) === String(due.landOwnerId),
              );
              if (matchedOwner) {
                cashAmount = Number(matchedOwner.cashAmount || 0);
                onlineAmount = Number(matchedOwner.onlineAmount || 0);
              }
            } else {
              cashAmount = (dueMedia.landOwners || []).reduce(
                (sum, o) => sum + Number(o.cashAmount || 0),
                0,
              );
              onlineAmount = (dueMedia.landOwners || []).reduce(
                (sum, o) => sum + Number(o.onlineAmount || 0),
                0,
              );
            }
            // ✅ CHANGED — respects gstApplicableFlag to pick the correct source:
            // 1 = site-level (rentalPayment.gstApplicable/gstAmount) is authoritative
            // 2 = owner-level (landOwners[].gstApplicable/gstAmount) is authoritative
            // 0/unset = fall back to owner-level (previous behavior) as a best guess
            let gstAmount = Number(due.gstAmount || 0);
            if (Number(due.withGst) === 1 && gstAmount === 0) {
              let gstFlag = Number(mediaObj.gstApplicableFlag || 0);
              // ✅ AUTO-INFER if 0
              if (gstFlag === 0) {
                const siteGst = Number(mediaObj.rentalPayment?.gstApplicable) === 1;
                const ownerGst = (mediaObj.landOwners || []).some((o) => Number(o.gstApplicable) === 1);
                if (ownerGst) gstFlag = 2;
                else if (siteGst) gstFlag = 1;
              }

              if (gstFlag === 1 || (gstFlag === 2 && Number(mediaObj.rentalPayment?.gstAmount || 0) > 0)) {
                // site-level GST is authoritative OR owner-level but site-level amount is present
                if (Number(mediaObj.rentalPayment?.gstApplicable || 0) === 1) {
                  gstAmount = Number(dueMedia.rentalPayment?.gstAmount || 0);
                }
              } else {
                // gstFlag === 2, or 0/unset — use owner-level GST
                if (due.landOwnerId) {
                  const matchedOwner = (dueMedia.landOwners || []).find(
                    (o) => String(o._id) === String(due.landOwnerId),
                  );
                  if (
                    matchedOwner &&
                    Number(matchedOwner.gstApplicable || 0) === 1
                  ) {
                    gstAmount = Number(matchedOwner.gstAmount || 0);
                  }
                } else {
                  gstAmount = (dueMedia.landOwners || [])
                    .filter((o) => Number(o.gstApplicable || 0) === 1)
                    .reduce((sum, o) => sum + Number(o.gstAmount || 0), 0);
                }
              }
            }
            return {
              _id: due._id,
              ownerApprovalDate: due.ownerApprovalDate,
              dueMonth: due.dueMonth,
              dueDate: due.dueDate,
              netPayable: due.netPayable,
              approvalStatus: due.approvalStatus,
              withGst: due.withGst,
              gstAmount,
              baseAmount: due.baseAmount,
              paymentFrequency: due.paymentFrequency,
              campaignName: due.campaignName,
              status: due.status,
              updatedAt: due.updatedAt,
              createdAt: due.createdAt,
              cashAmount,
              onlineAmount,
            };
          });
      }

      // ✅ NEW — owner-approval list ALWAYS includes past-month pending
      // items too (in addition to the current cycle), per your note:
      // "owner approval list only show that fine cycle based working
      // incase past month pending data owner will approval that data
      // also show the list"
      const pendingApprovalsIncludingPastMonths = rentalDueWithApproval.filter(
        (due) =>
          due.approvalStatus === 0 ||
          due.approvalStatus === undefined ||
          due.approvalStatus === null,
      );

      const expectedGstPerCycleTotal = resolveExpectedGstForCycle(mediaObj);
      const isGstApplicableForOwner = (owner) => {
        if (!owner) return false;
        const owners = mediaObj.landOwners || [];
        const ownerGstAny = owners.some((o) => Number(o.gstApplicable) === 1 || Number(o.gstAmount || 0) > 0);
        const gstFlag = Number(mediaObj.gstApplicableFlag || 0);

        if (ownerGstAny || gstFlag === 2) {
          return Number(owner.gstApplicable) === 1 || Number(owner.gstAmount || 0) > 0;
        }

        if (Number(owner.gstApplicable) === 0 && owner.gstApplicable !== undefined) {
          return false;
        }

        if (Number(mediaObj.rentalPayment?.gstApplicable) === 1) return true;
        if (Number(owner.gstApplicable) === 1 || Number(owner.gstAmount || 0) > 0) return true;
        const siteFlag = Number(mediaObj.gstApplicableFlag || 0);
        const pastFlag = Number(mediaObj.pastgstApplicableFlag || 0);
        if ([1, 2].includes(siteFlag) || [1, 2].includes(pastFlag)) return true;
        if (Array.isArray(mediaObj.rentalDue)) {
          const hasDueGst = mediaObj.rentalDue.some(
            (d) => Number(d.gstAmount || 0) > 0 || [1, 2].includes(Number(d.withGst || 0)) || [1, 2].includes(Number(d.gstApplicableFlag || 0))
          );
          if (hasDueGst) return true;
        }
        return false;
      };

      let fullGstBalanceHistory = dedupeGstBalanceHistory(
        Array.isArray(mediaObj.gstBalanceHistory) ? mediaObj.gstBalanceHistory : [],
      ).map(entry => {
        const matchedDue = findRentalDueForMonth(mediaObj.rentalDue, entry.dueMonth);
        const isApproved = matchedDue?.approvalStatus === 3;
        let effectiveWithGst = entry.withGst !== undefined ? entry.withGst : (isApproved ? (matchedDue?.withGst ?? 1) : 0);
        if (Number(effectiveWithGst) === 2 && !isApproved) effectiveWithGst = 1;
        return { ...entry, withGst: effectiveWithGst, isPaid: entry.isPaid, date: entry.date, rentalDueApprovalStatus: matchedDue?.approvalStatus ?? 0 };
      });

      if (expectedGstPerCycleTotal > 0) {
        autoDueCycles.forEach((cycleDate) => {
          const cycleMonthLabel = `${MONTH_NAMES[cycleDate.getUTCMonth()]} ${cycleDate.getUTCFullYear()}`;
          // ✅ FIXED — owner/GST amounts as of this cycle (appraisal-aware)
          const cycleMedia = mediaAsOfDate(mediaObj, cycleDate);
          const cycleExpectedGst = resolveExpectedGstForCycle(cycleMedia);
          (cycleMedia.landOwners || []).forEach((owner) => {
            if (!isGstApplicableForOwner(owner)) return;

            const existingGstForOwnerMonth = fullGstBalanceHistory
              .filter(g => g.dueMonth === cycleMonthLabel)
              .reduce((sum, g) => {
                const rowOwnerId = g.ownerId || g.landOwnerId;
                if (rowOwnerId && String(rowOwnerId) === String(owner._id)) {
                  return sum + Number(g.gstAmount || 0);
                }
                if (!rowOwnerId) {
                  // Site-level entry. Take this owner's share.
                  const ownerCount = (mediaObj.landOwners || []).length || 1;
                  return sum + (Number(g.gstAmount || 0) / ownerCount);
                }
                return sum;
              }, 0);

            let expectedOwnerGst = 0;
            let gstFlag = Number(mediaObj.gstApplicableFlag || 0);
            if (gstFlag === 0) {
              const siteGst = Number(mediaObj.rentalPayment?.gstApplicable) === 1;
              const anyOwnerGst = (mediaObj.landOwners || []).some(o => Number(o.gstApplicable) === 1 || Number(o.gstAmount || 0) > 0);
              if (anyOwnerGst) gstFlag = 2;
              else if (siteGst) gstFlag = 1;
            }
            if (gstFlag === 2 && Number(owner.gstApplicable) !== 1 && Number(owner.gstAmount || 0) <= 0) {
              expectedOwnerGst = 0;
            } else if (gstFlag === 2 && Number(owner.gstAmount || 0) > 0) {
              expectedOwnerGst = Number(owner.gstAmount || 0); // owner's own GST share (e.g. 720 / 1080), not an equal split
            } else if (gstFlag === 1 || (gstFlag === 2 && Number(cycleMedia.rentalPayment?.gstAmount || 0) > 0)) {
              expectedOwnerGst = Number(cycleMedia.rentalPayment?.gstAmount || 0) / (mediaObj.landOwners?.length || 1);
            } else {
              expectedOwnerGst = Number(owner.gstAmount || 0);
            }

            // Owner-wise GST stored on the owner (site flag 1 but rentalPayment.gstAmount 0): use the owner's own share, not an equal split
            if (expectedOwnerGst <= 0 && Number(owner.gstApplicable) === 1 && Number(owner.gstAmount || 0) > 0) {
              expectedOwnerGst = Number(owner.gstAmount || 0);
            }
            if (expectedOwnerGst <= 0 && cycleExpectedGst > 0 && gstFlag !== 2) {
              const ownerCount = (mediaObj.landOwners || []).length || 1;
              expectedOwnerGst = cycleExpectedGst / ownerCount;
            }

            const missingGst = Math.max(0, expectedOwnerGst - existingGstForOwnerMonth);

            if (missingGst > 0) {
              const matchedDue = findRentalDueForMonth(mediaObj.rentalDue, cycleMonthLabel);
              const isApproved = matchedDue?.approvalStatus === 3;
              const effectiveWithGst = isApproved ? (matchedDue?.withGst ?? 1) : 0;
              let isPaid = false;
              fullGstBalanceHistory.push({
                dueMonth: cycleMonthLabel, cycle: cycleDate, gstAmount: missingGst, isPaid, isVirtual: true,
                withGst: effectiveWithGst, ownerId: owner._id, ownerName: owner.name, landOwnerId: owner._id, landOwnerName: owner.name,
                rentalDueId: matchedDue?._id || null, rentalDueApprovalStatus: matchedDue?.approvalStatus ?? 0
              });
            }
          });
        });
        fullGstBalanceHistory = dedupeGstBalanceHistory(fullGstBalanceHistory);
        fullGstBalanceHistory.sort((a, b) => new Date(a.cycle || a.date || 0) - new Date(b.cycle || b.date || 0));
      }

      let gstPendingAmount = 0;
      if (fullGstBalanceHistory.length > 0) {
        fullGstBalanceHistory.forEach((entry) => {
          const isPaid = entry.isPaid;
          const isPaidFalse =
            isPaid === false ||
            isPaid === "false" ||
            isPaid === 0 ||
            isPaid === "0";
          const hasRealUtr = entry.utrNumber && entry.utrNumber.trim() !== "";
          const isGenuinelyUnpaid = isPaidFalse || !hasRealUtr;
          if (isGenuinelyUnpaid) {
            const amount =
              Number(entry.paidAmount) ||
              Number(entry.amount) ||
              Number(entry.gstAmount) ||
              0;
            gstPendingAmount += amount;
          }
        });
      }

      let gstPayment = false;
      if (fullGstBalanceHistory.length > 0) {
        const hasEmptyUtr = fullGstBalanceHistory.some(
          (entry) => !entry.utrNumber || entry.utrNumber.trim() === "",
        );
        gstPayment = hasEmptyUtr;
      }

      const isGstPending = gstPayment || gstPendingAmount > 0;

      const gstPendingEntries = fullGstBalanceHistory.filter((entry) => {
        const isPaid = entry.isPaid;
        const isPaidFalse =
          isPaid === false ||
          isPaid === "false" ||
          isPaid === 0 ||
          isPaid === "0";
        const hasRealUtr = entry.utrNumber && entry.utrNumber.trim() !== "";
        return isPaidFalse || !hasRealUtr;
      });

      const realTdsEntries = Array.isArray(mediaObj.tdsBalanceHistory)
        ? mediaObj.tdsBalanceHistory
        : [];

      const toDueMonth = (dateVal) => {
        if (!dateVal) return null;
        const d = new Date(dateVal);
        if (isNaN(d.getTime())) return null;
        return `${MONTH_NAMES[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
      };

      const uniqueDueMonths = new Map();

      const addDueMonth = (dueMonthRaw, cycleValue) => {
        const dueMonth = dueMonthRaw || toDueMonth(cycleValue);
        if (!dueMonth) return;
        if (!uniqueDueMonths.has(dueMonth)) {
          uniqueDueMonths.set(
            dueMonth,
            cycleValue ? new Date(cycleValue) : null,
          );
        }
      };

      fullGstBalanceHistory.forEach((g) => {
        addDueMonth(g.dueMonth, g.cycle || g.date);
      });

      if (uniqueDueMonths.size === 0 && Array.isArray(mediaObj.rentalDue)) {
        mediaObj.rentalDue.forEach((due) => {
          addDueMonth(due.dueMonth, due.dueDate);
        });
      }

      if (uniqueDueMonths.size === 0 && Array.isArray(mediaObj.ledgerHistory)) {
        mediaObj.ledgerHistory.forEach((yearBucket) => {
          (yearBucket.months || []).forEach((monthBucket) => {
            const dueMonth = `${monthBucket.month} ${yearBucket.year}`;
            addDueMonth(dueMonth, null);
          });
        });
      }

      if (uniqueDueMonths.size === 0) {
        const fallbackCycle =
          mediaObj.rentalPayment?.nextBillingDate ||
          mediaObj.rentalPayment?.lastBillPaidDate ||
          new Date();
        addDueMonth(null, fallbackCycle);
      }

      const realTdsKeySet = new Set(
        realTdsEntries.map((t) => `${String(t.landOwnerId)}_${t.dueMonth}`),
      );

      const virtualTdsEntries = [];
      uniqueDueMonths.forEach((cycleDate, dueMonth) => {
        const monthName = dueMonth.split(" ")[0];

        // ✅ FIXED — TDS as of this month (appraisal-aware)
        landOwnersAsOfDate(mediaObj, cycleDate || dueMonthLabelToDate(dueMonth)).forEach((owner) => {
          const isApplicable =
            owner.tdsApplicable === 1 ||
            owner.tdsApplicable === "1" ||
            owner.tdsApplicable === true;
          if (!isApplicable) return;

          const key = `${String(owner._id)}_${dueMonth}`;
          if (realTdsKeySet.has(key)) return;

          const tdsAmount = Number(owner.tdsAmount || 0);

          virtualTdsEntries.push({
            _id: null,
            dueMonth,
            month: monthName,
            cycle: cycleDate,
            tdsAmount,
            isUtrEntry: false,
            paidAmount: 0,
            paidAt: null,
            landOwnerId: owner._id,
            landOwnerName: owner.name,
            utrNumber: "",
            date: null,
            isVirtual: true,
          });
        });
      });

      const tdsBalanceHistoryFiltered = [
        ...realTdsEntries,
        ...virtualTdsEntries,
      ].sort(
        (a, b) =>
          new Date(a.cycle || a.date || 0) - new Date(b.cycle || b.date || 0),
      );

      let tdsPendingAmount = 0;
      tdsBalanceHistoryFiltered.forEach((entry) => {
        const isUtrEntry = entry.isUtrEntry;
        const isUnpaid =
          isUtrEntry === false ||
          isUtrEntry === "false" ||
          isUtrEntry === undefined ||
          isUtrEntry === null;
        if (isUnpaid) {
          const amount =
            Number(entry.paidAmount) || Number(entry.tdsAmount) || 0;
          tdsPendingAmount += amount;
        }
      });

      const hasUnpaidTds = tdsBalanceHistoryFiltered.some(
        (t) => !t.isUtrEntry || !t.utrNumber || t.utrNumber.trim() === "",
      );
      const hasAnyTdsRecord = tdsBalanceHistoryFiltered.length > 0;
      const isTdsFullyPaid = hasAnyTdsRecord && !hasUnpaidTds;

      const isTdsPending = hasUnpaidTds;

      const tdsPendingEntries = tdsBalanceHistoryFiltered.filter((entry) => {
        const isUtrEntry = entry.isUtrEntry;
        return (
          isUtrEntry === false ||
          isUtrEntry === "false" ||
          isUtrEntry === undefined ||
          isUtrEntry === null
        );
      });

      const {
        ledgerHistory,
        pendingMonths: rawPendingMonths,
        ...restOfMediaObj
      } = mediaObj;

      // ✅ NEW — outstanding summary + currentBillDate for this media
      const outstanding = computeOutstandingSummary(
        mediaObj,
        requestedMonthYearParsed,
      );
      const overallSummary = getOverallSummaryForCycle(
        mediaObj,
        requestedMonthYearParsed,
      );
      const currentBillDateForMedia = getCurrentBillDate(
        mediaObj,
        requestedMonthYearParsed,
      );
      const correctedLandOwners = (mediaObj.landOwners || []).map((owner) => {
        if (!owner.landOwnerMasterId) return owner;
        const trueLinkedSites = allMediaSharingOwners
          .filter((m) =>
            (m.landOwners || []).some(
              (o) =>
                String(o.landOwnerMasterId) === String(owner.landOwnerMasterId),
            ),
          )
          .map((m) => {
            const matchedOwnerOnThatSite = m.landOwners.find(
              (o) =>
                String(o.landOwnerMasterId) === String(owner.landOwnerMasterId),
            );
            const details = (m.mediaDetails || []).filter(d => Number(d.status) === 1);
            return {
              mediaId: m._id,
              mediaCode: details.map(d => d.mediaCode).join(" / "),
              mediaName: details.map(d => d.mediaName).join(", "),
              siteBillMode: details[0]?.siteBillMode,
              paymentCategory: matchedOwnerOnThatSite?.paymentCategory,
              shareAmount: matchedOwnerOnThatSite?.shareAmount || 0,
              cashAmount: matchedOwnerOnThatSite?.cashAmount || 0,
              onlineAmount: matchedOwnerOnThatSite?.onlineAmount || 0,
              updatedAt: matchedOwnerOnThatSite?.updatedAt || null,
              _id: matchedOwnerOnThatSite?._id,
              // ✅ NEW — bank details THIS site pays to (its own landowner row,
              // so a site on a different bank account shows that account)
              bankAccountId: matchedOwnerOnThatSite?.bankAccountId || null,
              bankName: matchedOwnerOnThatSite?.bankName || "",
              ifsc: matchedOwnerOnThatSite?.ifsc || "",
              accountNumber: matchedOwnerOnThatSite?.accountNumber || "",
              bankPassbook: matchedOwnerOnThatSite?.bankPassbook || null,
              cancelCheckLeaf: matchedOwnerOnThatSite?.cancelCheckLeaf || null,
            };
          });
        return {
          ...owner,
          linkedMediaCount: trueLinkedSites.length,
          linkedSites: trueLinkedSites,
        };
      });
      const parentMediaId = mediaObj.mediaId || String(mediaObj._id);
const details = (mediaObj.mediaDetails || []).map((d) => ({
  ...d,
  mediaId: parentMediaId,
}));
      return {
        ...restOfMediaObj,
        mediaId: parentMediaId,
         mediaCode: details.map(d => d.mediaCode).join(" / "),
        mediaName: details.map(d => d.mediaName).join(", "),
        mediaType: details[0]?.mediaType,
        city: details[0]?.city,
        state: details[0]?.state,
        location: details[0]?.location,
        siteBillMode: details[0]?.siteBillMode,
        mediaDetails: details,
        landOwners: correctedLandOwners,
        ledger: latestLedger,
        withGst1Ledger: withGst1Ledger,
        pendingMonths,
        pendingMonthsCount: autoDueCycles.length,
         rentalDueEntries: buildAutoRentalDueEntries(mediaObj, requestedMonthYearParsed),
        rentalDue: rentalDueWithApproval,
        gstPayment: gstPayment,
        gstBalanceHistory: fullGstBalanceHistory,
        gstPendingAmount: gstPendingAmount,
        isGstPending: isGstPending,
        gstPendingEntries: gstPendingEntries,
        tdsPendingAmount: tdsPendingAmount,
        tdsBalanceHistory: tdsBalanceHistoryFiltered,
        isTdsPending: isTdsPending,
        tdsPendingEntries: tdsPendingEntries,
        tdsStatusFlags: { hasUnpaidTds, isTdsFullyPaid },
        isPendingAcrossPastMonths,
        _pastMonthPendingCount: pastMonthPendingCount,

        // ══ NEW fields appended below — nothing above this line changed ══
        outstanding,
        currentBillDate: currentBillDateForMedia
          ? formatDate(currentBillDateForMedia)
          : "",
        lastBillDate: formatDate(mediaObj.rentalPayment?.lastBillPaidDate),
        previousBillGenerateDate: (() => {
          const pbgd = mediaObj.rentalPayment?.previousBillGenerateDate;
          if (pbgd) return formatDate(pbgd);
          const lp = mediaObj.rentalPayment?.lastBillPaidDate;
          if (!lp) return "";
          const freq = Number(mediaObj.rentalPayment?.paymentFrequency || 1);
          const custom = Number(mediaObj.rentalPayment?.customPaymentFrequency || 1);
          const map = { 1: 1, 2: 3, 3: 6, 4: 12, 5: 24 };
          const months = freq === 6 ? custom : (map[freq] || 1);
          const d = new Date(lp);
          d.setMonth(d.getMonth() - months);

          // ✅ CLAMP — don't go before billingStartDate
          const anchor = mediaObj.rentalPayment?.billingStartDate || lp;
          return formatDate(d < new Date(anchor) ? anchor : d);
        })(),
        nextBillingDate: formatDate(mediaObj.rentalPayment?.nextBillingDate),
        outStantStatus:
          mediaObj.rentalPayment?.outStantStatus ??
          (outstanding.totalOutstandingAmount > 0 ? 1 : 0),
        // gstOutstandingHistory:
        //   mediaObj.rentalPayment?.gstOutstandingHistory || [],
        rentalOutstandingHistory:
          mediaObj.rentalPayment?.rentalOutstandingHistory || [],
        pendingApprovals: pendingApprovalsIncludingPastMonths,
        _overallSummary: overallSummary, // ✅ internal used for filtering
      };
    });

    let finalMediaListData = mediaListData;

    // ✅ NEW — when mediaId[] is explicitly provided, the caller asked for
    // THOSE sites specifically. currentMonth should shape what's shown for
    // each (ledger/outstanding values), never decide whether an explicitly
    // requested site appears at all — e.g. a 6-month-frequency site whose
    // cycle dates fall outside the requested month must still show up.
    const mediaIdExplicitlyRequested =
      Array.isArray(req.body.mediaId) && req.body.mediaId.length > 0;

    if (
      requestedMonthRange &&
      !isPendingFilter &&
      !isGstPendingFilter &&
      !isTdsPendingFilter &&
      !isTotalLedgerAmountFilter &&
      !isTotalLedgerGstAmountFilter &&
      !isTotalLedgerPendingAmountFilter &&
      !isTotalGstPendingAmountFilter &&
      !mediaIdExplicitlyRequested &&
      !rowFilterMode // ✅ NEW — cmdApproval / paymentInfoStatus: every CMD approved unpaid row (past months too), not only sites active in currentMonth
    ) {
      const requestedMonthName =
        MONTH_NAMES[requestedMonthRange.startDate.getUTCMonth()];

      finalMediaListData = finalMediaListData.filter((m) => {
        const lastBillPaidDate = m.rentalPayment?.lastBillPaidDate;
        if (lastBillPaidDate) {
          const d = new Date(lastBillPaidDate);
          if (
            d >= requestedMonthRange.startDate &&
            d <= requestedMonthRange.endDate
          ) {
            return true;
          }
        }

        if (Array.isArray(m.rentalDue)) {
          const hasMatchingDue = m.rentalDue.some((due) => {
            if (!due.dueDate) return false;
            const d = new Date(due.dueDate);
            return (
              d >= requestedMonthRange.startDate &&
              d <= requestedMonthRange.endDate
            );
          });
          if (hasMatchingDue) return true;
        }

        const hasLedgerActivity =
          (Array.isArray(m.ledger) &&
            m.ledger.some(
              (e) => !e.isVirtual && e.month?.includes(requestedMonthName),
            )) ||
          (Array.isArray(m.withGst1Ledger) &&
            m.withGst1Ledger.some(
              (e) => !e.isVirtual && e.month?.includes(requestedMonthName),
            ));
        if (hasLedgerActivity) return true;

        return false;
      });
    }

    if (isPendingFilter) {
      finalMediaListData = finalMediaListData.filter(
        (m) => m.isPendingAcrossPastMonths,
      );
    }

    if (isGstPendingFilter || isTdsPendingFilter) {
      finalMediaListData = finalMediaListData.filter((m) => {
        const matchesGst = isGstPendingFilter && m.isGstPending;
        const matchesTds = isTdsPendingFilter && m.isTdsPending;
        return matchesGst || matchesTds;
      });
    }

    if (
      isTotalLedgerAmountFilter ||
      isTotalLedgerGstAmountFilter ||
      isTotalLedgerPendingAmountFilter ||
      isTotalGstPendingAmountFilter
    ) {
      finalMediaListData = finalMediaListData.filter((m) => {
        const s = m._overallSummary;
        if (!s) return false;
        if (isTotalLedgerAmountFilter && s.hasTotalLedger) return true;
        if (isTotalLedgerGstAmountFilter && s.hasTotalGst) return true;
        if (isTotalLedgerPendingAmountFilter && s.hasPendingLedger) return true;
        if (isTotalGstPendingAmountFilter && s.hasPendingGst) return true;
        return false;
      });
    }

    if (tdsStatusFilter === 4) {
      finalMediaListData = finalMediaListData.filter(
        (m) => m.tdsStatusFlags.hasUnpaidTds,
      );
    } else if (tdsStatusFilter === 5) {
      finalMediaListData = finalMediaListData.filter(
        (m) => m.tdsStatusFlags.isTdsFullyPaid,
      );
    }

    const computeGstPendingAmountForDoc = (mediaObj) => {
      const expectedGstPerCycleTotal = resolveExpectedGstForCycle(mediaObj);
      const isGstApplicableForOwner = (owner) => {
        if (!owner) return false;
        const owners = mediaObj.landOwners || [];
        const ownerGstAny = owners.some((o) => Number(o.gstApplicable) === 1 || Number(o.gstAmount || 0) > 0);
        const gstFlag = Number(mediaObj.gstApplicableFlag || 0);

        if (ownerGstAny || gstFlag === 2) {
          return Number(owner.gstApplicable) === 1 || Number(owner.gstAmount || 0) > 0;
        }

        if (Number(owner.gstApplicable) === 0 && owner.gstApplicable !== undefined) {
          return false;
        }

        if (Number(mediaObj.rentalPayment?.gstApplicable) === 1) return true;
        if (Number(owner.gstApplicable) === 1 || Number(owner.gstAmount || 0) > 0) return true;
        const siteFlag = Number(mediaObj.gstApplicableFlag || 0);
        const pastFlag = Number(mediaObj.pastgstApplicableFlag || 0);
        if ([1, 2].includes(siteFlag) || [1, 2].includes(pastFlag)) return true;
        if (Array.isArray(mediaObj.rentalDue)) {
          const hasDueGst = mediaObj.rentalDue.some(
            (d) => Number(d.gstAmount || 0) > 0 || [1, 2].includes(Number(d.withGst || 0)) || [1, 2].includes(Number(d.gstApplicableFlag || 0))
          );
          if (hasDueGst) return true;
        }
        return false;
      };

      let fullGstBalanceHistory = dedupeGstBalanceHistory(
        Array.isArray(mediaObj.gstBalanceHistory) ? mediaObj.gstBalanceHistory : [],
      ).map(entry => {
        const matchedDue = findRentalDueForMonth(mediaObj.rentalDue, entry.dueMonth);
        const isApproved = matchedDue?.approvalStatus === 3;
        let effectiveWithGst = entry.withGst !== undefined ? entry.withGst : (isApproved ? (matchedDue?.withGst ?? 1) : 0);
        if (Number(effectiveWithGst) === 2 && !isApproved) effectiveWithGst = 1;
        return { ...entry, isPaid: entry.isPaid };
      });

      if (expectedGstPerCycleTotal > 0) {
        const autoDueCycles = getAllDueCycles(mediaObj, requestedMonthYearParsed);
        autoDueCycles.forEach((cycleDate) => {
          const cycleMonthLabel = `${MONTH_NAMES[cycleDate.getUTCMonth()]} ${cycleDate.getUTCFullYear()}`;
          // ✅ FIXED — owner/GST amounts as of this cycle (appraisal-aware)
          const cycleMedia = mediaAsOfDate(mediaObj, cycleDate);
          const cycleExpectedGst = resolveExpectedGstForCycle(cycleMedia);
          (cycleMedia.landOwners || []).forEach((owner) => {
            if (!isGstApplicableForOwner(owner)) return;

            const existingGstForOwnerMonth = fullGstBalanceHistory
              .filter(g => g.dueMonth === cycleMonthLabel)
              .reduce((sum, g) => {
                const rowOwnerId = g.ownerId || g.landOwnerId;
                if (rowOwnerId && String(rowOwnerId) === String(owner._id)) {
                  return sum + Number(g.gstAmount || 0);
                }
                if (!rowOwnerId) {
                  // Site-level entry. Take this owner's share.
                  const ownerCount = (mediaObj.landOwners || []).length || 1;
                  return sum + (Number(g.gstAmount || 0) / ownerCount);
                }
                return sum;
              }, 0);

            let expectedOwnerGst = 0;
            let gstFlag = Number(mediaObj.gstApplicableFlag || 0);
            if (gstFlag === 0) {
              const siteGst = Number(mediaObj.rentalPayment?.gstApplicable) === 1;
              const anyOwnerGst = (mediaObj.landOwners || []).some(o => Number(o.gstApplicable) === 1 || Number(o.gstAmount || 0) > 0);
              if (anyOwnerGst) gstFlag = 2;
              else if (siteGst) gstFlag = 1;
            }
            if (gstFlag === 2 && Number(owner.gstApplicable) !== 1 && Number(owner.gstAmount || 0) <= 0) {
              expectedOwnerGst = 0;
            } else if (gstFlag === 2 && Number(owner.gstAmount || 0) > 0) {
              expectedOwnerGst = Number(owner.gstAmount || 0); // owner's own GST share (e.g. 720 / 1080), not an equal split
            } else if (gstFlag === 1 || (gstFlag === 2 && Number(cycleMedia.rentalPayment?.gstAmount || 0) > 0)) {
              expectedOwnerGst = Number(cycleMedia.rentalPayment?.gstAmount || 0) / (mediaObj.landOwners?.length || 1);
            } else {
              expectedOwnerGst = Number(owner.gstAmount || 0);
            }

            // Owner-wise GST stored on the owner (site flag 1 but rentalPayment.gstAmount 0): use the owner's own share, not an equal split
            if (expectedOwnerGst <= 0 && Number(owner.gstApplicable) === 1 && Number(owner.gstAmount || 0) > 0) {
              expectedOwnerGst = Number(owner.gstAmount || 0);
            }
            if (expectedOwnerGst <= 0 && cycleExpectedGst > 0 && gstFlag !== 2) {
              const ownerCount = (mediaObj.landOwners || []).length || 1;
              expectedOwnerGst = cycleExpectedGst / ownerCount;
            }

            const missingGst = Math.max(0, expectedOwnerGst - existingGstForOwnerMonth);

            if (missingGst > 0) {
              fullGstBalanceHistory.push({ gstAmount: missingGst, isPaid: false, ownerId: owner._id, landOwnerId: owner._id, dueMonth: cycleMonthLabel });
            }
          });
        });
        fullGstBalanceHistory = dedupeGstBalanceHistory(fullGstBalanceHistory);
      }

      let amountSum = 0;
      fullGstBalanceHistory.forEach((entry) => {
        const isPaid = entry.isPaid;
        const isPaidFalse = isPaid === false || isPaid === "false" || isPaid === 0 || isPaid === "0";
        const hasRealUtr = entry.utrNumber && entry.utrNumber.trim() !== "";
        const isGenuinelyUnpaid = isPaidFalse || !hasRealUtr;
        if (isGenuinelyUnpaid) {
          const amount = Number(entry.paidAmount) || Number(entry.amount) || Number(entry.gstAmount) || 0;
          amountSum += amount;
        }
      });
      return amountSum;
    };

    const computeTdsPendingAmountForDoc = (obj) => {
      const realTdsEntries = Array.isArray(obj.tdsBalanceHistory)
        ? obj.tdsBalanceHistory
        : [];

      const toDueMonth = (dateVal) => {
        if (!dateVal) return null;
        const d = new Date(dateVal);
        if (isNaN(d.getTime())) return null;
        return `${MONTH_NAMES[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
      };

      const uniqueDueMonths = new Map();
      const addDueMonth = (dueMonthRaw, cycleValue) => {
        const dueMonth = dueMonthRaw || toDueMonth(cycleValue);
        if (!dueMonth) return;
        if (!uniqueDueMonths.has(dueMonth)) {
          uniqueDueMonths.set(
            dueMonth,
            cycleValue ? new Date(cycleValue) : null,
          );
        }
      };

      (Array.isArray(obj.gstBalanceHistory)
        ? obj.gstBalanceHistory
        : []
      ).forEach((g) => addDueMonth(g.dueMonth, g.cycle || g.date));
      if (uniqueDueMonths.size === 0 && Array.isArray(obj.rentalDue)) {
        obj.rentalDue.forEach((due) => addDueMonth(due.dueMonth, due.dueDate));
      }
      if (uniqueDueMonths.size === 0 && Array.isArray(obj.ledgerHistory)) {
        obj.ledgerHistory.forEach((yearBucket) => {
          (yearBucket.months || []).forEach((monthBucket) => {
            addDueMonth(`${monthBucket.month} ${yearBucket.year}`, null);
          });
        });
      }
      if (uniqueDueMonths.size === 0) {
        const fallbackCycle =
          obj.rentalPayment?.nextBillingDate ||
          obj.rentalPayment?.lastBillPaidDate ||
          new Date();
        addDueMonth(null, fallbackCycle);
      }

      const realTdsKeySet = new Set(
        realTdsEntries.map((t) => `${String(t.landOwnerId)}_${t.dueMonth}`),
      );

      const virtualTdsEntries = [];
      uniqueDueMonths.forEach((cycleDate, dueMonth) => {
        // ✅ FIXED — TDS as of this month (appraisal-aware)
        landOwnersAsOfDate(obj, cycleDate || dueMonthLabelToDate(dueMonth)).forEach((owner) => {
          const isApplicable =
            owner.tdsApplicable === 1 ||
            owner.tdsApplicable === "1" ||
            owner.tdsApplicable === true;
          if (!isApplicable) return;

          const key = `${String(owner._id)}_${dueMonth}`;
          if (realTdsKeySet.has(key)) return;

          virtualTdsEntries.push({
            tdsAmount: Number(owner.tdsAmount || 0),
            isUtrEntry: false,
            paidAmount: 0,
          });
        });
      });

      const tdsBalanceHistoryFiltered = [
        ...realTdsEntries,
        ...virtualTdsEntries,
      ];

      let amountSum = 0;
      tdsBalanceHistoryFiltered.forEach((entry) => {
        const isUtrEntry = entry.isUtrEntry;
        const isUnpaid =
          isUtrEntry === false ||
          isUtrEntry === "false" ||
          isUtrEntry === undefined ||
          isUtrEntry === null;
        if (isUnpaid) {
          const amount =
            Number(entry.paidAmount) || Number(entry.tdsAmount) || 0;
          amountSum += amount;
        }
      });
      return amountSum;
    };

    overallGstPendingAmount = overallPendingDocs.reduce((sum, doc) => {
      const obj = doc.toObject();
      return sum + computeGstPendingAmountForDoc(obj);
    }, 0);

    const overallTdsPendingAmount = overallPendingDocs.reduce((sum, doc) => {
      const obj = doc.toObject();
      return sum + computeTdsPendingAmountForDoc(obj);
    }, 0);
    const GSTPeningCount = mediaListData.filter((m) => m.isGstPending).length;
    const TDSPeningCount = mediaListData.filter((m) => m.isTdsPending).length;

    finalMediaListData = finalMediaListData.map(
      ({
        tdsStatusFlags,
        isPendingAcrossPastMonths,
        _pastMonthPendingCount,
        _overallSummary,
        ...rest
      }) => rest,
    );

    let effectiveTotalCount = totalCount;
    if (needsFullFetch && !rowFilterMode) { // ✅ CHANGED — row filters page after the rows are filtered (below)
      effectiveTotalCount = finalMediaListData.length;
      finalMediaListData = finalMediaListData.slice(skip, skip + pageSize);
    }

    const filteredMediaIds = new Set(
      finalMediaListData.map((m) => String(m._id || m.mediaId)),
    );
    const filteredMediaDocs = overallPendingDocs.filter((doc) =>
      filteredMediaIds.has(String(doc._id)),
    );

    // ✅ CHANGED (PERF) — already downloaded above (same query and fields:
    // "status gstApplicableFlag mediaDetails updatedAt rentalPayment landOwners
    // ledger ledgerHistory gstBalanceHistory rentalDue rentalDueEntries")
    const globalMediaDocs = globalBaseDocs;
    

    // ✅ ensure rentalDue exists for global docs to ensure system-wide accuracy
    for (const media of globalMediaDocs) {
      await ensureRentalDueForCycles(
        media,
        requestedMonthYearParsed,
        req.user?.userName || "Admin",
      );
    }

    // ✅ NEW — overall outstanding totals across ALL sites in system
    const overallOutstandingTotals = globalMediaDocs.reduce(
      (acc, doc) => {
        const obj = doc.toObject ? doc.toObject() : doc;
        // ✅ FIXED — was missing requestedMonthYearParsed, so
        // getCurrentGstDue fell back to nextBillingDate (already advanced
        // past the live cycle) instead of the actual requested/current
        // month, causing this cycle's real GST due to get miscounted as
        // "previous" instead of "current".
        const s = computeOutstandingSummary(obj, requestedMonthYearParsed);
        acc.overallCurrentBaseRentDue += s.currentBaseRent;
        acc.overallCurrentGSTDue += s.currentGSTDue;
        acc.overallPreviousBaseRentDue += s.previousBaseRentDue;
        acc.overallPreviousGSTDue += s.previousGSTDue;
        acc.overallFectureRentalDue += s.fectureBaseReant;
        acc.overallFectureGSTDUe += s.fectureGstDue;
        acc.overallTotalOutstandingAmount += s.totalOutstandingAmount;
        return acc;
      },
      {
        overallCurrentBaseRentDue: 0,
        overallCurrentGSTDue: 0,
        overallPreviousBaseRentDue: 0,
        overallPreviousGSTDue: 0,
        overallFectureRentalDue: 0,
        overallFectureGSTDUe: 0,
        overallTotalOutstandingAmount: 0,
      },
    );

    const overallLedgerSummary = calculateOverallLedgerSummary(
      globalMediaDocs,
      requestedMonthYearParsed,
    );
const allMediaForCityFilter = await Media.find(
  {},
  "mediaDetails.city",
).lean();
const cityFilter = [
  ...new Set(
    allMediaForCityFilter.flatMap((item) =>
      (item.mediaDetails || []).map((d) => d.city),
    ),
  ),
].filter(Boolean).sort();
    // ✅ NEW — rent revision arrears: rows / amounts added per site, totals added
    // to the overall figures (sites without arrears unchanged, arrears: null)
    {
      const pageIds = finalMediaListData.map((m) => m._id || m.mediaId).filter(Boolean);
      const [pageArrearsDocs, lastRevisions, allArrearsDocs] = await Promise.all([
        Media.find({ _id: { $in: pageIds }, "arrearsDue.0": { $exists: true } }).select("arrearsDue rentalDue._id rentalDue.withGst rentalDue.dueMonth landOwners._id landOwners.paymentCategory").lean(), // ✅ CHANGED — + landowner category
        RentRevision.find({ mediaId: { $in: pageIds }, status: "Approved" }).sort({ approvedAt: -1 }).lean(),
        Media.find({ "mediaDetails.status": 1, "arrearsDue.0": { $exists: true } }).select("arrearsDue rentalDue.dueMonth").lean(),
      ]);
      // ✅ CHANGED — + site landowner category (Cash + Online owner → both rows)
      const arrearsById = new Map(pageArrearsDocs.map((d) => [String(d._id), withSiteOwnerCategory(d.arrearsDue || [], d.landOwners)]));
      const parentWithGstById = new Map();
      pageArrearsDocs.forEach((d) => (d.rentalDue || []).forEach((r) => parentWithGstById.set(String(r._id), r.withGst)));
      // ✅ NEW — bill months per site (advance adjusted = its bill is generated)
      const billMonthsById = new Map(
        pageArrearsDocs.map((d) => [String(d._id), new Set((d.rentalDue || []).map((r) => r && r.dueMonth).filter(Boolean))]),
      );
      const revisionById = new Map();
      lastRevisions.forEach((r) => {
        if (!revisionById.has(String(r.mediaId))) revisionById.set(String(r.mediaId), r);
      });
      finalMediaListData = finalMediaListData.map((m) => {
        const id = String(m._id || m.mediaId);
        return decorateLedgerItem(m, arrearsById.get(id) || [], revisionById.get(id) || null, parentWithGstById, billMonthsById.get(id) || null);
      });

      const t = overallArrearsTotals(allArrearsDocs);
      overallOutstandingTotals.overallArrearsDue = t.pending;
      overallOutstandingTotals.overallArrearsGSTDue = t.gstPending;
      overallOutstandingTotals.overallTotalOutstandingAmount += t.pending + t.gstPending;
      // ✅ NEW — rent revision advance totals
      const adv = overallArrearsTotals(allArrearsDocs, "advance");
      overallOutstandingTotals.overallAdvanceDue = adv.pending;
      overallOutstandingTotals.overallAdvanceGSTDue = adv.gstPending;
      overallOutstandingTotals.overallTotalOutstandingAmount += adv.pending + adv.gstPending;
      if (overallLedgerSummary && typeof overallLedgerSummary === "object") {
        const pendingTotal = t.pending + t.gstPending;
        if (typeof overallLedgerSummary.totalLedgerPendingAmount === "number") overallLedgerSummary.totalLedgerPendingAmount += pendingTotal;
        if (typeof overallLedgerSummary.overallDueMonthAmount === "number") overallLedgerSummary.overallDueMonthAmount += t.amount + t.gst;
        if (typeof overallLedgerSummary.totalOutstanding === "number") overallLedgerSummary.totalOutstanding += pendingTotal;
        const advPendingTotal = adv.pending + adv.gstPending;
        if (typeof overallLedgerSummary.totalLedgerPendingAmount === "number") overallLedgerSummary.totalLedgerPendingAmount += advPendingTotal;
        if (typeof overallLedgerSummary.totalOutstanding === "number") overallLedgerSummary.totalOutstanding += advPendingTotal;
        Object.assign(overallLedgerSummary, {
          arrearsAmount: t.amount,
          arrearsAmountSites: t.amountSites,
          arrearsPaid: t.paid,
          arrearsPaidSites: t.paidSites,
          arrearsPending: t.pending,
          arrearsPendingSites: t.pendingSites,
          arrearsGstPending: t.gstPending,
          arrearsGstPendingSites: t.gstPendingSites,
          // ✅ NEW — advance
          advanceAmount: adv.amount,
          advanceAmountSites: adv.amountSites,
          advancePaid: adv.paid,
          advancePaidSites: adv.paidSites,
          advancePending: adv.pending,
          advancePendingSites: adv.pendingSites,
          advanceGstPending: adv.gstPending,
          advanceGstPendingSites: adv.gstPendingSites,
          advanceAdjusted: adv.adjusted,
          advanceAdjustedSites: adv.adjustedSites,
        });
      }
    }

    // ✅ NEW — ownerApprovalDate on every ledger / gstBalanceHistory row (its bill's
    // date, null when the bill is not approved yet); New Bill / advance rows keep theirs
    {
      const pageIds = finalMediaListData.map((m) => m._id || m.mediaId).filter(Boolean);
      const approvalDocs = await Media.find({ _id: { $in: pageIds } }).select("rentalDue._id rentalDue.ownerApprovalDate").lean();
      const approvalDateByBillId = new Map();
      approvalDocs.forEach((d) => (d.rentalDue || []).forEach((r) => approvalDateByBillId.set(String(r._id), r.ownerApprovalDate || null)));
      const withApprovalDate = (rows) =>
        rows.map((g) => {
          if (!g || g.ownerApprovalDate !== undefined) return g;
          return { ...g, ownerApprovalDate: g.rentalDueId ? approvalDateByBillId.get(String(g.rentalDueId)) || null : null };
        });
      finalMediaListData = finalMediaListData.map((m) => ({
        ...m,
        ...(Array.isArray(m.ledger) ? { ledger: withApprovalDate(m.ledger) } : {}),
        ...(Array.isArray(m.gstBalanceHistory) ? { gstBalanceHistory: withApprovalDate(m.gstBalanceHistory) } : {}),
      }));
    }

    // ✅ NEW — paymentInfo on every ledger / gstBalanceHistory row (null when not
    // saved) + cmdApproval / paymentInfoStatus row filters, then the page
    let paymentInfoCounts;
    {
      const pageIds = finalMediaListData.map((m) => m._id || m.mediaId).filter(Boolean);
      const infoDocs = await Media.find({ _id: { $in: pageIds } })
        .select(wantCmdApprovalRows ? "ledgerPaymentInfo rentalDue landOwners ledger ledgerHistory gstBalanceHistory arrearsDue" : "ledgerPaymentInfo") // ✅ CHANGED — + arrearsDue (last CMD approval sort)
        .lean();
      const infosBySite = new Map(infoDocs.map((d) => [String(d._id), d.ledgerPaymentInfo || []]));
      // ✅ NEW — counts always with the old paid fallback (same numbers as the
      // paymentInfoStatus 1 / 2 / 3 / 4 tabs); rows of the cmdApproval-only list unchanged
      const countSourceData =
        rowFilterMode && wantPaymentInfoStatus === null
          ? finalMediaListData.map((m) => {
              const infos = infosBySite.get(String(m._id || m.mediaId)) || [];
              const opts = { oldPaid: true };
              return {
                ...m,
                ...(Array.isArray(m.ledger) ? { ledger: LedgerPaymentInfo.withRentPaymentInfo(m.ledger, infos, opts) } : {}),
                ...(Array.isArray(m.gstBalanceHistory) ? { gstBalanceHistory: LedgerPaymentInfo.withGstPaymentInfo(m.gstBalanceHistory, infos, opts) } : {}),
              };
            })
          : null;
      finalMediaListData = finalMediaListData.map((m) => {
        const infos = infosBySite.get(String(m._id || m.mediaId)) || [];
        const piOpts = { oldPaid: wantPaymentInfoStatus !== null }; // ✅ NEW — paymentInfoStatus tabs: old paid rows (UTR without saved details) = Completed
        return {
          ...m,
          ...(Array.isArray(m.ledger) ? { ledger: LedgerPaymentInfo.withRentPaymentInfo(m.ledger, infos, piOpts) } : {}),
          ...(Array.isArray(m.gstBalanceHistory) ? { gstBalanceHistory: LedgerPaymentInfo.withGstPaymentInfo(m.gstBalanceHistory, infos, piOpts) } : {}),
        };
      });
      if (rowFilterMode) {
        // cmdApproval — the same bills as landowner/site-filter cmdApproval: up to
        // currentMonth (else this month), CMD approved, not fully settled
        const cmdBySite = new Map();
        if (wantCmdApprovalRows) {
          const ref = requestedMonthYearParsed || (() => { const n = nowIST(); return { year: n.getUTCFullYear(), month: n.getUTCMonth() + 1 }; })();
          const refKey = ref.year * 12 + (ref.month - 1);
          infoDocs.forEach((d) => {
            const cmd = { approved: new Set(), open: new Set(), bills: new Map() };
            (d.rentalDue || []).forEach((due) => {
              const p = parseDueMonthLabel(due.dueMonth);
              if (!p || p.year * 12 + p.monthIdx > refKey) return;
              if (!LedgerPaymentInfo.cmdApprovedBill(due)) return;
              const id = String(due._id);
              cmd.approved.add(id);
              cmd.bills.set(id, due);
              if (!cmdDueSettledForLedger(d, d.landOwners, due)) cmd.open.add(id);
            });
            cmdBySite.set(String(d._id), cmd);
          });
        }
        const filterOpts = {
          cmdApproval: wantCmdApprovalRows,
          paymentInfoStatus: wantPaymentInfoStatus,
          cmdBySite,
          // ✅ NEW — Unpaid: bills up to currentMonth (else this month)
          refKey: (() => { const ref = requestedMonthYearParsed || (() => { const n = nowIST(); return { year: n.getUTCFullYear(), month: n.getUTCMonth() + 1 }; })(); return ref.year * 12 + (ref.month - 1); })(),
        };
        const r = LedgerPaymentInfo.filterLedgerRows(finalMediaListData, filterOpts);
        // ✅ CHANGED — cmdApproval only → counts from the old-paid-aware rows (same as the tabs)
        paymentInfoCounts = countSourceData ? LedgerPaymentInfo.filterLedgerRows(countSourceData, filterOpts).counts : r.counts;
        effectiveTotalCount = r.sites.length;
        // ✅ NEW — cmdApproval: last CMD approved site on top. ✅ CHANGED — the site's latest CMD
        // approval of ANY kind: rentalDue bill (CMD step approvedAt, any month) or New Bill /
        // Advance (arrearsDue approved on CMD approval: ownerApprovalDate / createdAt)
        if (wantCmdApprovalRows) {
          const ms = (v) => (v ? new Date(v).getTime() || 0 : 0);
          const docById = new Map(infoDocs.map((d) => [String(d._id), d]));
          const lastAt = (m) => {
            const d = docById.get(String(m._id || m.mediaId));
            if (!d) return 0;
            let t = 0;
            (d.rentalDue || []).forEach((due) => {
              if (!LedgerPaymentInfo.cmdApprovedBill(due)) return;
              (due.approvalSteps || []).forEach((s) => {
                if (Number(s.role) === 3 && Number(s.status) === 2) t = Math.max(t, ms(s.approvedAt));
              });
            });
            (d.arrearsDue || []).forEach((b) => {
              if (!b || (b.type !== "arrears" && b.type !== "advance")) return;
              if (Number(b.approvalStatus || 3) !== 3) return;
              t = Math.max(t, ms(b.ownerApprovalDate || b.createdAt));
            });
            return t;
          };
          r.sites = r.sites
            .map((m, i) => ({ m, i, t: lastAt(m) }))
            .sort((a, b) => b.t - a.t || a.i - b.i)
            .map(({ m, t }) => ({ ...m, lastCmdApprovedAt: t ? new Date(t).toISOString() : null }));
        }
        finalMediaListData = r.sites.slice(skip, skip + pageSize);
      }
      // ✅ NEW — output only: a row without payment details gets an empty
      // paymentInfo (status 0) instead of null; filters / counts above used null
      // ⛔ COMMENTED — empty default paymentInfo not sent (row without details → paymentInfo: null)
      // finalMediaListData = finalMediaListData.map((m) => ({
      //   ...m,
      //   ...(Array.isArray(m.ledger) ? { ledger: LedgerPaymentInfo.withDefaultPaymentInfo(m.ledger) } : {}),
      //   ...(Array.isArray(m.gstBalanceHistory) ? { gstBalanceHistory: LedgerPaymentInfo.withDefaultPaymentInfo(m.gstBalanceHistory) } : {}),
      // }));
    }

    // ✅ NEW — license ledger rows (CMD approved license requests; GST inside, no hold)
    const LicenseReqLedger = require("./LicenseMaster/LicenseRequestController");
    const licenseRowsByMedia = await LicenseReqLedger.licenseLedgerByMedia([
      ...overallPendingDocs.map((d) => d._id),
      ...finalMediaListData.map((m) => m._id || m.mediaId),
    ]);

    return successResponse(
      res,
      "Media list fetched successfully",
      {
        pageNumber: pageNumbers,
        count: pageSize,
        totalCount: effectiveTotalCount,
        totalPages: Math.ceil(effectiveTotalCount / pageSize),
        cityFilter,
        overallGstPendingAmount,
        overallTdsPendingAmount,
        overallPastMonthPendingCount,
        GSTPeningCount,
        TDSPeningCount,
        ...overallOutstandingTotals, // ✅ NEW
        overallLedgerSummary, // ✅ NEW
        ...(paymentInfoCounts ? { paymentInfoCounts } : {}), // ✅ NEW — only with cmdApproval / paymentInfoStatus
        // billGroups, // ✅ NEW
        mediaList: (await withBillNos(Media, finalMediaListData)).map((m) => ({
          ...m,
          licenseLedger: licenseRowsByMedia.get(String(m._id || m.mediaId)) || [], // ✅ NEW — CMD approved license requests
        })), // ✅ CHANGED — + billNo on bill rows
        licenseLedgerTotals: LicenseReqLedger.licenseLedgerTotals( // ✅ NEW — all sites of the list filter
          overallPendingDocs.flatMap((d) => licenseRowsByMedia.get(String(d._id)) || []),
        ),
      },
      200,
    );
  } catch (error) {
    console.error("listMediaByLedger error:", error);
    return errorResponse(
      res,
      "Something went wrong while fetching media list",
      { error: error.message },
      500,
    );
  }
};

/* ═══════════════════════════════════════════════════════════════════════
 * getLedgerHistory — ORIGINAL logic kept AS-IS. NEW: outstanding summary,
 * currentBillDate, gstOutstandingHistory/rentalOutstandingHistory blocks,
 * and the gstBalanceHistory dedupe fix appended to the response.
 * ═══════════════════════════════════════════════════════════════════════*/
function getAutoCurrentMonthYM() {
  const now = new Date();
  return { year: now.getUTCFullYear(), month: now.getUTCMonth() + 1 };
}

// ✅ ADDED — compares two {year, month} objects: negative if a < b,
// positive if a > b, 0 if equal.
function compareYM(a, b) {
  if (a.year !== b.year) return a.year - b.year;
  return a.month - b.month;
}

// ✅ ADDED — inclusive range check. A null bound means "unbounded" on
// that side (e.g. rangeStart: null means "from the beginning").
function isYMInRange(ym, rangeStart, rangeEnd) {
  if (rangeStart && compareYM(ym, rangeStart) < 0) return false;
  if (rangeEnd && compareYM(ym, rangeEnd) > 0) return false;
  return true;
}
// ✅ NEW — landOwnerId (and a rent row's paymentMode) not sent: a site with ONE
// landowner → that landowner (paymentMode from its category: Cash / Online; Cash +
// Online → must be sent). Rent rows and a bill's GST rows only (New Bill / Advance
// GST rows are site-level, no landowner). More landowners → error. Sent → unchanged.
// Returns { body } or { statusCode, message }.
async function fillSingleLandOwner(body) {
  const b = body || {};
  const isGst = String(b.entryType || "rent").toLowerCase() === "gst";
  const needOwner = !b.landOwnerId && (!isGst || (!b.gstBalanceHistoryId && b.rentalDueId));
  const needMode = !isGst && !b.paymentMode;
  if (!needOwner && !needMode) return { body: b };
  const media = await Media.findById(b.mediaId).select("landOwners._id landOwners.paymentCategory rentalDue._id").lean();
  if (!media) return { statusCode: 404, message: "Media not found" };
  // GST: only a rentalDue bill's GST row is per landowner
  if (isGst && !(media.rentalDue || []).some((r) => String(r._id) === String(b.rentalDueId))) return { body: b };
  const owners = media.landOwners || [];
  let owner = null;
  if (b.landOwnerId) owner = owners.find((o) => String(o._id) === String(b.landOwnerId)) || null;
  else if (owners.length === 1) owner = owners[0];
  else return { statusCode: 400, message: `landOwnerId is required — this bill has ${owners.length} landowners` };
  const out = { ...b, landOwnerId: b.landOwnerId || (owner ? String(owner._id) : b.landOwnerId) };
  if (needMode && owner) {
    const category = Number(owner.paymentCategory || 1);
    if (category === 3) return { statusCode: 400, message: "paymentMode is required — this landowner is paid Cash + Online" };
    out.paymentMode = category === 2 ? "Online" : "Cash";
  }
  return { body: out };
}

// one row's payment details → { statusCode, message } on error, else { action, data }
async function saveOneLedgerPaymentInfo(bodyIn, userName, now) {
  const { mediaId } = bodyIn || {};
  if (!mongoose.Types.ObjectId.isValid(String(mediaId || ""))) return { statusCode: 400, message: "mediaId is not a valid ObjectId" };
  const filled = await fillSingleLandOwner(bodyIn);
  if (filled.message) return filled;
  const body = filled.body;
  const parsed = LedgerPaymentInfo.parsePaymentInfoBody(body);
  if (parsed.error) return { statusCode: 400, message: parsed.error };
  const { key, values } = parsed;
  for (const k of ["rentalDueId", "landOwnerId", "gstBalanceHistoryId"]) {
    if (key[k] && !mongoose.Types.ObjectId.isValid(key[k])) return { statusCode: 400, message: k + " is not a valid ObjectId" };
  }

  const media = await Media.findById(mediaId)
    .select("ledgerPaymentInfo rentalDue._id rentalDue.dueMonth arrearsDue._id arrearsDue.dueMonth arrearsDue.type arrearsDue.owners landOwners._id landOwners.name gstBalanceHistory._id gstBalanceHistory.rentalDueId gstBalanceHistory.dueMonth")
    .lean();
  if (!media) return { statusCode: 404, message: "Media not found" };

  const same = (x, y) => String(x || "") === String(y || "");
  const rentalBill = key.rentalDueId ? (media.rentalDue || []).find((r) => same(r._id, key.rentalDueId)) || null : null;
  const bill = rentalBill || (key.rentalDueId ? (media.arrearsDue || []).find((r) => r && same(r._id, key.rentalDueId)) || null : null);
  const gstRow = key.gstBalanceHistoryId
    ? (media.gstBalanceHistory || []).find((g) => same(g._id, key.gstBalanceHistoryId)) ||
      (media.arrearsDue || []).find((r) => r && r.type === "advance" && same(r._id, key.gstBalanceHistoryId)) || // advance GST row _id = advance bill id
      null
    : null;
  if (key.entryType === "gst" && key.gstBalanceHistoryId && !gstRow) return { statusCode: 404, message: "gstBalanceHistoryId not found on this site" };
  if (key.rentalDueId && !bill) return { statusCode: 404, message: "rentalDueId not found on this site" };
  // ✅ NEW — a bill's GST row without _id (not paid yet) is per landowner → landOwnerId needed
  if (key.entryType === "gst" && !key.gstBalanceHistoryId && rentalBill && !key.landOwnerId) {
    return { statusCode: 400, message: "landOwnerId is required for a GST row without gstBalanceHistoryId (send the row's ownerId / landOwnerId)" };
  }
  if (key.landOwnerId) {
    const isOwner =
      (media.landOwners || []).some((o) => same(o._id, key.landOwnerId)) ||
      ((bill && bill.owners) || []).some((o) => same(o.landOwnerId, key.landOwnerId) || same(o.landOwnerMasterId, key.landOwnerId));
    if (!isOwner) return { statusCode: 400, message: "landOwnerId is not a landowner of this bill" };
  }

  const infos = media.ledgerPaymentInfo || [];
  const at = LedgerPaymentInfo.findInfoIndex(infos, key);
  let saved;
  let action;
  if (at >= 0) {
    const old = infos[at];
    const $set = { "ledgerPaymentInfo.$[p].updatedBy": userName, "ledgerPaymentInfo.$[p].updatedAt": now };
    Object.entries(values).forEach(([k, v]) => ($set["ledgerPaymentInfo.$[p]." + k] = v));
    // ✅ NEW — row ids learnt later (e.g. GST row got its _id once paid)
    if (key.gstBalanceHistoryId && !old.gstBalanceHistoryId) $set["ledgerPaymentInfo.$[p].gstBalanceHistoryId"] = new mongoose.Types.ObjectId(key.gstBalanceHistoryId);
    const before = {};
    LedgerPaymentInfo.PAYMENT_INFO_FIELDS.forEach((k) => (before[k] = old[k] ?? ""));
    await Media.updateOne(
      { _id: media._id },
      { $set, $push: { "ledgerPaymentInfo.$[p].history": { ...before, updatedBy: old.updatedBy || "", updatedAt: old.updatedAt || null, replacedBy: userName, replacedAt: now } } },
      { arrayFilters: [{ "p._id": old._id }], timestamps: false },
    );
    saved = { ...old, ...values, updatedBy: userName, updatedAt: now };
    action = "updated";
  } else {
    saved = {
      _id: new mongoose.Types.ObjectId(),
      ...key,
      rentalDueId: key.rentalDueId ? new mongoose.Types.ObjectId(key.rentalDueId) : null,
      landOwnerId: key.landOwnerId ? new mongoose.Types.ObjectId(key.landOwnerId) : null,
      gstBalanceHistoryId: key.gstBalanceHistoryId ? new mongoose.Types.ObjectId(key.gstBalanceHistoryId) : null,
      dueMonth: (bill && bill.dueMonth) || (gstRow && gstRow.dueMonth) || "",
      paymentThrough: "",
      typeOfPayment: "",
      bankRefNo: "",
      narration: "",
      ...values,
      createdBy: userName,
      createdAt: now,
      updatedBy: userName,
      updatedAt: now,
      history: [],
    };
    await Media.updateOne({ _id: media._id }, { $push: { ledgerPaymentInfo: saved } }, { timestamps: false });
    action = "created";
  }
  const { history, _id, ...data } = saved;
  return {
    action,
    data: { mediaId: media._id, ...data, paymentInfoStatus: 1, paymentInfoStatusLabel: LedgerPaymentInfo.STATUS_LABEL[1] },
  };
}

// ✅ NEW — POST /admin/ledger-payment-info-save: Payment Through / Type Of Payment /
// Bank Ref / Narration of ledger rows (entryType "rent") or GST rows ("gst"),
// saved before their UTR is entered. Same row again → updated (old values in history[]).
// Stored in media.ledgerPaymentInfo[]; ledger / GST rows and UTR logic unchanged.
//   { items: [ {...row}, ... ] } → many rows (any sites / landowners / months, max 200;
//     valid items saved, the others in errors[] with their index)
//   { ...row } (no items) → one row (same response as before)
const LEDGER_PAYMENT_INFO_MAX_ITEMS = 200;
exports.saveLedgerPaymentInfo = async (req, res) => {
  try {
    const userName = req.user?.userName || "";
    const body = req.body || {};

    if (body.items === undefined) {
      const r = await saveOneLedgerPaymentInfo(body, userName, nowIST());
      if (r.message) return errorResponse(res, r.message, null, r.statusCode);
      return successResponse(res, "Payment details saved", r.data, 200);
    }

    const items = body.items;
    if (!Array.isArray(items) || !items.length || items.length > LEDGER_PAYMENT_INFO_MAX_ITEMS) {
      return errorResponse(res, "items must be a non-empty array (max " + LEDGER_PAYMENT_INFO_MAX_ITEMS + ")", null, 400);
    }
    // same row twice in this request → the later item is used
    const keyOf = (it) => {
      const p = LedgerPaymentInfo.parsePaymentInfoBody(it);
      if (p.error) return null;
      const k = p.key;
      return k.entryType === "gst"
        ? [it.mediaId, "gst", k.gstBalanceHistoryId || k.rentalDueId + "|" + k.landOwnerId].join("|")
        : [it.mediaId, "rent", k.rentalDueId, k.landOwnerId, k.paymentMode].join("|");
    };
    const isObj = (it) => !!it && typeof it === "object" && !Array.isArray(it);
    const lastIndexOfKey = new Map();
    items.forEach((it, i) => {
      const k = isObj(it) ? keyOf(it) : null;
      if (k) lastIndexOfKey.set(k, i);
    });

    const now = nowIST();
    const saved = [];
    const errors = [];
    for (let i = 0; i < items.length; i += 1) {
      const it = items[i];
      if (!isObj(it)) {
        errors.push({ index: i, message: "item must be an object" });
        continue;
      }
      const ref = { mediaId: it.mediaId ?? null, rentalDueId: it.rentalDueId ?? null, landOwnerId: it.landOwnerId ?? null, gstBalanceHistoryId: it.gstBalanceHistoryId ?? null };
      const k = keyOf(it);
      if (k && lastIndexOfKey.get(k) !== i) {
        errors.push({ index: i, ...ref, message: "duplicate row in this request — later item used" });
        continue;
      }
      try {
        const r = await saveOneLedgerPaymentInfo(it, userName, now);
        if (r.message) errors.push({ index: i, ...ref, message: r.message });
        else saved.push({ index: i, action: r.action, ...r.data });
      } catch (e) {
        errors.push({ index: i, ...ref, message: e.message || "Save failed" });
      }
    }

    const data = { total: items.length, savedCount: saved.length, failedCount: errors.length, saved, errors };
    // every item failed → 400, saved / errors under data (same keys as a partial save)
    if (!saved.length) return res.status(400).json({ success: false, statusCode: 400, message: "Payment details not saved — 0 of " + items.length, data });
    return successResponse(
      res,
      "Payment details saved — " + saved.length + " of " + items.length + (errors.length ? " (" + errors.length + " failed)" : ""),
      data,
      200,
    );
  } catch (error) {
    console.error("saveLedgerPaymentInfo error:", error);
    return errorResponse(res, "Something went wrong while saving payment details", { error: error.message }, 500);
  }
};

// ✅ NEW — ledger-history ledgerType 2 (license ledger only) / 3 (EB Bill — not built yet → empty).
// No rent ledger build, no rentalDue writes. Same year / month range rule as the license rows
// of the full response (CMD approval month). License rows are site level (landOwnerMasterId not used).
async function getLedgerHistoryByType(res, opts) {
  const { ledgerType, validMediaIds, ownerMasterIdFilter, year, startMonth, endMonth, currentMonth, autoCurrentMonthYM, rangeStart, rangeEnd } = opts;
  const requestedFilters = {
    mediaId: validMediaIds,
    landOwnerMasterId: ownerMasterIdFilter,
    year: year || null,
    startMonth: startMonth || null,
    endMonth: endMonth || null,
    currentMonth: currentMonth || null,
    currentMonthResolved: `${String(autoCurrentMonthYM.month).padStart(2, "0")}-${autoCurrentMonthYM.year}`,
    ledgerType,
  };
  const mediaDocs = await Media.find({ _id: { $in: validMediaIds }, "mediaDetails.status": 1 })
    .select("mediaDetails._id mediaDetails.mediaCode mediaDetails.mediaName mediaDetails.status")
    .lean();
  const foundIds = new Set(mediaDocs.map((m) => String(m._id)));
  const notFoundMediaIds = validMediaIds.filter((id) => !foundIds.has(String(id)));

  if (ledgerType === 3) {
    return successResponse(res, "EB Bill ledger not available yet", {
      requestedFilters, notFoundMediaIds, mediaHistoryList: [], billGroups: [], summary: { totalMediaRequested: validMediaIds.length },
    }, 200);
  }

  const inRange = (d) => {
    const k = d.getUTCFullYear() * 12 + d.getUTCMonth();
    if (year && d.getUTCFullYear() !== Number(year)) return false;
    if (rangeStart && k < rangeStart.year * 12 + (rangeStart.month - 1)) return false;
    if (rangeEnd && k > rangeEnd.year * 12 + (rangeEnd.month - 1)) return false;
    return true;
  };
  const LicenseReqLedger = require("./LicenseMaster/LicenseRequestController");
  const rowsByMedia = await LicenseReqLedger.licenseLedgerByMedia(mediaDocs.map((m) => m._id), inRange);
  const mediaHistoryList = mediaDocs.map((m) => ({
    mediaId: m._id,
    mediaDetails: (m.mediaDetails || []).map((d) => ({ _id: d._id, mediaCode: d.mediaCode || "", mediaName: d.mediaName || "", mediaId: m._id })),
    licenseLedger: rowsByMedia.get(String(m._id)) || [],
  }));
  return successResponse(res, "License ledger history fetched successfully", {
    requestedFilters,
    notFoundMediaIds,
    mediaHistoryList,
    billGroups: [],
    summary: {
      totalMediaRequested: validMediaIds.length,
      licenseLedgerTotals: LicenseReqLedger.licenseLedgerTotals(mediaHistoryList.flatMap((b) => b.licenseLedger)),
    },
  }, 200);
}

exports.getLedgerHistory = async (req, res) => {
  try {
     const { mediaId, landOwnerMasterId, year, startMonth, endMonth, currentMonth } = req.body;
    if (!Array.isArray(mediaId) || mediaId.length === 0) {
      return errorResponse(res, "mediaId must be a non-empty array", null, 400);
    }
    const validMediaIds = mediaId.filter((id) =>
      mongoose.Types.ObjectId.isValid(id),
    );
    if (validMediaIds.length !== mediaId.length) {
      return errorResponse(
        res,
        "mediaId array contains an invalid ObjectId",
        null,
        400,
      );
    }

    let ownerMasterIdFilter = null;
    if (
      landOwnerMasterId !== undefined &&
      landOwnerMasterId !== null &&
      landOwnerMasterId !== ""
    ) {
      if (!Array.isArray(landOwnerMasterId) || landOwnerMasterId.length === 0) {
        return errorResponse(
          res,
          "landOwnerMasterId must be a non-empty array when provided",
          null,
          400,
        );
      }
      const validOwnerIds = landOwnerMasterId.filter((id) =>
        mongoose.Types.ObjectId.isValid(id),
      );
      if (validOwnerIds.length !== landOwnerMasterId.length) {
        return errorResponse(
          res,
          "landOwnerMasterId array contains an invalid ObjectId",
          null,
          400,
        );
      }
      ownerMasterIdFilter = validOwnerIds.map(String);
    }

    // ✅ ADDED — currentMonth, always "now" (rule #2).
     let autoCurrentMonthYM = getAutoCurrentMonthYM();
    if (currentMonth) {
      const parsedCurrentMonth = parseMonthYearParam(currentMonth);
      if (!parsedCurrentMonth) {
        return errorResponse(res, "currentMonth must be in MM-YYYY format", null, 400);
      }
      autoCurrentMonthYM = parsedCurrentMonth;
    }

    // ✅ ADDED — parse startMonth/endMonth ("MM-YYYY").
    const parsedStartMonth = startMonth ? parseMonthYearParam(startMonth) : null;
    const parsedEndMonth = endMonth ? parseMonthYearParam(endMonth) : null;
    if (startMonth && !parsedStartMonth) {
      return errorResponse(res, "startMonth must be in MM-YYYY format", null, 400);
    }
    if (endMonth && !parsedEndMonth) {
      return errorResponse(res, "endMonth must be in MM-YYYY format", null, 400);
    }

    // ✅ ADDED — priority logic, exactly as specified:
    let rangeStart = null;
    let rangeEnd = null;
    if (parsedStartMonth && parsedEndMonth) {
      // both given → ONLY startMonth -> endMonth, currentMonth NOT applied (rule #5)
      rangeStart = parsedStartMonth;
      rangeEnd = parsedEndMonth;
    } else if (parsedStartMonth) {
      // startMonth only → startMonth -> currentMonth (rule #4)
      rangeStart = parsedStartMonth;
      rangeEnd = autoCurrentMonthYM;
    } else if (parsedEndMonth) {
      // endMonth only → up to endMonth, no currentMonth fallback (rule #6)
      rangeStart = null;
      rangeEnd = parsedEndMonth;
    } else {
      // neither → currentMonth logic (rule #3)
      rangeStart = null;
      rangeEnd = autoCurrentMonthYM;
    }

    // ✅ NEW — ledgerType: not sent → everything (unchanged); 1 → rent ledger / GST only;
    // 2 → license ledger only; 3 → EB Bill (module not built yet → empty)
    const rawLedgerType = req.body.ledgerType;
    let ledgerType = null;
    if (rawLedgerType !== undefined && rawLedgerType !== null && rawLedgerType !== "") {
      ledgerType = Number(rawLedgerType);
      if (![1, 2, 3].includes(ledgerType)) return errorResponse(res, "ledgerType must be 1, 2 or 3", null, 400);
    }
    if (ledgerType === 2 || ledgerType === 3) {
      return getLedgerHistoryByType(res, {
        ledgerType, validMediaIds, ownerMasterIdFilter, year, startMonth, endMonth, currentMonth, autoCurrentMonthYM, rangeStart, rangeEnd,
      });
    }

    const mediaDocs = await Media.find({ _id: { $in: validMediaIds }, "mediaDetails.status": 1 })
      .select(
        "mediaDetails rentalPayment rentalDueHistory ledgerHistory ledger withGst1Ledger landOwners agreement gstBalanceHistory tdsBalanceHistory rentalDue pendingMonths previousLedger appraisal arrearsDue",
      )
      .lean();

    // ✅ NEW — rent revision arrears: last approved revision per site, and the
    // requested year / month range (arrears rows outside it are not added)
    const historyRevisionById = new Map();
    {
      const arrearsMediaIds = mediaDocs.filter((m) => (m.arrearsDue || []).length).map((m) => m._id);
      if (arrearsMediaIds.length) {
        const revs = await RentRevision.find({ mediaId: { $in: arrearsMediaIds }, status: "Approved" }).sort({ approvedAt: -1 }).lean();
        revs.forEach((r) => {
          if (!historyRevisionById.has(String(r.mediaId))) historyRevisionById.set(String(r.mediaId), r);
        });
      }
    }
    const arrearsInRange = (d) => {
      const k = d.getUTCFullYear() * 12 + d.getUTCMonth();
      if (year && d.getUTCFullYear() !== Number(year)) return false;
      if (rangeStart && k < rangeStart.year * 12 + (rangeStart.month - 1)) return false;
      if (rangeEnd && k > rangeEnd.year * 12 + (rangeEnd.month - 1)) return false;
      return true;
    };

    const foundIds = new Set(mediaDocs.map((m) => String(m._id)));
    const notFoundIds = validMediaIds.filter((id) => !foundIds.has(String(id)));

    const overdueHistories = validMediaIds.length > 0 ? await OverDueHistory.find({ mediaId: { $in: validMediaIds.map(id => new mongoose.Types.ObjectId(id)) } }).lean() : [];
    const overdueHistoryMap = new Map();
    overdueHistories.forEach((oh) => {
      const mId = String(oh.mediaId);
      if (!overdueHistoryMap.has(mId)) {
        overdueHistoryMap.set(mId, []);
      }
      overdueHistoryMap.get(mId).push(oh);
    });

    const mediaHistoryList = [];
    for (const media of mediaDocs) {
      // ✅ NEW — ensure rentalDue exists for all elapsed cycles so history can link to real IDs
      await ensureRentalDueForCycles(media, autoCurrentMonthYM, req.user?.userName || "Admin");

      const block = buildSingleMediaHistoryBlock(media, {
        year,
        ownerMasterIdFilter,
        rangeStart,
        rangeEnd,
        autoCurrentMonthYM,
      });

      const siteOverdueRecords = overdueHistoryMap.get(String(media._id)) || [];
      const siteOverDueRemarks = [];
      siteOverdueRecords.forEach((oh) => {
        if (Array.isArray(oh.overDueRemarks)) {
          oh.overDueRemarks.forEach((r) => {
            const remarkObj = r.toObject ? r.toObject() : r;
            siteOverDueRemarks.push({
              ...remarkObj,
              dueMonth: oh.dueMonth || "",
            });
          });
        }
      });

      // ✅ NEW — arrears rows / GST / outstanding added (sites without arrears: arrears null)
      const parentWithGstById = new Map((media.rentalDue || []).map((r) => [String(r._id), r.withGst]));
      const blockWithArrears = decorateLedgerHistoryBlock(
        block,
        withSiteOwnerCategory(media.arrearsDue || [], media.landOwners), // ✅ CHANGED — + site landowner category
        historyRevisionById.get(String(media._id)) || null,
        parentWithGstById,
        arrearsInRange,
        new Set((media.rentalDue || []).map((r) => r && r.dueMonth).filter(Boolean)), // ✅ NEW — advance adjusted
        ownerMasterIdFilter, // ✅ NEW — New Bill / advance totals → filtered landowners only
      );

      mediaHistoryList.push({
        ...blockWithArrears,
        overDueRemarks: siteOverDueRemarks,
      });
    }

    // ✅ NEW — license ledger rows (CMD approved license requests, paid + unpaid),
    // CMD approval month inside the requested year / month range
    const LicenseReqLedger = require("./LicenseMaster/LicenseRequestController");
    if (ledgerType !== 1) { // ✅ CHANGED — ledgerType 1 → no license rows
      const historyLicenseRows = await LicenseReqLedger.licenseLedgerByMedia(mediaDocs.map((m) => m._id), arrearsInRange);
      mediaDocs.forEach((m, i) => {
        if (mediaHistoryList[i]) mediaHistoryList[i].licenseLedger = historyLicenseRows.get(String(m._id)) || [];
      });
    }

    const summary = mediaHistoryList.reduce(
      (acc, block) => {
        acc.totalMediaRequested = validMediaIds.length;
        if (block.landOwners.length > 0 || !ownerMasterIdFilter) {
          acc.totalMediaWithMatchingOwner += 1;
        }
        acc.overallCurrentBaseRentDue += block.outstanding.currentBaseRent;
        acc.overallCurrentGSTDue += block.outstanding.currentGSTDue;
        acc.overallPreviousBaseRentDue += block.outstanding.previousBaseRentDue;
        acc.overallPreviousGSTDue += block.outstanding.previousGSTDue;
        acc.overallFectureRentalDue += block.outstanding.fectureBaseReant;
        acc.overallFectureGSTDUe += block.outstanding.fectureGstDue;
        acc.overallTotalOutstandingAmount +=
          block.outstanding.totalOutstandingAmount;
        return acc;
      },
      {
        totalMediaRequested: validMediaIds.length,
        totalMediaWithMatchingOwner: 0,
        overallCurrentBaseRentDue: 0,
        overallCurrentGSTDue: 0,
        overallPreviousBaseRentDue: 0,
        overallPreviousGSTDue: 0,
        overallFectureRentalDue: 0,
        overallFectureGSTDUe: 0,
        overallTotalOutstandingAmount: 0,
      },
    );

    // ✅ NEW — rent revision arrears totals
    summary.overallArrearsDue = mediaHistoryList.reduce((t, b) => t + Number(b.outstanding?.arrearsDue || 0), 0);
    summary.overallArrearsGSTDue = mediaHistoryList.reduce((t, b) => t + Number(b.outstanding?.arrearsGSTDue || 0), 0);
    // ✅ NEW — rent revision advance totals (already in overallTotalOutstandingAmount via outstanding)
    summary.overallAdvanceDue = mediaHistoryList.reduce((t, b) => t + Number(b.outstanding?.advanceDue || 0), 0);
    summary.overallAdvanceGSTDue = mediaHistoryList.reduce((t, b) => t + Number(b.outstanding?.advanceGSTDue || 0), 0);
    // ✅ NEW — license ledger totals (separate; the totals above are unchanged)
    if (ledgerType !== 1) summary.licenseLedgerTotals = LicenseReqLedger.licenseLedgerTotals(mediaHistoryList.flatMap((b) => b.licenseLedger || [])); // ✅ CHANGED — not for ledgerType 1

    // ✅ NEW — same billGroups collapsing as listMediaByLedger, applied
    // across every media block's ledgerHistory months. Groups real
    // (non-virtual) entries sharing a utrNumber into one row spanning
    // all the sites/owners it actually paid for.
    const billGroupsMap = new Map();
    mediaHistoryList.forEach((block) => {
      const nextBillingDate = block.rentalPayment?.nextBillingDate;
      (block.ledgerHistory || []).forEach((yearEntry) => {
        (yearEntry.months || []).forEach((monthEntry) => {
          const allEntries = [
            ...(monthEntry.ledger || []),
            ...(monthEntry.withGst1Ledger || []),
          ];
          allEntries.forEach((entry) => {
            if (entry.isVirtual) return;
            if (!entry.utrNumber || String(entry.utrNumber).trim() === "")
              return;
            const monthKey = entry.month || monthEntry.month || "";
            const groupKey = `${entry.utrNumber}_${monthKey}`;

            if (!billGroupsMap.has(groupKey)) {
              billGroupsMap.set(groupKey, {
                billGroupId: groupKey,
                dueMonth: monthKey,
                paymentMode: entry.paymentMode,
                utrNumber: entry.utrNumber,
                date: entry.date,
                landOwners: [],
                sites: [],
                totalAmount: 0,
                breakdown: {
                  currentAmount: 0,
                  pastCycleAmount: 0,
                  outstandingAmount: 0,
                }, // ✅ NEW
              });
            }
            const group = billGroupsMap.get(groupKey);

            // ✅ NEW — inferred targetType per site
            const inferredTargetType = classifyDueMonthTargetType(
              monthKey,
              nextBillingDate,
            );

            if (
              !group.landOwners.some(
                (o) => String(o.landOwnerId) === String(entry.landOwnerId),
              )
            ) {
              group.landOwners.push({
                landOwnerId: entry.landOwnerId,
                landOwnerName: entry.landOwnerName,
              });
            }
            group.sites.push({
              mediaId: block.mediaId,
              mediaName: block.mediaName,
              landOwnerId: entry.landOwnerId,
              amount: Number(entry.amount || 0),
              rentalDueId: entry.rentalDueId || null,
              targetType: inferredTargetType, // ✅ NEW
            });
            group.totalAmount += Number(entry.amount || 0);
            if (inferredTargetType === "current")
              group.breakdown.currentAmount += Number(entry.amount || 0);
            else group.breakdown.pastCycleAmount += Number(entry.amount || 0);
          });
        });
      });
    });
    const billGroups = Array.from(billGroupsMap.values()).filter(
      (g) => g.sites.length > 1,
    );

    return successResponse(
      res,
      "Ledger history fetched successfully",
      {
        requestedFilters: {
          mediaId: validMediaIds,
          landOwnerMasterId: ownerMasterIdFilter,
          year: year || null,
          startMonth: startMonth || null,
          endMonth: endMonth || null,
          currentMonth: currentMonth || null, // ✅ CHANGED — echoes what the frontend actually sent
          currentMonthResolved: `${String(autoCurrentMonthYM.month).padStart(2, "0")}-${autoCurrentMonthYM.year}`, // ✅ RENAMED from currentMonthAuto — the value actually used (frontend's, or server fallback)
          ...(ledgerType ? { ledgerType } : {}), // ✅ NEW — echoed only when sent
        },
        notFoundMediaIds: notFoundIds,
        mediaHistoryList: await withBillNos(Media, mediaHistoryList), // ✅ CHANGED — + billNo on bill rows
        billGroups, // ✅ NEW
        summary,
      },
      200,
    );
  } catch (error) {
    console.error("getLedgerHistory error:", error);
    return errorResponse(
      res,
      "Something went wrong while fetching ledger history",
      { error: error.message },
      500,
    );
  }
};


function buildSingleMediaHistoryBlock(
  media,
   { year, ownerMasterIdFilter, rangeStart, rangeEnd, autoCurrentMonthYM },
) {
  // ✅ NEW — cap the walk range by "now" to avoid synthetic future cycles
  const cycleWalkLimit = (rangeEnd && autoCurrentMonthYM)
    ? (isYMInRange(rangeEnd, null, autoCurrentMonthYM) ? rangeEnd : autoCurrentMonthYM)
    : (rangeEnd || autoCurrentMonthYM);

  // ── landOwnerMasterId -> matching embedded landOwners._id set ──
  const allLandOwners = media.landOwners || [];
  const matchingLandOwners = ownerMasterIdFilter
    ? allLandOwners.filter((o) =>
        ownerMasterIdFilter.includes(String(o.landOwnerMasterId)),
      )
    : allLandOwners;
  const matchingOwnerIdSet = new Set(
    matchingLandOwners.map((o) => String(o._id)),
  );
  // ✅ ADDED — also include master IDs in the matching set to handle different ID mapping styles
  const matchingMasterIdSet = new Set(
    matchingLandOwners.map((o) => String(o.landOwnerMasterId)),
  );
  const matchingNamesSet = new Set(
    matchingLandOwners.map((o) => o.name),
  );

  const belongsToMatchingOwner = (landOwnerId, landOwnerName) =>
    !ownerMasterIdFilter ||
    !landOwnerId ||
    matchingOwnerIdSet.has(String(landOwnerId)) ||
    matchingMasterIdSet.has(String(landOwnerId)) ||
    (landOwnerName && matchingNamesSet.has(landOwnerName));

  if (ownerMasterIdFilter && matchingLandOwners.length === 0) {
    // No owner on this media matches the filter — return an empty-but-present block
    const emptyOutstanding = {
      currentBaseRent: 0,
      currentGSTDue: 0,
      previousBaseRentDue: 0,
      previousGSTDue: 0,
      totalOutstandingAmount: 0,
    };
const parentMediaId = media.mediaId || String(media._id);
const details = (media.mediaDetails || []).map((d) => ({
  ...d,
  mediaId: parentMediaId,
}));
    return {
     mediaId: parentMediaId,
      mediaDetails: details,
      landOwners: [],
      ledgerHistory: [],
       rentalDueEntries: buildAutoRentalDueEntries(media, autoCurrentMonthYM),
      gstPayment: false,
      tdsPayment: false,
      outstanding: emptyOutstanding,
      lastBillDate: formatDate(media.rentalPayment?.lastBillPaidDate),
      nextBillingDate: formatDate(media.rentalPayment?.nextBillingDate),
      currentBillDate: "",
      outStantStatus: media.rentalPayment?.outStantStatus ?? 0,
      gstOutstandingHistory: [],
      rentalOutstandingHistory: [],
      previousLedger: media.previousLedger || null,
      note: "No landOwner on this media matches the requested landOwnerMasterId — media included with empty history rather than silently dropped.",
    };
  }

  const mergeLedgerSources = (sourceA, sourceB, liveLedger, liveGst1Ledger) => {
    const yearMap = new Map();

    const addYearEntry = (yearEntry) => {
      if (!yearEntry || !yearEntry.year) return;
      const yearKey = String(yearEntry.year).trim();
      if (!yearMap.has(yearKey)) {
        yearMap.set(yearKey, new Map());
      }
      const monthMap = yearMap.get(yearKey);

      (yearEntry.months || []).forEach((monthEntry) => {
        if (!monthEntry || !monthEntry.month) return;
        const key = monthEntry.month.toLowerCase();

        if (!monthMap.has(key)) {
          monthMap.set(key, {
            month: monthEntry.month,
            entries: [...(monthEntry.entries || [])],
          });
        } else {
          monthMap.get(key).entries.push(...(monthEntry.entries || []));
        }
      });
    };

    (sourceA || []).forEach(addYearEntry);
    (sourceB || []).forEach(addYearEntry);

    // ✅ NEW — include live ledger entries in the history mapping too
    const allLive = [...(liveLedger || []), ...(liveGst1Ledger || [])].filter(Boolean);
    allLive.forEach((entry) => {
      const d = entry.cycle || entry.date;
      if (!d) return;
      const { year: yr, month: mon } = getYearAndMonthName(d);
      const yearKey = String(yr).trim();
      if (!yearMap.has(yearKey)) yearMap.set(yearKey, new Map());
      const monthMap = yearMap.get(yearKey);
      const monKey = mon.toLowerCase();
      if (!monthMap.has(monKey)) {
        monthMap.set(monKey, { month: mon, entries: [] });
      }
      // Avoid duplicating if this exact entry is somehow already there
      const alreadyPresent = monthMap.get(monKey).entries.some(e => String(e._id) === String(entry._id));
      if (!alreadyPresent) {
        monthMap.get(monKey).entries.push(entry);
      }
    });

    return Array.from(yearMap.entries()).map(([yr, monthMap]) => ({
      year: yr,
      months: Array.from(monthMap.values()),
    }));
  };

  let ledgerHistory = mergeLedgerSources(
    media.rentalDueHistory,
    media.ledgerHistory,
    media.ledger,
    media.withGst1Ledger
  );

  const effectiveYear = year ? String(year) : null;

  if (effectiveYear) {
    ledgerHistory = ledgerHistory.filter(
      (item) => String(item.year).trim() === String(effectiveYear).trim(),
    );
  }

  if (rangeStart || rangeEnd) {
    ledgerHistory = ledgerHistory
      .map((item) => ({
        ...item,
        months: (item.months || []).filter((m) => {
          const monthIdx = MONTH_NAMES.findIndex(
            (mn) => mn.toLowerCase() === String(m.month).trim().toLowerCase(),
          );
          if (monthIdx === -1) return false;
          const ym = { year: Number(item.year), month: monthIdx + 1 };
          return isYMInRange(ym, rangeStart, rangeEnd);
        }),
      }))
      .filter((item) => item.months.length > 0);
  }

  // ✅ used for outstanding/currentBillDate/auto-cycle-walk reference —
  // the upper bound of the resolved range.
  const effectiveMonthYear = cycleWalkLimit || null;
  const autoCyclesForHistory = getAllDueCycles(media, effectiveMonthYear);
  const allTimeCycles = getAllDueCycles(media, autoCurrentMonthYM);
  const expectedGstPerCycleTotal = resolveExpectedGstForCycle(media);

  // ✅ owner filter applied to every month bucket's raw entries up front
  if (ownerMasterIdFilter) {
    ledgerHistory = ledgerHistory.map((yearEntry) => ({
      ...yearEntry,
      months: yearEntry.months.map((monthEntry) => ({
        ...monthEntry,
        entries: (monthEntry.entries || []).filter((e) =>
          belongsToMatchingOwner(e.landOwnerId),
        ),
      })),
    }));
  }

  const isGstApplicableForOwner = (owner) => {
    if (!owner) return false;
    const owners = media.landOwners || [];
    const ownerGstAny = owners.some((o) => Number(o.gstApplicable) === 1 || Number(o.gstAmount || 0) > 0);
    const gstFlag = Number(media.gstApplicableFlag || 0);

    if (ownerGstAny || gstFlag === 2) {
      return Number(owner.gstApplicable) === 1 || Number(owner.gstAmount || 0) > 0;
    }

    if (Number(owner.gstApplicable) === 0 && owner.gstApplicable !== undefined) {
      return false;
    }

    if (Number(media.rentalPayment?.gstApplicable) === 1) return true;
    if (Number(owner.gstApplicable) === 1 || Number(owner.gstAmount || 0) > 0) return true;
    const siteFlag = Number(media.gstApplicableFlag || 0);
    const pastFlag = Number(media.pastgstApplicableFlag || 0);
    if ([1, 2].includes(siteFlag) || [1, 2].includes(pastFlag)) return true;
    if (Array.isArray(media.rentalDue)) {
      const hasDueGst = media.rentalDue.some(
        (d) => Number(d.gstAmount || 0) > 0 || [1, 2].includes(Number(d.withGst || 0)) || [1, 2].includes(Number(d.gstApplicableFlag || 0))
      );
      if (hasDueGst) return true;
    }
    return false;
  };

  const getOwnerPaymentInfo = (owner, cycleDate) => {
    if (!owner || !cycleDate) return { isPaid: false, date: null };

    const pc = paidCategoryOfCycle(media, owner, cycleDate) ?? Number(owner.paymentCategory || 1); // ✅ NEW — fully paid month keeps its paid mode(s)
    const modes = getRequiredModesShared(pc);
    let latestDate = null;

    const cycleYear = String(cycleDate.getUTCFullYear());
    const cycleMonthName = MONTH_NAMES[cycleDate.getUTCMonth()];
    const yearBucket = (ledgerHistory || []).find(y => String(y.year) === cycleYear);
    const monthBucket = yearBucket?.months?.find(m => m.month.toLowerCase() === cycleMonthName.toLowerCase());

    const allPaid = modes.every(mode => {
        const rentEntry = (monthBucket?.entries || []).find(e =>
            e.isUtrEntry !== true &&
            (e.status === 1 || (e.utrNumber && e.utrNumber.trim() !== "")) &&
            (String(e.landOwnerId) === String(owner._id) || String(e.landOwnerId) === String(owner.landOwnerMasterId)) &&
            e.paymentMode === mode
        );
        if (rentEntry && rentEntry.date) {
            const d = new Date(rentEntry.date);
            if (!latestDate || d > latestDate) latestDate = d;
        }
        return !!rentEntry;
    });
    return { isPaid: allPaid, date: latestDate };
  };

  let fullGstBalanceHistoryUnfiltered = dedupeGstBalanceHistory(
    Array.isArray(media.gstBalanceHistory) ? media.gstBalanceHistory : [],
  ).map(entry => {
    // ✅ FIXED — approved bill of the month first (a stale pending duplicate row gave withGst 0)
    const matchedDue = findRentalDueForMonth(media.rentalDue, entry.dueMonth);
    const isApproved = matchedDue?.approvalStatus === 3;
    // ✅ FIXED — Only trust withGst: 2 if the owner has appraised it.
    let effectiveWithGst = entry.withGst !== undefined ? entry.withGst : (isApproved ? (matchedDue?.withGst ?? 1) : 0);
    if (Number(effectiveWithGst) === 2 && !isApproved) {
        effectiveWithGst = 1; // Treat as tracked GST until appraised.
    }

    return {
      ...entry,
      withGst: effectiveWithGst,
      rentalDueId: entry.rentalDueId || matchedDue?._id || null,
      rentalDueApprovalStatus: matchedDue?.approvalStatus ?? 0, // ✅ ADDED
      isPaid: entry.isPaid,
      date: entry.date
    };
  });

  // ✅ NEW — Augment GST balance history with virtual entries for unpaid cycles
  // Use allTimeCycles to ensure history is NOT filtered by requested range
  if (expectedGstPerCycleTotal > 0) {
    allTimeCycles.forEach((cycleDate) => {
      const cycleMonthLabel = `${MONTH_NAMES[cycleDate.getUTCMonth()]} ${cycleDate.getUTCFullYear()}`;
      // ✅ FIXED — owner/GST amounts as of this cycle (appraisal-aware)
      const cycleMedia = mediaAsOfDate(media, cycleDate);
      const cycleExpectedGst = resolveExpectedGstForCycle(cycleMedia);
      matchingLandOwners.forEach((rawOwner) => {
        const owner = ownerAsOfDate(media, rawOwner, cycleDate);
        if (!isGstApplicableForOwner(owner)) return;

        const hasEntry = fullGstBalanceHistoryUnfiltered.some(
          (g) =>
            g.dueMonth === cycleMonthLabel &&
            String(g.ownerId || g.landOwnerId || "") === String(owner._id)
        );

        if (!hasEntry) {
          let ownerGst = 0;
          let gstFlag = Number(media.gstApplicableFlag || 0);
          if (gstFlag === 0) {
            const siteGst = Number(media.rentalPayment?.gstApplicable) === 1;
            const anyOwnerGst = (media.landOwners || []).some(o => Number(o.gstApplicable) === 1 || Number(o.gstAmount || 0) > 0);
            if (anyOwnerGst) gstFlag = 2;
            else if (siteGst) gstFlag = 1;
          }

          if (gstFlag === 2 && Number(owner.gstApplicable) !== 1 && Number(owner.gstAmount || 0) <= 0) {
            ownerGst = 0;
          } else if (gstFlag === 1 || (gstFlag === 2 && Number(cycleMedia.rentalPayment?.gstAmount || 0) > 0)) {
            const ownerCount = (media.landOwners || []).length || 1;
            ownerGst = Number(cycleMedia.rentalPayment?.gstAmount || 0) / ownerCount;
          } else {
            ownerGst = Number(owner.gstAmount || 0);
          }

          if (ownerGst <= 0 && cycleExpectedGst > 0 && gstFlag !== 2) {
            const ownerCount = (media.landOwners || []).length || 1;
            ownerGst = cycleExpectedGst / ownerCount;
          }

          if (ownerGst > 0) {
            // ✅ FIXED — approved bill of the month first (not a stale pending duplicate)
            const matchedDue = findRentalDueForMonth(media.rentalDue, cycleMonthLabel);
            const isApproved = matchedDue?.approvalStatus === 3;
            const effectiveWithGst = isApproved ? (matchedDue?.withGst ?? 1) : 0;

            let isPaid = false;
            let paymentDate = null;

            fullGstBalanceHistoryUnfiltered.push({
              dueMonth: cycleMonthLabel,
              cycle: cycleDate,
              gstAmount: ownerGst,
              isPaid,
              isVirtual: true,
              withGst: effectiveWithGst,
              ownerId: owner._id,
              ownerName: owner.name,
              landOwnerId: owner._id,
              landOwnerName: owner.name,
              rentalDueId: matchedDue?._id || null,
              rentalDueApprovalStatus: matchedDue?.approvalStatus ?? 0, // ✅ ADDED
              date: paymentDate
            });
          }
        }
      });
    });
    fullGstBalanceHistoryUnfiltered = dedupeGstBalanceHistory(fullGstBalanceHistoryUnfiltered);
    fullGstBalanceHistoryUnfiltered.sort((a, b) => new Date(a.cycle || a.date || 0) - new Date(b.cycle || b.date || 0));
  }
  const fullGstBalanceHistory = ownerMasterIdFilter
    ? fullGstBalanceHistoryUnfiltered.filter((g) =>
        belongsToMatchingOwner(g.ownerId || g.landOwnerId),
      )
    : fullGstBalanceHistoryUnfiltered;

  // ✅ NEW — rent revision ADVANCE in gstBalanceHistory: bill GST rows get
  // billType "bill" (the bill the advance is deducted from also gets the advance
  // amounts) and each advance bill with GST is its own GST row (_id = advance
  // bill id → paid with gstBalanceHistoryId / rentalDueId), after its month's rows
  {
    const advanceBills = (media.arrearsDue || []).filter((b) => b && b.type === "advance");
    const adjByMonth = new Map();
    advanceBills.forEach((b) => {
      if (!b.adjustInMonth) return;
      const cur = adjByMonth.get(b.adjustInMonth) || {
        totalRentalAmount: Number(b.billRent || 0),
        advanceAdjusted: 0,
        advanceGstAdjusted: 0,
        advanceRentalDueId: b._id,
      };
      cur.advanceAdjusted += Number(b.netPayable || 0);
      cur.advanceGstAdjusted += Number(b.gstAmount || 0);
      adjByMonth.set(b.adjustInMonth, cur);
    });
    fullGstBalanceHistory.forEach((g, i) => {
      if (!g || g.billType === "arrears" || g.billType === "newBill" || g.billType === "advance") return;
      fullGstBalanceHistory[i] = { ...g, billType: g.billType || "bill", ...(adjByMonth.get(g.dueMonth) || {}) };
    });

    const monthKeyOfLabel = (label) => {
      const p = parseDueMonthLabel(label);
      return p ? p.year * 12 + p.monthIdx : null;
    };
    advanceBills.forEach((b) => {
      const gstAmount = Number(b.gstAmount || 0);
      if (gstAmount <= 0) return;
      const gstPays = (b.payments || []).filter((p) => p.type === "gst" || Number(p.gstAmount || 0) > 0);
      const lastGst = gstPays.slice(-1)[0];
      const gstPaidFull = Number(b.gstPaid || 0) >= gstAmount;
      const row = {
        _id: b._id,
        rentalDueId: b._id,
        parentRentalDueId: null,
        billType: "advance",
        label: `${String(b.label || "").split(" (")[0]} GST`,
        adjustInMonth: b.adjustInMonth || "",
        rentRevisionId: b.rentRevisionId,
        dueMonth: b.dueMonth,
        cycle: b.dueDate,
        gstAmount,
        isPaid: gstPaidFull,
        isVirtual: !gstPaidFull,
        paidAmount: Number(b.gstPaid || 0),
        paidAt: lastGst ? lastGst.date : null,
        paidBy: lastGst ? lastGst.createdBy || "" : "",
        createdAt: b.createdAt || null,
        createdBy: b.createdBy || "",
        source: "rental",
        ownerId: null,
        ownerName: "",
        utrNumber: lastGst ? lastGst.utrNumber || "" : "",
        date: lastGst ? lastGst.date : null,
        remark: lastGst ? lastGst.remark || "" : "", // ✅ NEW
        bankRefNo: lastGst ? lastGst.bankRefNo || "" : "",
        isUtrEntry: gstPaidFull,
        withGst: Number(b.withGst || 0),
        rentalDueApprovalStatus: 3,
      };
      // after the last row of the same month, else before the first later month
      let at = -1;
      fullGstBalanceHistory.forEach((g, i) => {
        if (g && g.dueMonth === b.dueMonth) at = i;
      });
      if (at < 0) {
        const key = monthKeyOfLabel(b.dueMonth);
        const later = fullGstBalanceHistory.findIndex((g) => {
          const k = g ? monthKeyOfLabel(g.dueMonth) : null;
          return key !== null && k !== null && k > key;
        });
        at = later < 0 ? fullGstBalanceHistory.length - 1 : later - 1;
      }
      fullGstBalanceHistory.splice(at + 1, 0, row);
    });
  }

  // let fullRentalOutstandingHistory = (media.rentalPayment?.rentalOutstandingHistory || []).map(h => {
  //   if (h.cycle) return h;
  //   const parsed = parseDueMonthLabel(h.dueMonth);
  //   return {
  //     ...h,
  //     cycle: parsed ? new Date(Date.UTC(parsed.year, parsed.monthIdx, 1)) : null
  //   };
  // });
let fullRentalOutstandingHistory = (media.rentalPayment?.rentalOutstandingHistory || []).map(h => {
  const parsed = parseDueMonthLabel(h.dueMonth);
  const matchedDue = findRentalDueForMonth(media.rentalDue, h.dueMonth); // ✅ FIXED — approved bill first
  const inferredWithGst = matchedDue ? matchedDue.withGst : (resolveExpectedGstForCycle(media) > 0 ? 1 : 0);

  return {
    ...h,
    withGst: h.withGst ?? inferredWithGst,
    cycle: h.cycle || (parsed ? new Date(Date.UTC(parsed.year, parsed.monthIdx, 1)) : null)
  };
});

  const liveCycleKeyForOutstanding = allTimeCycles.length > 0
    ? `${allTimeCycles[allTimeCycles.length - 1].getUTCFullYear()}-${allTimeCycles[allTimeCycles.length - 1].getUTCMonth()}`
    : null;

  allTimeCycles.forEach((cycleDate) => {
    const cycleMonthLabel = `${MONTH_NAMES[cycleDate.getUTCMonth()]} ${cycleDate.getUTCFullYear()}`;
    if (fullRentalOutstandingHistory.some((h) => h.dueMonth === cycleMonthLabel)) return;

    const cycleKey = `${cycleDate.getUTCFullYear()}-${cycleDate.getUTCMonth()}`;
    const isLiveCycle = cycleKey === liveCycleKeyForOutstanding;

    let cycleTotal = 0;
    let cycleUnpaid = 0;
    let cycleTds = 0;
    let maxPaymentDate = null;
    let latestRemark = ""; // ✅ NEW — remark of the latest rent payment of this cycle
    let latestBankRef = ""; // Bank Reference of the latest rent payment of this cycle
    // ✅ FIXED — rent/owner/GST amounts as of this cycle (appraisal-aware)
    const cycleMedia = mediaAsOfDate(media, cycleDate);
const matchedDueForMonth = findRentalDueForMonth(media.rentalDue, cycleMonthLabel); // ✅ FIXED — approved bill first (stale pending duplicate gave withGst 0)
const effectiveWithGstForMonth = matchedDueForMonth ? matchedDueForMonth.withGst : (resolveExpectedGstForCycle(cycleMedia) > 0 ? 1 : 0);
    matchingLandOwners.forEach((rawOwner) => {
      const owner = ownerAsOfDate(media, rawOwner, cycleDate);
      // ✅ NEW — fully paid month keeps the mode(s) it was paid in (owner's category changed later)
      const ownerCycleEntries = isLiveCycle
        ? (media.ledger || []).filter((e) => e.status === 1)
        : (((media.ledgerHistory || []).find((y) => y.year === String(cycleDate.getUTCFullYear()))?.months || [])
            .find((m) => String(m.month || "").toLowerCase() === MONTH_NAMES_FOR_CYCLES[cycleDate.getUTCMonth()].toLowerCase())?.entries || []);
      const paidCategory = paidCategoryForCycle(ownerCycleEntries, owner);
      const paidInOtherCategory = paidCategory !== null && paidCategory !== Number(owner.paymentCategory || 1);
      const paymentCategory = paidCategory ?? Number(owner.paymentCategory || 1);
      cycleTds += Number(owner.tdsAmount || 0);

      // const matchedDueForMonth = (media.rentalDue || []).find(d => d.dueMonth === cycleMonthLabel);
      // const effectiveWithGstForMonth = matchedDueForMonth ? matchedDueForMonth.withGst : (resolveExpectedGstForCycle(media) > 0 ? 1 : 0);

      getRequiredModesShared(paymentCategory).forEach((mode) => {
        let amt = (mode === "Cash"
            ? Number(owner.cashAmount || owner.shareAmount || 0)
            : Number(owner.onlineAmount || owner.shareAmount || 0));

        // ✅ If Direct GST, add it to the base rent total
        if (Number(effectiveWithGstForMonth) === 2) {
            let gstFlag = Number(media.gstApplicableFlag || 0);
            if (gstFlag === 0) {
                const siteGst = Number(media.rentalPayment?.gstApplicable) === 1;
                const ownerGst = (media.landOwners || []).some((o) => Number(o.gstApplicable) === 1);
                if (ownerGst) gstFlag = 2;
                else if (siteGst) gstFlag = 1;
            }
            let ownerGst = 0;
            if (gstFlag === 1) {
                ownerGst = Number(cycleMedia.rentalPayment?.gstAmount || 0) / (media.landOwners?.length || 1);
            } else {
                ownerGst = Number(owner.gstAmount || 0);
            }
            if (paymentCategory !== 3 || mode === "Online") {
                amt += ownerGst;
            }
        }

        // ✅ NEW — paid in another category: this mode's expected amount = what was paid in it
        if (paidInOtherCategory) {
          amt = ownerCycleEntries
            .filter((e) => e.isUtrEntry !== true && e.paymentMode === mode && String(e.landOwnerId) === String(owner._id))
            .reduce((sum, e) => sum + Number(e.amount || 0), 0);
        }
        cycleTotal += amt;

        let entry = null;
        if (isLiveCycle) {
          entry = (media.ledger || []).find(
            (e) =>
              e.status === 1 &&
              String(e.landOwnerId) === String(owner._id) &&
              e.paymentMode === mode,
          );
        } else {
          const cycleYear = String(cycleDate.getUTCFullYear());
          const cycleMonthName = MONTH_NAMES_FOR_CYCLES[cycleDate.getUTCMonth()];
          const yearBucket = (media.ledgerHistory || []).find((y) => y.year === cycleYear);
          const monthBucket = yearBucket?.months?.find(
            (m) => m.month.toLowerCase() === cycleMonthName.toLowerCase(),
          );
          entry = (monthBucket?.entries || []).find(
            (e) =>
              e.isUtrEntry !== true &&
              e.paymentMode === mode &&
              String(e.landOwnerId) === String(owner._id),
          );
        }

        if (entry) {
          if (entry.date) {
            const d = new Date(entry.date);
            if (!maxPaymentDate || d > maxPaymentDate) maxPaymentDate = d;
            if (entry.remark && (!latestRemark || d >= maxPaymentDate)) latestRemark = entry.remark; // ✅ NEW
            if (entry.bankRefNo && (!latestBankRef || d >= maxPaymentDate)) latestBankRef = entry.bankRefNo;
          } else if (entry.remark && !latestRemark) {
            latestRemark = entry.remark; // ✅ NEW
          }
          if (!entry.date && entry.bankRefNo && !latestBankRef) latestBankRef = entry.bankRefNo;
        } else {
          cycleUnpaid += amt;
        }
      });
    });

    const isPaid = cycleUnpaid === 0;

    fullRentalOutstandingHistory.push({
      dueMonth: cycleMonthLabel,
      baseRentOutstandingAmount: cycleTotal,
      withGst: effectiveWithGstForMonth,
      tdsAmount: cycleTds,
      isPaid,
      isVirtual: true,
      date: isPaid ? maxPaymentDate : null,
      remark: isPaid ? latestRemark : "", // ✅ NEW — remark of the rent payment
      bankRefNo: isPaid ? latestBankRef : "",
      updatedAt: null,
      updatedBy: "",
      cycle: cycleDate,
    });
  });

  // ✅ NEW — rent revision ADVANCE: generated bill rows get billType "bill"
  // (the bill the advance is deducted from also gets the advance amounts) and
  // each advance bill (media.arrearsDue[], type "advance") is its own row,
  // after its month's row. Saved old-outstanding rows are not changed.
  {
    const advanceBills = (media.arrearsDue || []).filter((b) => b && b.type === "advance");
    const adjByMonth = new Map();
    advanceBills.forEach((b) => {
      if (!b.adjustInMonth) return;
      const cur = adjByMonth.get(b.adjustInMonth) || {
        totalRentalAmount: Number(b.billRent || 0),
        advanceAdjusted: 0,
        advanceGstAdjusted: 0,
        advanceRentalDueId: b._id,
      };
      cur.advanceAdjusted += Number(b.netPayable || 0);
      cur.advanceGstAdjusted += Number(b.gstAmount || 0);
      adjByMonth.set(b.adjustInMonth, cur);
    });
    fullRentalOutstandingHistory = fullRentalOutstandingHistory.map((h) =>
      h && h.isVirtual === true ? { ...h, billType: "bill", ...(adjByMonth.get(h.dueMonth) || {}) } : h,
    );

    const monthKeyOfLabel = (label) => {
      const p = parseDueMonthLabel(label);
      return p ? p.year * 12 + p.monthIdx : null;
    };
    // ✅ CHANGED — New Bill (rent revision arrears, type "arrears") rows too
    const parentWithGstById = new Map((media.rentalDue || []).map((d) => [String(d._id), d.withGst]));
    const revisionBills = (media.arrearsDue || []).filter((b) => b && (b.type === "advance" || b.type === "arrears"));
    revisionBills.forEach((b) => {
      const isAdvance = b.type === "advance";
      // ✅ CHANGED — New Bill with no GST → withGst 0 (shown only)
      const withGst = isAdvance ? Number(b.withGst || 0) : Number(b.gstAmount || 0) > 0 ? effectiveWithGst(b, parentWithGstById.get(String(b.parentRentalDueId))) : 0;
      const lastPay = (b.payments || []).filter((p) => p.type === "rental").slice(-1)[0];
      const rentPending = Math.max(0, Math.round(Number(b.netPayable || 0) - Number(b.rentPaid || 0)));
      const paid = rentPending === 0;
      const row = {
        _id: b._id,
        rentalDueId: b._id,
        dueMonth: b.dueMonth,
        billType: isAdvance ? "advance" : "newBill",
        label: isAdvance ? b.label : newBillLabel(b.label),
        ...(isAdvance ? { adjustInMonth: b.adjustInMonth || "" } : { parentRentalDueId: b.parentRentalDueId || null }),
        rentRevisionId: b.rentRevisionId,
        baseRentOutstandingAmount: Number(b.netPayable || 0) + (withGst === 2 ? Number(b.gstAmount || 0) : 0),
        withGst,
        gstAmount: Number(b.gstAmount || 0),
        tdsAmount: 0, // ✅ CHANGED — no TDS on an advance / New Bill
        paidAmount: Number(b.rentPaid || 0),
        pendingAmount: rentPending,
        isPaid: paid,
        isVirtual: !paid,
        date: paid && lastPay ? lastPay.date : null,
        remark: paid && lastPay ? lastPay.remark || "" : "", // ✅ NEW
        bankRefNo: paid && lastPay ? lastPay.bankRefNo || "" : "",
        updatedAt: lastPay ? lastPay.createdAt || null : null,
        updatedBy: lastPay ? lastPay.createdBy || "" : "",
        cycle: b.dueDate,
      };
      // after the last row of the same month, else before the first later month
      let at = -1;
      fullRentalOutstandingHistory.forEach((h, i) => {
        if (h && h.dueMonth === b.dueMonth) at = i;
      });
      if (at < 0) {
        const key = monthKeyOfLabel(b.dueMonth);
        const later = fullRentalOutstandingHistory.findIndex((h) => {
          const k = h ? monthKeyOfLabel(h.dueMonth) : null;
          return key !== null && k !== null && k > key;
        });
        at = later < 0 ? fullRentalOutstandingHistory.length - 1 : later - 1;
      }
      fullRentalOutstandingHistory.splice(at + 1, 0, row);
    });
  }

  let gstPayment = false;
  if (fullGstBalanceHistory.length > 0) {
    gstPayment = fullGstBalanceHistory.some(
      (entry) => !entry.utrNumber || entry.utrNumber.trim() === "",
    );
  }

  const fullTdsBalanceHistoryUnfiltered = Array.isArray(media.tdsBalanceHistory)
    ? media.tdsBalanceHistory
    : [];
  const fullTdsBalanceHistory = ownerMasterIdFilter
    ? fullTdsBalanceHistoryUnfiltered.filter((t) =>
        belongsToMatchingOwner(t.landOwnerId),
      )
    : fullTdsBalanceHistoryUnfiltered;

  let tdsPayment = false;
  if (fullTdsBalanceHistory.length > 0) {
    tdsPayment = fullTdsBalanceHistory.some(
      (entry) =>
        entry.isUtrEntry === false ||
        !entry.utrNumber ||
        entry.utrNumber.trim() === "",
    );
  }

  const dedupeByKey = (entries, getKey) => {
    const withPos = entries.map((entry, pos) => ({ entry, pos }));
    const sorted = withPos.sort(
      (a, b) => new Date(b.entry.updatedAt) - new Date(a.entry.updatedAt),
    );
    const seen = new Set();
    const deduped = [];
    for (const { entry, pos } of sorted) {
      const key = getKey(entry, pos);
      if (!seen.has(key)) {
        seen.add(key);
        deduped.push(entry);
      }
    }
    return deduped;
  };

  const gst2Key = (entry, pos) =>
    entry.index !== undefined && entry.index !== null
      ? `idx_${entry.index}`
      : entry._id
        ? `id_${String(entry._id)}`
        : `pos_${pos}`;

  const gst1Key = (entry, pos) =>
    entry.rentalDueId
      ? `rd_${String(entry.rentalDueId)}`
      : entry.landOwnerId
        ? `owner_${String(entry.landOwnerId)}_${entry.month || ""}`
        : entry._id
          ? `id_${String(entry._id)}`
          : `pos_${pos}`;

  const getGstBalanceDetails = (
    landOwnerId,
    monthLabel,
    rentalDueId,
    entryDate,
  ) => {
    try {
      if (!fullGstBalanceHistory || fullGstBalanceHistory.length === 0)
        return { isPaid: false, gstAmount: 0 };
      if (!landOwnerId) return { isPaid: false, gstAmount: 0 };

      let gstEntry = fullGstBalanceHistory.find(
        (entry) =>
          entry &&
          (String(entry.landOwnerId) === String(landOwnerId) || String(entry.ownerId) === String(landOwnerId)) &&
          entry.month === monthLabel,
      );

      if (!gstEntry && rentalDueId) {
        gstEntry = fullGstBalanceHistory.find(
          (entry) =>
            entry &&
            entry.rentalDueId &&
            String(entry.rentalDueId) === String(rentalDueId),
        );
      }

      if (!gstEntry && entryDate) {
        const entryDateObj = new Date(entryDate);
        const entryMonth = entryDateObj.getMonth();
        const entryYear = entryDateObj.getFullYear();

        gstEntry = fullGstBalanceHistory.find(
          (entry) =>
            entry &&
            entry.date &&
            String(entry.landOwnerId) === String(landOwnerId) &&
            new Date(entry.date).getMonth() === entryMonth &&
            new Date(entry.date).getFullYear() === entryYear,
        );
      }

      if (!gstEntry) {
        const monthMatches = fullGstBalanceHistory.filter(
          (entry) => entry && entry.month === monthLabel,
        );
        if (monthMatches.length === 1) gstEntry = monthMatches[0];
      }

      return {
        isPaid: gstEntry ? gstEntry.isPaid || false : false,
        gstAmount: gstEntry ? gstEntry.gstAmount || 0 : 0,
      };
    } catch (gstError) {
      console.error("Error getting GST balance details:", gstError);
      return { isPaid: false, gstAmount: 0 };
    }
  };

  const getGstBalanceHistoryForMonth = (monthName) => {
    if (!fullGstBalanceHistory || fullGstBalanceHistory.length === 0) return [];
    return fullGstBalanceHistory.filter(
      (entry) =>
        entry &&
        entry.dueMonth &&
        entry.dueMonth.toLowerCase().includes(monthName.toLowerCase()),
    );
  };

  const getTdsBalanceHistoryForMonth = (
    monthName,
    yearFromEntry,
    cycleDate,
  ) => {
    const realForMonth = (fullTdsBalanceHistory || []).filter((entry) => {
      if (!entry) return false;
      if (entry.month && entry.month.toLowerCase() !== monthName.toLowerCase())
        return false;
      if (!entry.month && entry.dueMonth) {
        const expectedDueMonth = `${monthName} ${yearFromEntry}`.toLowerCase();
        return entry.dueMonth.toLowerCase() === expectedDueMonth;
      }
      if (yearFromEntry && entry.dueMonth)
        return entry.dueMonth.toLowerCase().includes(String(yearFromEntry));
      return !!entry.month;
    });

    const realOwnerIds = new Set(
      realForMonth.map((t) => String(t.landOwnerId)),
    );

    const virtualForMonth = [];
    // ✅ FIXED — TDS as of this month (appraisal-aware)
    const tdsMonthDate = cycleDate || dueMonthLabelToDate(`${monthName} ${yearFromEntry || ""}`);
    matchingLandOwners.forEach((rawOwner) => {
      const owner = ownerAsOfDate(media, rawOwner, tdsMonthDate);
      const isApplicable =
        owner.tdsApplicable === 1 ||
        owner.tdsApplicable === "1" ||
        owner.tdsApplicable === true;
      if (!isApplicable) return;
      if (realOwnerIds.has(String(owner._id))) return;

      virtualForMonth.push({
        _id: null,
        dueMonth: `${monthName} ${yearFromEntry || ""}`.trim(),
        month: monthName,
        cycle: cycleDate || null,
        tdsAmount: Number(owner.tdsAmount || 0),
        isUtrEntry: false,
        paidAmount: 0,
        paidAt: null,
        landOwnerId: owner._id,
        landOwnerName: owner.name,
        utrNumber: "",
        date: null,
        isVirtual: true,
      });
    });

    return [...realForMonth, ...virtualForMonth];
  };

  const storedPendingMonthsUnfiltered = Array.isArray(media.pendingMonths)
    ? repricePendingMonths(media, media.pendingMonths)
    : [];
  const getPendingLedgerHistoryForMonth = (monthName, yearValue) => {
    const monthLabel = `${monthName} ${yearValue}`;
    const match = storedPendingMonthsUnfiltered.find(
      (pm) => pm.month === monthLabel,
    );
    if (!match) return [];
    return (match.owners || [])
      .filter((owner) => belongsToMatchingOwner(owner.landOwnerId))
      .map((owner) => ({ ...owner, month: match.month, cycle: match.cycle }));
  };

  const getRequiredModes = (paymentCategory) => {
    if (paymentCategory === 1) return ["Cash"];
    if (paymentCategory === 2) return ["Online"];
    if (paymentCategory === 3) return ["Cash", "Online"];
    return ["Cash"];
  };

  const getRequiredModesForOwner = (paymentCategory) => {
    if (paymentCategory === 1) return ["Cash"];
    if (paymentCategory === 2) return ["Online"];
    if (paymentCategory === 3) return ["Cash", "Online"];
    return ["Cash"];
  };

// cycleMedia — media priced as of the row's cycle (appraisal-aware); defaults to current
const computeOwnerModeAmount = (owner, mode, matchedDue, effectiveWithGst, paymentCategory, cycleMedia = media) => {
  let baseAmount;
  if (Number(paymentCategory) === 3) {
    baseAmount =
      mode === "Cash"
        ? Number(matchedDue?.cashAmount ?? owner.cashAmount ?? 0)
        : Number(matchedDue?.onlineAmount ?? owner.onlineAmount ?? 0);
  } else {
    // paymentCategory 1 or 2 — single combined share value
    baseAmount = Number(matchedDue?.shareAmount ?? owner.shareAmount ?? 0);
  }

  if (Number(effectiveWithGst) !== 2) {
    return baseAmount;
  }

  let gstFlag = Number(media.gstApplicableFlag || 0);
  // ✅ AUTO-INFER if 0
  if (gstFlag === 0) {
    const siteGst = Number(media.rentalPayment?.gstApplicable) === 1;
    const ownerGst = (media.landOwners || []).some((o) => Number(o.gstApplicable) === 1);
    if (ownerGst) gstFlag = 2;
    else if (siteGst) gstFlag = 1;
  }

  let ownerGst = 0;
  if (gstFlag === 1 || (gstFlag === 2 && Number(owner.gstAmount || 0) <= 0)) {
    const ownerCount = matchingLandOwners.length || 1;
    ownerGst = Number(cycleMedia.rentalPayment?.gstAmount || 0) / ownerCount;
  } else {
    ownerGst = Number(owner.gstAmount || 0);
  }
  return baseAmount + ownerGst;
};
  const buildModeSplitLedger = (
    realEntries,
    withGstValue,
    monthLabel,
    cycleDate,
  ) => {
    const result = [];
    const fullMonthLabel = `${monthLabel} ${cycleDate.getUTCFullYear()}`;
    // ✅ FIXED — rent/owner/GST amounts as of this cycle (appraisal-aware)
    const cycleMedia = mediaAsOfDate(media, cycleDate);

    matchingLandOwners.forEach((rawOwner) => {
      const owner = ownerAsOfDate(media, rawOwner, cycleDate);
      const paidCategory = paidCategoryForCycle(realEntries, owner); // ✅ NEW — fully paid month keeps its paid mode(s)
      const paymentCategory = paidCategory ?? Number(owner.paymentCategory || 1);
      const requiredModes = getRequiredModesForOwner(paymentCategory);

      requiredModes.forEach((mode) => {
        const realEntry = realEntries.find(
          (e) =>
            (String(e.landOwnerId) === String(owner._id) ||
              String(e.landOwnerId) === String(owner.landOwnerMasterId) ||
              (e.landOwnerName === owner.name && !e.isVirtual)) &&
            e.paymentMode === mode,
        );

        const matchedGstBalanceRow = (fullGstBalanceHistory || []).find(
          (g) =>
            g.dueMonth === fullMonthLabel &&
            (!g.ownerId || String(g.ownerId) === String(owner._id)),
        );

        // ✅ FIXED — pick best match (Approved wins) if duplicates exist
        const matchedDue = (media.rentalDue || [])
          .filter(
            (d) =>
              (realEntry?.rentalDueId &&
                String(d._id) === String(realEntry.rentalDueId)) ||
              d.dueMonth === fullMonthLabel,
          )
          .sort((a, b) => {
            const sA = Number(a.approvalStatus || 0);
            const sB = Number(b.approvalStatus || 0);
            if (sA === 3 && sB !== 3) return -1;
            if (sB === 3 && sA !== 3) return 1;
            return new Date(b.updatedAt) - new Date(a.updatedAt);
          })[0];

        if (realEntry) {
          // ✅ NEW — same cashAmount/onlineAmount source as the virtual
          // (unpaid) branch below, so real entries match that shape.

          // ✅ FIXED — if the real entry already has a withGst value (1 or 2),
          // respect it. Otherwise, use matchedGstBalanceRow's value,
          // or fallback to landOwner configuration.
          let realWithGst = (realEntry.withGst !== undefined && realEntry.withGst !== null)
            ? Number(realEntry.withGst)
            : (matchedGstBalanceRow
                ? (matchedGstBalanceRow.withGst ?? 1)
                : (isGstApplicableForOwner(owner) ? 2 : 0)
              );

          // ✅ FIXED — Only trust withGst: 2 (Direct to Owner) if owner has appraised (3).
          // Also, if there's a tracked GST record (withGst: 1), favor that for the rent row too.
          if (matchedGstBalanceRow && Number(matchedGstBalanceRow.withGst) === 1) {
            realWithGst = 1;
          } else if (Number(realWithGst) === 2 && Number(matchedDue?.approvalStatus) !== 3) {
            realWithGst = 1;
          }

          // ✅ NEW — calculate gstAmount for display
          let realGstAmount = Number(
            matchedGstBalanceRow?.gstAmount || matchedDue?.gstAmount || 0,
          );

          // ✅ FIXED — if amount is 0, infer the potential amount from site/owner settings.
          if (
            realGstAmount === 0 &&
            (realWithGst === 1 || realWithGst === 0)
          ) {
            let gstFlag = Number(media.gstApplicableFlag || 0);
            if (gstFlag === 0) {
              const siteGst = Number(media.rentalPayment?.gstApplicable) === 1;
              const ownerGst = (media.landOwners || []).some(
                (o) => Number(o.gstApplicable) === 1,
              );
              if (ownerGst) gstFlag = 2;
              else if (siteGst) gstFlag = 1;
            }

            if (
              gstFlag === 1 || (gstFlag === 2 && Number(cycleMedia.rentalPayment?.gstAmount || 0) > 0)
            ) {
              // ✅ UPDATED — fallback to site-level share if owner amount is missing
              const ownerCount = matchingLandOwners.length || 1;
              realGstAmount =
                Number(cycleMedia.rentalPayment?.gstAmount || 0) / ownerCount;
            } else if (Number(owner.gstApplicable) === 1) {
              realGstAmount = Number(owner.gstAmount || 0);
            }
          }

          // ✅ ADDED — do not return amount:0 when the corresponding
          // rental amount is available. Only recompute a fallback
          // amount when the real saved entry genuinely has no amount
          // recorded — a real entry's OWN saved amount always takes
          // priority when present (never overridden).
          const resolvedRealAmount =
            realEntry.amount && Number(realEntry.amount) > 0
              ? Number(realEntry.amount)
              : computeOwnerModeAmount(
                  owner,
                  mode,
                  matchedDue,
                  realWithGst,
                  paymentCategory,
                  cycleMedia,
                );
          const isSplitCategory = Number(paymentCategory) === 3;
          const resolvedCashAmount =
            mode === "Cash" || isSplitCategory
              ? Number(matchedDue?.cashAmount ?? owner.cashAmount ?? 0)
              : 0;
          const resolvedOnlineAmount =
            mode === "Online" || isSplitCategory
              ? Number(matchedDue?.onlineAmount ?? owner.onlineAmount ?? 0)
              : 0;
          const resolvedShareAmount = Number(matchedDue?.shareAmount ?? owner.shareAmount ?? 0);
          result.push({
            landOwnerId: realEntry.landOwnerId,
            landOwnerName: realEntry.landOwnerName,
            paymentCategory,
            paymentMode: realEntry.paymentMode,
            utrNumber: realEntry.utrNumber,
            date: realEntry.date,
            status: realEntry.status,
            withGst: realWithGst,
            gstAmount: realGstAmount, // ✅ NEW
            month: realEntry.month,
            dueMonth: realEntry.month || fullMonthLabel, // ✅ NEW
            cycle: realEntry.cycle,
            rentalDueId: realEntry.rentalDueId,
            index: realEntry.index,
            updatedBy: realEntry.updatedBy,
            updatedAt: realEntry.updatedAt,
            _id: realEntry._id,
            mediaName: media.mediaName,
            paymentFrequency: realEntry.paymentFrequency,
            netPayable: realEntry.netPayable,
            lastBillPaidDate: realEntry.lastBillPaidDate,
            nextBillingDate: realEntry.nextBillingDate,
            amount: resolvedRealAmount, // ✅ Ensure amount is present
            cashAmount: resolvedCashAmount, // ✅ CHANGED — always a number now
            onlineAmount: resolvedOnlineAmount, // ✅ CHANGED — always a number now
            shareAmount: resolvedShareAmount, // ✅ ADDED
            tdsAmount: Number(owner.tdsAmount || 0), // ✅ NEW
            // ✅ NEW — paid in a category other than the current one: amount paid in this mode
            ...(paidCategory !== null && paidCategory !== Number(owner.paymentCategory || 1)
              ? { cashAmount: mode === "Cash" ? resolvedRealAmount : 0, onlineAmount: mode === "Online" ? resolvedRealAmount : 0 }
              : {}),
            rentalDueApprovalStatus: matchedDue?.approvalStatus ?? 0, // ✅ NEW
            remark: realEntry.remark ?? "", // ✅ NEW — saved remark (was dropped)
            bankRefNo: realEntry.bankRefNo ?? "",
            isVirtual: false,
          });
        } else {
          const isSplitCategoryVirtual = Number(paymentCategory) === 3;

          // ✅ ADD — infer directGstAmount if flag is 0
          let directGstAmount = 0;
          if (!matchedGstBalanceRow) {
            let gstFlag = Number(media.gstApplicableFlag || 0);
            if (gstFlag === 0) {
              const siteGst = Number(media.rentalPayment?.gstApplicable) === 1;
              const ownerGst = (media.landOwners || []).some(
                (o) => Number(o.gstApplicable) === 1,
              );
              if (ownerGst) gstFlag = 2;
              else if (siteGst) gstFlag = 1;
            }

            if (
              gstFlag === 1 || (gstFlag === 2 && Number(cycleMedia.rentalPayment?.gstAmount || 0) > 0)
            ) {
              const ownerCount = matchingLandOwners.length || 1;
              directGstAmount =
                Number(cycleMedia.rentalPayment?.gstAmount || 0) / ownerCount;
            } else if (Number(owner.gstApplicable) === 1) {
              directGstAmount = Number(owner.gstAmount || 0);
            }
          }

          // ✅ withGst: 1 = held (real or virtual gstBalanceHistory row),
          // 2 = GST applicable and added directly, 0 = Pending/Not Decided
          // User wants ledger withGst ONLY based on owner approval status.
          const isOwnerApproved = matchedDue?.approvalStatus === 3;

          const virtualWithGst = isOwnerApproved
            ? (matchedGstBalanceRow ? (matchedGstBalanceRow.withGst ?? 1) : Number(matchedDue?.withGst || 0))
            : 0;

          // ✅ Calculate potential GST amount for display
          const virtualGstAmount = Number(
            matchedGstBalanceRow?.gstAmount || directGstAmount || 0,
          );

          // resolvedVirtualAmount should only include GST ONLY if withGst is 2 (Direct)
          // If withGst is 1 (Held), it is tracked separately in gstBalanceHistory.
          // For Category 3, we only add it to the Online row.
          const appliesGstToThisRow =
            (virtualWithGst === 2) &&
            (!isSplitCategoryVirtual || mode === "Online");

          const baseAmountVirtual = computeOwnerModeAmount(
            owner,
            mode,
            matchedDue,
            0,
            paymentCategory,
            cycleMedia,
          );

          let resolvedVirtualAmount = baseAmountVirtual;
          // Removed TDS deduction here per user request to include TDS in the total amount.

          if (appliesGstToThisRow) {
            resolvedVirtualAmount += virtualGstAmount;
          }

          const resolvedCashAmountVirtual =
            mode === "Cash" || isSplitCategoryVirtual
              ? Number(matchedDue?.cashAmount ?? owner.cashAmount ?? 0)
              : 0;

          const resolvedOnlineAmountVirtual =
            mode === "Online" || isSplitCategoryVirtual
              ? Number(matchedDue?.onlineAmount ?? owner.onlineAmount ?? 0)
              : 0;

          const resolvedShareAmountVirtual = Number(matchedDue?.shareAmount ?? owner.shareAmount ?? 0);

          result.push({
            landOwnerId: owner._id,
            landOwnerName: owner.name,
            paymentCategory,
            paymentMode: mode,
            utrNumber: "",
            date: null,
            status: 0,
            withGst: virtualWithGst,
            gstAmount: virtualGstAmount, // ✅ Show expected amount
            month: monthLabel,
            dueMonth: fullMonthLabel, // ✅ NEW
            cycle: cycleDate,
            rentalDueId: matchedDue?._id || null, // ✅ Populate rentalDueId
            index: null,
            updatedBy: "",
            updatedAt: null,
            amount: resolvedVirtualAmount,
            cashAmount: resolvedCashAmountVirtual,
            onlineAmount: resolvedOnlineAmountVirtual,
            shareAmount: resolvedShareAmountVirtual,
            tdsAmount: Number(owner.tdsAmount || 0), // ✅ NEW
            rentalDueApprovalStatus: matchedDue?.approvalStatus ?? 0, // ✅ NEW
            isVirtual: true,
          });
        }
      });
    });
    return result;
  };


  const MONTH_NAMES_LOCAL = MONTH_NAMES;

  let transformedLedgerHistory = ledgerHistory.map((yearEntry) => ({
    ...yearEntry,
    months: yearEntry.months.map((monthEntry) => {
      const allEntries = monthEntry.entries || [];

      // ✅ REFACTORED — Differentiate by isUtrEntry (Rent vs GST-only) rather than withGst value.
      // withGst: 1 entries can still be Rent entries if Tracked GST is enabled.
      const rentEntriesRaw = allEntries.filter((entry) => entry.isUtrEntry !== true);
      const gstOnlyEntriesRaw = allEntries.filter((entry) => entry.isUtrEntry === true);

      const latestRent = dedupeByKey(rentEntriesRaw, gst2Key);
      const latestGstOnly = dedupeByKey(gstOnlyEntriesRaw, gst1Key);

      const sortByUpdatedAt = (entries) =>
        [...entries].sort(
          (a, b) => new Date(b.updatedAt) - new Date(a.updatedAt),
        );

      const gstBalanceHistoryForMonth = getGstBalanceHistoryForMonth(
        monthEntry.month,
      );

      const monthIndex = MONTH_NAMES_LOCAL.findIndex(
        (m) => m.toLowerCase() === monthEntry.month.toLowerCase(),
      );

      const lastBillPaidDate = media.rentalPayment?.lastBillPaidDate
        ? new Date(media.rentalPayment.lastBillPaidDate)
        : null;

      const cycleDateForMonth =
        lastBillPaidDate &&
        String(lastBillPaidDate.getUTCFullYear()) === yearEntry.year &&
        lastBillPaidDate.getUTCMonth() === monthIndex
          ? lastBillPaidDate
          : new Date(Date.UTC(Number(yearEntry.year), monthIndex, 1));

      const fullMonthLabelCurrent = `${monthEntry.month} ${yearEntry.year}`;
      // ✅ FIXED — pick best match (Approved wins) if duplicates exist
      const matchedDueCurrent = (media.rentalDue || [])
        .filter((d) => d.dueMonth === fullMonthLabelCurrent)
        .sort((a, b) => {
          const sA = Number(a.approvalStatus || 0);
          const sB = Number(b.approvalStatus || 0);
          if (sA === 3 && sB !== 3) return -1;
          if (sB === 3 && sA !== 3) return 1;
          return new Date(b.updatedAt) - new Date(a.updatedAt);
        })[0];

      const tdsBalanceHistoryForMonth = getTdsBalanceHistoryForMonth(
        monthEntry.month,
        yearEntry.year,
        cycleDateForMonth,
      );
      const pendingLedgerHistory = getPendingLedgerHistoryForMonth(
        monthEntry.month,
        yearEntry.year,
      );
      const ledgerFinal = buildModeSplitLedger(
        latestRent,
        2,
        monthEntry.month,
        cycleDateForMonth,
      );

      const realWithGst1Mapped = latestGstOnly.map((entry) => {
        const gstDetails = getGstBalanceDetails(
          entry.landOwnerId,
          entry.month || monthEntry.month,
          entry.rentalDueId,
          entry.date || entry.createdAt,
        );

        // ✅ FIXED — pick specific match if entry has a rentalDueId, otherwise use month-level match
        const matchedDueSpecific =
          (media.rentalDue || []).find(
            (d) =>
              entry.rentalDueId && String(d._id) === String(entry.rentalDueId),
          ) || matchedDueCurrent;

        return {
          landOwnerId: entry.landOwnerId,
          landOwnerName: entry.landOwnerName,
          utrNumber: entry.utrNumber,
          date: entry.date,
          status: entry.status,
          withGst: entry.withGst,
          month: entry.month || monthEntry.month,
          dueMonth: entry.month || fullMonthLabelCurrent, // ✅ NEW
          cycle: entry.cycle,
          rentalDueId: entry.rentalDueId,
          index: entry.index,
          updatedBy: entry.updatedBy,
          updatedAt: entry.updatedAt,
          _id: entry._id,
          mediaName: media.mediaName,
          paymentFrequency: entry.paymentFrequency,
          netPayable: entry.netPayable,
          lastBillPaidDate: entry.lastBillPaidDate,
          nextBillingDate: entry.nextBillingDate,
          isPaid: gstDetails.isPaid,
          gstAmount: gstDetails.gstAmount,
          amount: entry.amount,
          rentalDueApprovalStatus: matchedDueSpecific?.approvalStatus ?? 0, // ✅ NEW
          remark: entry.remark ?? "", // ✅ NEW — saved remark (was dropped)
          bankRefNo: entry.bankRefNo ?? "",
          isVirtual: false,
        };
      });

      const withGst1OwnerIds = new Set(
        realWithGst1Mapped
          .filter((e) => e.landOwnerId)
          .map((e) => String(e.landOwnerId)),
      );

      const virtualWithGst1Entries = matchingLandOwners
        .filter((owner) => {
          if (withGst1OwnerIds.has(String(owner._id))) return false;

          // ✅ FIXED — If this month is already handled as Direct GST in the main ledger,
          // don't show a virtual Tracked GST row.
          const isDirectGst = ledgerFinal.some(
            (e) =>
              String(e.landOwnerId) === String(owner._id) &&
              e.isUtrEntry !== true &&
              Number(e.withGst) === 2,
          );
          if (isDirectGst) return false;

          return isGstApplicableForOwner(owner);
        })
        .map((rawOwner) => {
          // ✅ FIXED — GST as of this month (appraisal-aware)
          const rowMedia = mediaAsOfDate(media, cycleDateForMonth);
          const owner = ownerAsOfDate(media, rawOwner, cycleDateForMonth);
          let ownerGst = 0;
          let gstFlag = Number(media.gstApplicableFlag || 0);
          if (gstFlag === 0) {
            const siteGst = Number(media.rentalPayment?.gstApplicable) === 1;
            const ownerGstArr = (media.landOwners || []).some(
              (o) => Number(o.gstApplicable) === 1 || Number(o.gstAmount || 0) > 0,
            );
            if (ownerGstArr) gstFlag = 2;
            else if (siteGst) gstFlag = 1;
          }

          if (gstFlag === 2 && Number(owner.gstApplicable) !== 1 && Number(owner.gstAmount || 0) <= 0) {
            ownerGst = 0;
          } else if (
            gstFlag === 1 || (gstFlag === 2 && Number(rowMedia.rentalPayment?.gstAmount || 0) > 0)
          ) {
            const ownerCount = matchingLandOwners.length || 1;
            ownerGst = Number(rowMedia.rentalPayment?.gstAmount || 0) / ownerCount;
          } else if (Number(owner.gstApplicable) === 1) {
            ownerGst = Number(owner.gstAmount || 0);
          }

          return {
            landOwnerId: owner._id,
            landOwnerName: owner.name,
            utrNumber: "",
            date: null,
            status: 0,
            withGst: 1,
            month: monthEntry.month,
            dueMonth: fullMonthLabelCurrent, // ✅ NEW
            cycle: cycleDateForMonth,
            rentalDueId: matchedDueCurrent?._id || null, // ✅ NEW
            index: null,
            updatedBy: "",
            updatedAt: null,
            isPaid: false,
            gstAmount: ownerGst,
            amount: 0,
            rentalDueApprovalStatus: matchedDueCurrent?.approvalStatus ?? 0, // ✅ NEW
            isVirtual: true,
          };
        });

      const withGst1Final = [...realWithGst1Mapped, ...virtualWithGst1Entries];

      return {
        month: monthEntry.month,
        ledger: ledgerFinal,
        withGst1Ledger: withGst1Final,
        allEntries: sortByUpdatedAt(allEntries).map((entry) => ({
          ...entry,
          mediaName: media.mediaName,
        })),
        gstBalanceHistory: gstBalanceHistoryForMonth,
        tdsBalanceHistory: tdsBalanceHistoryForMonth,
        pendingLedgerHistory,
        isSyntheticMonth: false,
      };
    }),
  }));

  const existingBucketKeys = new Set();
  transformedLedgerHistory.forEach((yearEntry) => {
    (yearEntry.months || []).forEach((monthEntry) => {
      existingBucketKeys.add(
        `${yearEntry.year}-${monthEntry.month.toLowerCase()}`,
      );
    });
  });

  const storedPendingMonthsForBuckets = ownerMasterIdFilter
    ? storedPendingMonthsUnfiltered
        .map((pm) => ({
          ...pm,
          owners: (pm.owners || []).filter((o) =>
            belongsToMatchingOwner(o.landOwnerId),
          ),
        }))
        .filter((pm) => pm.owners.length > 0)
    : storedPendingMonthsUnfiltered;

  storedPendingMonthsForBuckets.forEach((pendingMonthEntry) => {
    const parts = pendingMonthEntry.month.trim().split(/\s+/);
    const pendingMonthName = parts[0];
    const pendingYear = parts[1];
    if (!pendingMonthName || !pendingYear) return;

    const pendingMonthIdx = MONTH_NAMES_LOCAL.findIndex(
      (m) => m.toLowerCase() === pendingMonthName.toLowerCase(),
    );
    const ym = { year: Number(pendingYear), month: pendingMonthIdx + 1 };

    // ✅ NEW — respect the requested year/month filter. Without this, every
    // pending month gets injected regardless of what was filtered, which is
    // exactly why "2027-09" was showing June/July/August 2026 instead of
    // empty/synthetic-September-2027.
    if (!isYMInRange(ym, rangeStart, rangeEnd)) return;
    if (year && String(pendingYear).trim() !== String(year).trim()) return;

    const bucketKey = `${pendingYear}-${pendingMonthName.toLowerCase()}`;
    if (existingBucketKeys.has(bucketKey)) return;

    const cycleDate = pendingMonthEntry.cycle
      ? new Date(pendingMonthEntry.cycle)
      : new Date(
          Date.UTC(
            Number(pendingYear),
            MONTH_NAMES_LOCAL.findIndex(
              (m) => m.toLowerCase() === pendingMonthName.toLowerCase(),
            ),
            1,
          ),
        );

    const gstBalanceHistoryForMonth =
      getGstBalanceHistoryForMonth(pendingMonthName);
    const tdsBalanceHistoryForMonth = getTdsBalanceHistoryForMonth(
      pendingMonthName,
      pendingYear,
      cycleDate,
    );
    const ledgerFinal = buildModeSplitLedger(
      [],
      2,
      pendingMonthName,
      cycleDate,
    );

    const withGst1Final = matchingLandOwners
      .filter((owner) => {
        const isDirectGst = ledgerFinal.some(
          (e) =>
            String(e.landOwnerId) === String(owner._id) &&
            Number(e.withGst) === 2,
        );
        if (isDirectGst) return false;
        return isGstApplicableForOwner(owner);
      })
      .map((rawOwner) => {
        // ✅ FIXED — GST as of this cycle (appraisal-aware)
        const rowMedia = mediaAsOfDate(media, cycleDate);
        const owner = ownerAsOfDate(media, rawOwner, cycleDate);
        let ownerGst = 0;
        let gstFlag = Number(media.gstApplicableFlag || 0);
        if (gstFlag === 0) {
          const siteGst = Number(media.rentalPayment?.gstApplicable) === 1;
          const ownerGstArr = (media.landOwners || []).some(
            (o) => Number(o.gstApplicable) === 1,
          );
          if (ownerGstArr) gstFlag = 2;
          else if (siteGst) gstFlag = 1;
        }
        if (gstFlag === 1 || (gstFlag === 2 && Number(rowMedia.rentalPayment?.gstAmount || 0) > 0)) {
          const ownerCount = matchingLandOwners.length || 1;
          ownerGst = Number(rowMedia.rentalPayment?.gstAmount || 0) / ownerCount;
        } else if (Number(owner.gstApplicable) === 1) {
          ownerGst = Number(owner.gstAmount || 0);
        }

        return {
          landOwnerId: owner._id,
          landOwnerName: owner.name,
          utrNumber: "",
          date: null,
          status: 0,
          withGst: 1,
          month: pendingMonthName,
          cycle: cycleDate,
          rentalDueId: null,
          index: null,
          updatedBy: "",
          updatedAt: null,
          isPaid: false,
          gstAmount: ownerGst,
          isVirtual: true,
        };
      });

    const syntheticMonthBucket = {
      month: pendingMonthName,
      ledger: ledgerFinal,
      withGst1Ledger: withGst1Final,
      allEntries: [],
      gstBalanceHistory: gstBalanceHistoryForMonth,
      tdsBalanceHistory: tdsBalanceHistoryForMonth,
      pendingLedgerHistory: (pendingMonthEntry.owners || []).map((owner) => ({
        ...owner,
        month: pendingMonthEntry.month,
        cycle: pendingMonthEntry.cycle,
      })),
      isSyntheticMonth: true,
    };

 let yearEntry = transformedLedgerHistory.find(
      (y) => y.year === pendingYear,
    );
    if (!yearEntry) {
      yearEntry = { year: pendingYear, months: [] };
      transformedLedgerHistory.push(yearEntry);
    }
    yearEntry.months.push(syntheticMonthBucket);
    existingBucketKeys.add(bucketKey);
  });

  // ✅ NEW — same auto-cycle-walking engine the List API's ledger[]
  // builder uses. Ensures EVERY elapsed billing cycle (not just months
  // that already have a real ledgerHistory bucket) shows up here too —
  // e.g. August, even though only July has a real saved payment.
  const hasExplicitRangeFilter = !!(rangeStart || rangeEnd);

  {
    const autoCyclesForHistory = getAllDueCycles(media, effectiveMonthYear);
    autoCyclesForHistory.forEach((cycleDate) => {
      const cycleYM = {
        year: cycleDate.getUTCFullYear(),
        month: cycleDate.getUTCMonth() + 1,
      };
      if (!isYMInRange(cycleYM, rangeStart, rangeEnd)) return;
      if (effectiveYear && cycleYM.year !== Number(effectiveYear)) return;

      const cycleYear = String(cycleDate.getUTCFullYear());
      const cycleMonthName = MONTH_NAMES_LOCAL[cycleDate.getUTCMonth()];
      const bucketKey = `${cycleYear}-${cycleMonthName.toLowerCase()}`;
      if (existingBucketKeys.has(bucketKey)) return;

      const gstBalanceHistoryForMonth = getGstBalanceHistoryForMonth(cycleMonthName);
      const tdsBalanceHistoryForMonth = getTdsBalanceHistoryForMonth(cycleMonthName, cycleYear, cycleDate);
      const ledgerFinal = buildModeSplitLedger([], 2, cycleMonthName, cycleDate);

      const withGst1Final = matchingLandOwners
        .filter((owner) => {
          const isDirectGst = ledgerFinal.some(
            (e) =>
              String(e.landOwnerId) === String(owner._id) &&
              e.isUtrEntry !== true &&
              Number(e.withGst) === 2,
          );
          if (isDirectGst) return false;
          return isGstApplicableForOwner(owner);
        })
        .map((rawOwner) => {
          // ✅ FIXED — GST as of this cycle (appraisal-aware)
          const rowMedia = mediaAsOfDate(media, cycleDate);
          const owner = ownerAsOfDate(media, rawOwner, cycleDate);
          let ownerGst = 0;
          let gstFlag = Number(media.gstApplicableFlag || 0);
          if (gstFlag === 0) {
            const siteGst = Number(media.rentalPayment?.gstApplicable) === 1;
            const ownerGstArr = (media.landOwners || []).some(
              (o) => Number(o.gstApplicable) === 1,
            );
            if (ownerGstArr) gstFlag = 2;
            else if (siteGst) gstFlag = 1;
          }
          if (gstFlag === 1 || (gstFlag === 2 && Number(rowMedia.rentalPayment?.gstAmount || 0) > 0)) {
            const ownerCount = matchingLandOwners.length || 1;
            ownerGst = Number(rowMedia.rentalPayment?.gstAmount || 0) / ownerCount;
          } else if (Number(owner.gstApplicable) === 1) {
            ownerGst = Number(owner.gstAmount || 0);
          }

          return {
            landOwnerId: owner._id,
            landOwnerName: owner.name,
            utrNumber: "",
            date: null,
            status: 0,
            withGst: 1,
            month: cycleMonthName,
            cycle: cycleDate,
            rentalDueId: null,
            index: null,
            updatedBy: "",
            updatedAt: null,
            isPaid: false,
            gstAmount: ownerGst,
            isVirtual: true,
          };
        });

      const syntheticCycleBucket = {
        month: cycleMonthName,
        ledger: ledgerFinal,
        withGst1Ledger: withGst1Final,
        allEntries: [],
        gstBalanceHistory: gstBalanceHistoryForMonth,
        tdsBalanceHistory: tdsBalanceHistoryForMonth,
        pendingLedgerHistory: [],
        isSyntheticMonth: true,
      };

      let cycleYearEntry = transformedLedgerHistory.find((y) => y.year === cycleYear);
      if (!cycleYearEntry) {
        cycleYearEntry = { year: cycleYear, months: [] };
        transformedLedgerHistory.push(cycleYearEntry);
      }
      cycleYearEntry.months.push(syntheticCycleBucket);
      existingBucketKeys.add(bucketKey);
    });
  }

  transformedLedgerHistory.sort((a, b) => Number(a.year) - Number(b.year));
  transformedLedgerHistory.forEach((yearEntry) => {
    yearEntry.months.sort((a, b) => {
      const idxA = MONTH_NAMES_LOCAL.findIndex(
        (m) => m.toLowerCase() === a.month.toLowerCase(),
      );
      const idxB = MONTH_NAMES_LOCAL.findIndex(
        (m) => m.toLowerCase() === b.month.toLowerCase(),
      );
      return idxA - idxB;
    });
  });

  // if (transformedLedgerHistory.length === 0) {
  //   // ✅ CHANGED — if the person EXPLICITLY requested a specific year/month
  //   // and nothing was found for it, return genuinely empty (no fabricated
  //   // virtual placeholder entries). The synthetic "today's month" fallback
  //   // below is ONLY for when no year/month filter was given at all.
  //   if (hasExplicitRangeFilter  || year) {
  //     transformedLedgerHistory = [];
  //   } else {
  //     const targetYear = String(new Date().getUTCFullYear());
  //     const targetMonthName = (() => {
  //       const fallbackCycle =
  //         media.rentalPayment?.lastBillPaidDate ||
  //         media.rentalPayment?.nextBillingDate ||
  //         new Date();
  //       return MONTH_NAMES_LOCAL[new Date(fallbackCycle).getUTCMonth()];
  //     })();

  //     const fallbackCycle =
  //       media.rentalPayment?.lastBillPaidDate ||
  //       media.rentalPayment?.nextBillingDate ||
  //       new Date();
  //     const d = new Date(fallbackCycle);

  //     const gstBalanceHistoryForMonth =
  //       getGstBalanceHistoryForMonth(targetMonthName);
  //     const tdsBalanceHistoryForMonth = getTdsBalanceHistoryForMonth(
  //       targetMonthName,
  //       targetYear,
  //       d,
  //     );
  //     const ledgerFinal = buildModeSplitLedger([], 2, targetMonthName, d);

  //     const withGst1Final = matchingLandOwners.map((owner) => ({
  //       landOwnerId: owner._id,
  //       landOwnerName: owner.name,
  //       utrNumber: "",
  //       date: null,
  //       status: 0,
  //       withGst: 1,
  //       month: targetMonthName,
  //       cycle: d,
  //       rentalDueId: null,
  //       index: null,
  //       updatedBy: "",
  //       updatedAt: null,
  //       isPaid: false,
  //       gstAmount: 0,
  //       isVirtual: true,
  //     }));

  //     const pendingLedgerHistory = getPendingLedgerHistoryForMonth(
  //       targetMonthName,
  //       targetYear,
  //     );

  //     transformedLedgerHistory = [
  //       {
  //         year: targetYear,
  //         months: [
  //           {
  //             month: targetMonthName,
  //             ledger: ledgerFinal,
  //             withGst1Ledger: withGst1Final,
  //             allEntries: [],
  //             gstBalanceHistory: gstBalanceHistoryForMonth,
  //             tdsBalanceHistory: tdsBalanceHistoryForMonth,
  //             pendingLedgerHistory,
  //             isSyntheticMonth: true,
  //           },
  //         ],
  //       },
  //     ];
  //   }
  // }
 if (transformedLedgerHistory.length === 0) {
    transformedLedgerHistory = [];
  }
  const rentalDueEntries = Array.isArray(media.rentalDue)
    ? [
        ...new Set(
          media.rentalDue
            .map((entry) =>
              entry.withGst === null || entry.withGst === undefined
                ? Number(media.rentalPayment?.gstApplicable || 0) === 1
                  ? undefined
                  : "not_applicable"
                : [1, 2].includes(Number(entry.withGst))
                  ? Number(entry.withGst)
                  : undefined,
            )
            .filter((v) => v !== undefined),
        ),
      ].map((withGst) => ({
        withGst: withGst === "not_applicable" ? null : withGst,
      }))
    : [];

  // ✅ currentMonth removed — outstanding/currentBillDate now always
  // reflect the site's actual live cycle ("now"), not a requested month
const outstanding = computeOutstandingSummary(media, autoCurrentMonthYM);
  const currentBillDate = getCurrentBillDate(media, autoCurrentMonthYM);

  const details = (media.mediaDetails || []).map((d) => ({
  ...d,
  mediaId: media._id,
}));

  // ✅ NEW — every outstanding/balance row carries rentalDueApprovalStatus,
  // ownerApprovalDate and createdAt (bill-type based: a newBill row gets the
  // New Bill's createdAt, an advance row the Advance's createdAt, a normal row
  // its rental due's createdAt). Source: the linked rentalDue / arrearsDue bill
  // (by rentalDueId / _id), else the normal rentalDue of the same dueMonth.
  // Existing values on a row are never overwritten.
  const withApprovalFields = (rows) =>
    (rows || []).map((row) => {
      const r = row && typeof row.toObject === "function" ? row.toObject() : { ...row };
      const linkId = String(r.rentalDueId || r._id || "");
      const bt = String(r.billType || "").toLowerCase();
      const isSpecial = bt === "newbill" || bt === "advance";
      let due =
        linkId &&
        [...(media.rentalDue || []), ...(media.arrearsDue || [])].find(
          (d) => d && String(d._id) === linkId,
        );
      if (!due && !isSpecial) {
        due = findRentalDueForMonth(media.rentalDue, r.dueMonth); // ✅ FIXED — approved bill first
      }
      const pick = (...vals) => vals.find((v) => v !== undefined && v !== null && v !== "");
      return {
        ...r,
        rentalDueApprovalStatus: pick(r.rentalDueApprovalStatus, due?.approvalStatus) ?? null,
        ownerApprovalDate: pick(r.ownerApprovalDate, due?.ownerApprovalDate) ?? null,
        createdAt: pick(r.createdAt, due?.createdAt) ?? null,
      };
    });

  return {

    mediaDetails: details,
    rentalPayment: media.rentalPayment,
    landOwners: matchingLandOwners,
    agreement: media.agreement,
    currentRentalPayment: {
      paymentFrequency: media.rentalPayment.paymentFrequency,
      netPayable: media.rentalPayment.netPayable,
      lastBillPaidDate: media.rentalPayment.lastBillPaidDate,
      nextBillingDate: media.rentalPayment.nextBillingDate,
    },
    ledgerHistory: transformedLedgerHistory,
    rentalDueEntries,
    gstPayment,
    tdsPayment,
    outstanding,
    lastBillDate: formatDate(media.rentalPayment?.lastBillPaidDate),
    previousBillGenerateDate: (() => {
      const pbgd = media.rentalPayment?.previousBillGenerateDate;
      if (pbgd) return formatDate(pbgd);
      const lp = media.rentalPayment?.lastBillPaidDate;
      if (!lp) return "";
      const freq = Number(media.rentalPayment?.paymentFrequency || 1);
      const custom = Number(media.rentalPayment?.customPaymentFrequency || 1);
      const map = { 1: 1, 2: 3, 3: 6, 4: 12, 5: 24 };
      const months = freq === 6 ? custom : (map[freq] || 1);
      const d = new Date(lp);
      d.setMonth(d.getMonth() - months);

      // ✅ CLAMP — don't go before billingStartDate
      const anchor = media.rentalPayment?.billingStartDate || lp;
      return formatDate(d < new Date(anchor) ? anchor : d);
    })(),
    nextBillingDate: formatDate(media.rentalPayment?.nextBillingDate),
    currentBillDate: currentBillDate ? formatDate(currentBillDate) : "",
    outStantStatus:
      media.rentalPayment?.outStantStatus ??
      (outstanding.totalOutstandingAmount > 0 ? 1 : 0),
    gstOutstandingHistory: withApprovalFields(media.rentalPayment?.gstOutstandingHistory).map((r) => ({ ...r, remark: r.remark ?? "", bankRefNo: r.bankRefNo ?? "" })), // ✅ CHANGED — + remark key
    // ✅ CHANGED — + remark key on every row ("" when none)
    gstBalanceHistory: withApprovalFields(fullGstBalanceHistory).map((r) => ({ ...r, remark: r.remark ?? "", bankRefNo: r.bankRefNo ?? "" })),
    rentalOutstandingHistory: withApprovalFields(fullRentalOutstandingHistory).map((r) => ({ ...r, remark: r.remark ?? "", bankRefNo: r.bankRefNo ?? "" })),
    previousLedger: media.previousLedger || null,
  };
}



function getOwnerWiseOutstanding(media, requestedMonthYear) {
  const owners = media.landOwners || [];
  const result = {};
  owners.forEach((o) => {
    result[String(o._id)] = {
      currentRentPending: 0,
      pastRentPending: 0,
      currentGstPending: 0,
      pastGstPending: 0,
    };
  });

  if (!media.mediaDetails?.some(d => d.status === 1) || owners.length === 0) return result;

  const cycles = getAllDueCycles(media, requestedMonthYear);
  if (cycles.length === 0) return result;

  const liveCycleKey = `${cycles[cycles.length - 1].getUTCFullYear()}-${cycles[cycles.length - 1].getUTCMonth()}`;
  const dedupedHistory = dedupeGstBalanceHistory(media.gstBalanceHistory || []);

  cycles.forEach((cycleDate) => {
    const cycleKey = `${cycleDate.getUTCFullYear()}-${cycleDate.getUTCMonth()}`;
    const isLiveCycle = cycleKey === liveCycleKey;
    const cycleMonthLabel = `${MONTH_NAMES_FOR_CYCLES[cycleDate.getUTCMonth()]} ${cycleDate.getUTCFullYear()}`;
    // ✅ FIXED — rent/owner/GST amounts as of this cycle (appraisal-aware)
    const cycleMedia = mediaAsOfDate(media, cycleDate);
    const cycleOwners = cycleMedia.landOwners || [];
    const expectedGstPerCycle = resolveExpectedGstForCycle(cycleMedia);

    // ── best-match rentalDue for this cycle (Approved wins) ──
    const matchedDue = (media.rentalDue || [])
      .filter((d) => d.dueMonth === cycleMonthLabel)
      .sort((a, b) => {
        const sA = Number(a.approvalStatus || 0);
        const sB = Number(b.approvalStatus || 0);
        if (sA === 3 && sB !== 3) return -1;
        if (sB === 3 && sA !== 3) return 1;
        return new Date(b.updatedAt) - new Date(a.updatedAt);
      })[0];
    const effectiveWithGst =
      matchedDue?.withGst ?? (expectedGstPerCycle > 0 ? 1 : 0);
    const isDirectGst = Number(effectiveWithGst) === 2;

    // ── RENT — identical rule to getUnpaidRentForCycle(), per owner ──
    cycleOwners.forEach((owner) => {
      const ownerId = String(owner._id);
      owner = paidOwnerOfCycle(media, owner, cycleDate); // ✅ NEW — fully paid month keeps its paid mode(s) + amounts
      const paymentCategory = Number(owner.paymentCategory || 1);
      getRequiredModesShared(paymentCategory).forEach((mode) => {
        const isPaid = isOwnerModePaidForCycle(media, owner, mode, cycleDate);
        if (isPaid) return;

        let rentAmount = (mode === "Cash"
            ? Number(owner.cashAmount || owner.shareAmount || 0)
            : Number(owner.onlineAmount || owner.shareAmount || 0));

        const bucket = result[ownerId];
        if (!bucket) return;

        if (isLiveCycle) bucket.currentRentPending += rentAmount;
        else bucket.pastRentPending += rentAmount;

        // ✅ If Direct GST, add it to the GST pending bucket instead of Rent
        if (isDirectGst) {
          let gstFlag = Number(media.gstApplicableFlag || 0);
          if (gstFlag === 0) {
            const siteGst = Number(media.rentalPayment?.gstApplicable) === 1;
            const ownerGstAny = owners.some(
              (o) => Number(o.gstApplicable) === 1,
            );
            if (ownerGstAny) gstFlag = 2;
            else if (siteGst) gstFlag = 1;
          }
          let ownerGst = 0;
          if (gstFlag === 1) {
            ownerGst = expectedGstPerCycle / (owners.length || 1);
          } else {
            ownerGst = Number(owner.gstAmount || 0);
            if (ownerGst <= 0 && owners.length > 0) {
              ownerGst = expectedGstPerCycle / owners.length;
            }
          }
          if (paymentCategory !== 3 || mode === "Online") {
            // ✅ withGst 2 "Direct" is folded into Rent buckets, not GST buckets
            if (isLiveCycle) bucket.currentRentPending += ownerGst;
            else bucket.pastRentPending += ownerGst;
          }
        }
      });
    });

    // ── GST — identical rule to getGstDueForCycles(), per owner ──
    if (isDirectGst) return; // GST folded into rent above, not tracked separately

    const rowsForMonth = dedupedHistory.filter((row) => row.dueMonth === cycleMonthLabel);
    const isRowPaid = (row) => row.isPaid || (row.utrNumber && row.utrNumber.trim() !== "");

    // 1) Paid per owner
    const paidPerOwner = {};
    rowsForMonth.filter(isRowPaid).forEach(row => {
      const amt = Number(row.gstAmount || 0);
      const targetOwnerIds = row.ownerId ? [String(row.ownerId)] : owners.map(o => String(o._id));
      const share = row.ownerId ? amt : amt / (targetOwnerIds.length || 1);
      targetOwnerIds.forEach(id => {
        paidPerOwner[id] = (paidPerOwner[id] || 0) + share;
      });
    });

    // 2) Pending = Expected - Paid
    cycleOwners.forEach(owner => {
      const ownerId = String(owner._id);
      let expectedOwnerGst = 0;
      let gstFlag = Number(media.gstApplicableFlag || 0);
      if (gstFlag === 0) {
        const siteGst = Number(media.rentalPayment?.gstApplicable) === 1;
        const ownerGstAny = owners.some((o) => Number(o.gstApplicable) === 1);
        if (ownerGstAny) gstFlag = 2;
        else if (siteGst) gstFlag = 1;
      }
      if (gstFlag === 1) {
        expectedOwnerGst = expectedGstPerCycle / (owners.length || 1);
      } else {
        expectedOwnerGst = Number(owner.gstAmount || 0);
        if (expectedOwnerGst <= 0 && owners.length > 0) {
           expectedOwnerGst = expectedGstPerCycle / owners.length;
        }
      }

      const pending = Math.max(0, expectedOwnerGst - (paidPerOwner[ownerId] || 0));
      if (pending > 0) {
        const bucket = result[ownerId];
        if (bucket) {
          if (isLiveCycle) bucket.currentGstPending += pending;
          else bucket.pastGstPending += pending;
        }
      }
    });
  });

  return result;
}

/**
 * ✅ NEW — Internal helper for Overall Ledger Summary (Current Month)
 */
function getOverallSummaryForCycle(media, requestedMonthYear) {
  const owners = media.landOwners || [];
  const cycles = getAllDueCycles(media, requestedMonthYear);
  const result = {
    totalLedgerAmount: 0,
    totalLedgerGstAmount: 0,
    totalLedgerPendingAmount: 0,
    totalGstPendingAmount: 0,
    totalDueMonthAmount: 0, // ✅ NEW
    currentMonthRentPending: 0,
    currentMonthGstPending: 0,
    currentMonthRentPaid: 0,  // ✅ NEW
    currentMonthGstPaid: 0,   // ✅ NEW
    currentMonthRentalAmount: 0, // ✅ NEW (Target Rent)
    currentMonthGstAmount: 0,    // ✅ NEW (Target GST)
    pastRentPending: 0,
    pastGstPending: 0,
    pastRentPaid: 0, // ✅ NEW — past months (and legacy outstanding) already paid
    pastGstPaid: 0,  // ✅ NEW
    pastRentTotal: 0, // ✅ NEW — full past rent due (paid + unpaid), nothing deducted
    pastGstTotal: 0,  // ✅ NEW — full past GST due (paid + unpaid), nothing deducted
    // ✅ NEW — PURE rent vs PURE GST split (GST — incl. withGst 2 "Direct" —
    // is never added to rent). Cur = requested month, Past = earlier months
    // + legacy outstanding. Total = Paid + Remaining.
    splitCurRentTotal: 0, splitCurRentPaid: 0, splitCurRentRemaining: 0,
    splitCurGstTotal: 0, splitCurGstPaid: 0, splitCurGstRemaining: 0,
    splitPastRentTotal: 0, splitPastRentPaid: 0, splitPastRentRemaining: 0,
    splitPastGstTotal: 0, splitPastGstPaid: 0, splitPastGstRemaining: 0,
    // ✅ NEW — GST split by the bill's choice: Hold (withGst 1) / Cannot Hold (withGst 2)
    splitCurGstHoldTotal: 0, splitCurGstHoldPaid: 0, splitCurGstHoldRemaining: 0,
    splitCurGstCannotHoldTotal: 0, splitCurGstCannotHoldPaid: 0, splitCurGstCannotHoldRemaining: 0,
    splitPastGstHoldTotal: 0, splitPastGstHoldPaid: 0, splitPastGstHoldRemaining: 0,
    splitPastGstCannotHoldTotal: 0, splitPastGstCannotHoldPaid: 0, splitPastGstCannotHoldRemaining: 0,
    currentMonthOverallDueAmount: 0,
    totalOutstanding: 0,
    hasTotalLedger: false,
    hasTotalGst: false,
    hasPendingLedger: false,
    hasPendingGst: false,
    hasDueMonth: false,      // ✅ NEW
    hasCurrentMonthRentPending: false,
    hasCurrentMonthGstPending: false,
    hasCurrentMonthRentPaid: false, // ✅ NEW
    hasCurrentMonthGstPaid: false,  // ✅ NEW
    hasPastRentPending: false,
    hasPastGstPending: false,
    hasPastRentPaid: false, // ✅ NEW
    hasPastGstPaid: false,  // ✅ NEW
    hasPastRentTotal: false, // ✅ NEW
    hasPastGstTotal: false,  // ✅ NEW
    hasCurrentMonthOverallDueAmount: false,
    hasTotalOutstanding: false
  };

  if (!media.mediaDetails?.some(d => d.status === 1) || cycles.length === 0) return result;

  const dedupedHistory = dedupeGstBalanceHistory(media.gstBalanceHistory || []);

  const targetKey = requestedMonthYear
    ? `${requestedMonthYear.year}-${requestedMonthYear.month - 1}`
    : (cycles.length > 0 ? `${cycles[cycles.length - 1].getUTCFullYear()}-${cycles[cycles.length - 1].getUTCMonth()}` : null);

  cycles.forEach((cycleDate) => {
    const cycleKey = `${cycleDate.getUTCFullYear()}-${cycleDate.getUTCMonth()}`;
    const isCurrentCycle = targetKey ? (cycleKey === targetKey) : false;
    const cycleMonthLabel = `${MONTH_NAMES_FOR_CYCLES[cycleDate.getUTCMonth()]} ${cycleDate.getUTCFullYear()}`;
    // ✅ FIXED — rent/owner/GST amounts as of this cycle (appraisal-aware)
    const cycleMedia = mediaAsOfDate(media, cycleDate);
    const cycleOwners = cycleMedia.landOwners || [];
    const expectedGstPerCycle = resolveExpectedGstForCycle(cycleMedia);

    // ── best-match rentalDue for this cycle ──
    const matchedDue = (media.rentalDue || [])
      .filter((d) => d.dueMonth === cycleMonthLabel)
      .sort((a, b) => {
        const sA = Number(a.approvalStatus || 0);
        const sB = Number(b.approvalStatus || 0);
        if (sA === 3 && sB !== 3) return -1;
        if (sB === 3 && sA !== 3) return 1;
        return new Date(b.updatedAt) - new Date(a.updatedAt);
      })[0];

    const effectiveWithGst = matchedDue?.withGst ?? (expectedGstPerCycle > 0 ? 1 : 0);
    const isDirectGst = Number(effectiveWithGst) === 2;

    cycleOwners.forEach((owner) => {
      owner = paidOwnerOfCycle(media, owner, cycleDate); // ✅ NEW — fully paid month keeps its paid mode(s) + amounts
      const paymentCategory = Number(owner.paymentCategory || 1);
      getRequiredModesShared(paymentCategory).forEach((mode) => {
        let rentAmount = (mode === "Cash"
          ? Number(owner.cashAmount || owner.shareAmount || 0)
          : Number(owner.onlineAmount || owner.shareAmount || 0));

        let currentOwnerGst = 0;
        if (isDirectGst) {
          let gstFlag = Number(media.gstApplicableFlag || 0);
          if (gstFlag === 0) {
            const siteGst = Number(media.rentalPayment?.gstApplicable) === 1;
            const ownerGstAny = owners.some((o) => Number(o.gstApplicable) === 1);
            if (ownerGstAny) gstFlag = 2;
            else if (siteGst) gstFlag = 1;
          }
          let ownerGst = 0;
          if (gstFlag === 1) {
            ownerGst = expectedGstPerCycle / (owners.length || 1);
          } else {
            ownerGst = Number(owner.gstAmount || 0);
            if (ownerGst <= 0 && owners.length > 0) {
                ownerGst = expectedGstPerCycle / owners.length;
            }
          }
          // Only add GST to the Online row for Category 3, or the single row for others.
          if (paymentCategory !== 3 || mode === "Online") {
            currentOwnerGst = ownerGst;
          }
        }

        // Removed TDS deduction here per user request to include TDS in the total amount.

        // Demand - include current and past months
        result.totalDueMonthAmount += (rentAmount + currentOwnerGst);
        if (rentAmount > 0 || currentOwnerGst > 0) result.hasDueMonth = true;

        if (isCurrentCycle) {
          result.currentMonthRentalAmount += rentAmount;
          result.currentMonthGstAmount += currentOwnerGst;
        } else {
          // ✅ NEW — past rent due (withGst 2 "Direct" GST folded into Rent,
          // same as pastRentPending / pastRentPaid)
          const pastDue = rentAmount + (isDirectGst ? currentOwnerGst : 0);
          result.pastRentTotal += pastDue;
          if (pastDue > 0) result.hasPastRentTotal = true;
        }

        // Find the payment entry to check date and status
        const isPaid = isOwnerModePaidForCycle(media, owner, mode, cycleDate);

        // ✅ NEW — pure rent / pure GST split (rent never includes GST)
        {
          const bucket = isCurrentCycle ? "Cur" : "Past";
          result[`split${bucket}RentTotal`] += rentAmount;
          result[`split${bucket}Rent${isPaid ? "Paid" : "Remaining"}`] += rentAmount;
          if (isDirectGst && currentOwnerGst > 0) {
            result[`split${bucket}GstTotal`] += currentOwnerGst;
            result[`split${bucket}Gst${isPaid ? "Paid" : "Remaining"}`] += currentOwnerGst;
            // ✅ NEW — withGst 2 (GST Cannot Hold): paid with the rent
            result[`split${bucket}GstCannotHoldTotal`] += currentOwnerGst;
            result[`split${bucket}GstCannotHold${isPaid ? "Paid" : "Remaining"}`] += currentOwnerGst;
          }
        }

        if (isPaid) {
          result.totalLedgerAmount += rentAmount;
          if (rentAmount > 0) result.hasTotalLedger = true;

          if (isCurrentCycle) {
            result.currentMonthRentPaid += rentAmount;
            if (rentAmount > 0) result.hasCurrentMonthRentPaid = true;
          } else {
            // ✅ NEW — past month paid; mirrors pastRentPending (withGst 2
            // "Direct" GST is folded into Rent there, so here too)
            const pastPaid = rentAmount + (isDirectGst ? currentOwnerGst : 0);
            result.pastRentPaid += pastPaid;
            if (pastPaid > 0) result.hasPastRentPaid = true;
          }

          if (isDirectGst) {
            result.totalLedgerGstAmount += currentOwnerGst;
            if (currentOwnerGst > 0) result.hasTotalGst = true;

            if (isCurrentCycle) {
              result.currentMonthGstPaid += currentOwnerGst;
              if (currentOwnerGst > 0) result.hasCurrentMonthGstPaid = true;
            }
          }
        } else {
          // Pending - include current and past months
          let totalPending = rentAmount;
          if (isDirectGst) totalPending += currentOwnerGst;

          result.totalLedgerPendingAmount += totalPending;
          if (totalPending > 0) result.hasPendingLedger = true;

          if (isCurrentCycle) {
            result.currentMonthRentPending += totalPending;
            if (totalPending > 0) result.hasCurrentMonthRentPending = true;

            // ✅ withGst 2 "Direct" is folded into Rent, not added to GST Pending
          } else {
            result.pastRentPending += totalPending;
            if (totalPending > 0) result.hasPastRentPending = true;

            // ✅ withGst 2 "Direct" is folded into Rent, not added to GST Pending
          }
        }
      });
    });

    // GST Tracking
    if (!isDirectGst) {
      const rowsForMonth = dedupedHistory.filter((row) => row.dueMonth === cycleMonthLabel);
      const isRowPaid = (row) => row.isPaid || (row.utrNumber && row.utrNumber.trim() !== "");

      const paidAmountForCycle = rowsForMonth
        .filter(isRowPaid)
        .reduce((sum, row) => sum + Number(row.gstAmount || 0), 0);

      // Demand = expected for cycle.
      result.totalDueMonthAmount += expectedGstPerCycle;
      if (expectedGstPerCycle > 0) result.hasDueMonth = true;

      if (isCurrentCycle) {
        result.currentMonthGstAmount += expectedGstPerCycle;
      } else {
        result.pastGstTotal += expectedGstPerCycle; // ✅ NEW
        if (expectedGstPerCycle > 0) result.hasPastGstTotal = true;
      }

      if (paidAmountForCycle > 0) {
        result.totalLedgerGstAmount += paidAmountForCycle;
        if (paidAmountForCycle > 0) result.hasTotalGst = true;

        if (isCurrentCycle) {
          result.currentMonthGstPaid += paidAmountForCycle;
          if (paidAmountForCycle > 0) result.hasCurrentMonthGstPaid = true;
        } else {
          result.pastGstPaid += paidAmountForCycle; // ✅ NEW
          if (paidAmountForCycle > 0) result.hasPastGstPaid = true;
        }
      }

      const cyclePending = Math.max(0, expectedGstPerCycle - paidAmountForCycle);

      // ✅ NEW — pure GST split (paid capped at the expected GST so Total = Paid + Remaining)
      {
        const bucket = isCurrentCycle ? "Cur" : "Past";
        result[`split${bucket}GstTotal`] += expectedGstPerCycle;
        result[`split${bucket}GstPaid`] += Math.min(paidAmountForCycle, expectedGstPerCycle);
        result[`split${bucket}GstRemaining`] += cyclePending;
        // ✅ NEW — withGst 1 (GST Hold); withGst 0 (not decided yet) is in neither
        // ✅ CHANGED — withGst 1 → GST Hold; withGst 0 (not marked as hold) →
        // GST Cannot Hold, same as the overdue list treats it. Hold + Cannot
        // Hold now always equals the GST total.
        const gstKind = Number(effectiveWithGst) === 1 ? "Hold" : "CannotHold";
        result[`split${bucket}Gst${gstKind}Total`] += expectedGstPerCycle;
        result[`split${bucket}Gst${gstKind}Paid`] += Math.min(paidAmountForCycle, expectedGstPerCycle);
        result[`split${bucket}Gst${gstKind}Remaining`] += cyclePending;
      }
      if (cyclePending > 0) {
        result.totalGstPendingAmount += cyclePending;
        if (cyclePending > 0) result.hasPendingGst = true;

        if (isCurrentCycle) {
          result.currentMonthGstPending += cyclePending;
          if (cyclePending > 0) result.hasCurrentMonthGstPending = true;
        } else {
          result.pastGstPending += cyclePending;
          if (cyclePending > 0) result.hasPastGstPending = true;
        }
      }
    }
  });

  // ✅ Legacy Outstanding (Pre-onboarding) — already processed as cumulative in your previous implementation
  // 1) GST Outstanding
  (media.rentalPayment?.gstOutstandingHistory || []).forEach((row) => {
    const amt = Number(row.gstOutStandingAmount || 0);
    result.pastGstTotal += amt; // ✅ NEW — legacy outstanding counts as past
    if (amt > 0) result.hasPastGstTotal = true;
    const isPaid = row.isPaid || (row.utrNumber && row.utrNumber.trim() !== "");

    // Note: Legacy outstanding is excluded from overallDueMonthAmount (Target)
    // because it is not demand generated in the requested month.

    result.totalDueMonthAmount += amt;
    if (amt > 0) result.hasDueMonth = true;

    if (isPaid) {
      result.totalLedgerGstAmount += amt;
      if (amt > 0) result.hasTotalGst = true;
      result.pastGstPaid += amt; // ✅ NEW — legacy outstanding counts as past
      if (amt > 0) result.hasPastGstPaid = true;
    } else {
      result.totalGstPendingAmount += amt;
      result.pastGstPending += amt;
      if (amt > 0) {
        result.hasPendingGst = true;
        result.hasPastGstPending = true;
      }
    }
  });

  // 2) Rental Outstanding
  (media.rentalPayment?.rentalOutstandingHistory || []).forEach((row) => {
    let amt = Number(row.baseRentOutstandingAmount || 0);
    result.pastRentTotal += amt; // ✅ NEW — legacy outstanding counts as past
    if (amt > 0) result.hasPastRentTotal = true;
    const isPaid = row.isPaid || (row.utrNumber && row.utrNumber.trim() !== "");

    // Note: Legacy outstanding is excluded from overallDueMonthAmount (Target)
    // because it is not demand generated in the requested month.

    // Removed TDS deduction here per user request to include TDS in the total amount.

    result.totalDueMonthAmount += amt;
    if (amt > 0) result.hasDueMonth = true;

    if (isPaid) {
      result.totalLedgerAmount += amt;
      if (amt > 0) result.hasTotalLedger = true;
      result.pastRentPaid += amt; // ✅ NEW — legacy outstanding counts as past
      if (amt > 0) result.hasPastRentPaid = true;
    } else {
      result.totalLedgerPendingAmount += amt;
      result.pastRentPending += amt;
      if (amt > 0) {
        result.hasPendingLedger = true;
        result.hasPastRentPending = true;
      }
    }
  });

  result.currentMonthOverallDueAmount = result.currentMonthRentPending + result.currentMonthGstPending + result.currentMonthRentPaid + result.currentMonthGstPaid;
  if (result.currentMonthOverallDueAmount > 0) result.hasCurrentMonthOverallDueAmount = true;

  result.totalOutstanding = result.currentMonthRentPending + result.currentMonthGstPending + result.pastRentPending + result.pastGstPending;
  if (result.totalOutstanding > 0) result.hasTotalOutstanding = true;

  return result;
}

/**
 * ✅ NEW — Main helper for Overall Ledger Summary (Current Month)
 * Exported for use in landOwnerMasterController.js
 */
// ✅ NEW — optional landowner counts (options.includeLandOwnerCounts): for each
// amount, the number of DISTINCT landowners of the sites counted in its *Sites
// field (by landOwnerMasterId). Off by default, so existing callers' output is
// unchanged.
const LAND_OWNER_COUNT_CONDITIONS = [
  ["totalLedgerAmount", (s) => s.hasTotalLedger],
  ["totalLedgerGstAmount", (s) => s.hasTotalGst],
  ["totalLedgerPendingAmount", (s) => s.hasPendingLedger],
  ["totalGstPendingAmount", (s) => s.hasPendingGst],
  ["overallDueMonthAmount", (s) => s.hasDueMonth],
  ["currentMonthRentPending", (s) => s.hasCurrentMonthRentPending],
  ["currentMonthGstPending", (s) => s.hasCurrentMonthGstPending],
  ["currentMonthRentPaid", (s) => s.hasCurrentMonthRentPaid],
  ["currentMonthGstPaid", (s) => s.hasCurrentMonthGstPaid],
  ["overAllCurrentRentalAmount", (s) => s.currentMonthRentalAmount > 0],
  ["overAllCurrentMonthGstAmount", (s) => s.currentMonthGstAmount > 0],
  ["pastRentPending", (s) => s.hasPastRentPending],
  ["pastGstPending", (s) => s.hasPastGstPending],
  ["currentMonthOverallDueAmount", (s) => s.hasCurrentMonthOverallDueAmount],
  ["totalOutstanding", (s) => s.hasTotalOutstanding],
];

// ✅ NEW — newOverallLedgerSummary (landOwnerSiteFilter): PURE rent and PURE
// GST, each split into Total / Paid / Remaining for the requested month and
// for past months. GST (incl. withGst 2 "Direct") is never added to rent.
// ✅ NEW — rent / GST of a rent revision not yet CMD approved (no bill yet):
// BILL → monthsDetail amounts (else increaseAmount), ADVANCE → advanceAmount.
// gstKind: "CannotHold" when the revision withGst is 2, else "Hold".
function pendingRevisionAmounts(r) {
  const isAdvance = r.billType === "ADVANCE";
  const detail = !isAdvance && Array.isArray(r.monthsDetail) && r.monthsDetail.length ? r.monthsDetail : null;
  const rent = isAdvance
    ? Number(r.advanceAmount || 0)
    : detail
      ? detail.reduce((s, d) => s + Number(d.amount || 0), 0)
      : Number(r.increaseAmount ?? r.difference ?? 0);
  const gst = isAdvance
    ? Number(r.advanceGstAmount || 0)
    : detail
      ? detail.reduce((s, d) => s + Number(d.gstAmount || 0), 0)
      : Number(r.increaseGstAmount || 0);
  return {
    kind: isAdvance ? "advance" : "newBill",
    rent: Math.max(0, rent),
    gst: Number(r.gstOnIncrease) === 1 ? Math.max(0, gst) : 0,
    gstKind: Number(r.withGst || 0) === 2 ? "CannotHold" : "Hold",
  };
}

// ✅ NEW — the same Pending revision amounts per bill month: [{ month, rent, gst }]
// BILL → monthsDetail months (else fromMonth), ADVANCE → the advance month (fromMonth).
// Adds up to pendingRevisionAmounts(r) rent / gst.
function pendingRevisionMonthParts(r) {
  const p = pendingRevisionAmounts(r);
  const detail = r.billType !== "ADVANCE" && Array.isArray(r.monthsDetail) && r.monthsDetail.length ? r.monthsDetail : null;
  if (!detail) return [{ month: r.fromMonth || "", rent: p.rent, gst: p.gst }];
  const withGstPart = Number(r.gstOnIncrease) === 1;
  return detail.map((d) => ({ month: d.month || "", rent: Math.max(0, Number(d.amount || 0)), gst: withGstPart ? Math.max(0, Number(d.gstAmount || 0)) : 0 }));
}

// ✅ CHANGED — options.pendingRevisions (optional, site-filter): rent revisions
// still Pending are added to the New Bill / Advance OverAll + Remaining
function calculateNewOverallLedgerSummary(mediaDocs, requestedMonthYear, options = {}) {
  const t = {
    curRentTotal: 0, curRentPaid: 0, curRentRemaining: 0,
    curGstTotal: 0, curGstPaid: 0, curGstRemaining: 0,
    pastRentTotal: 0, pastRentPaid: 0, pastRentRemaining: 0,
    pastGstTotal: 0, pastGstPaid: 0, pastGstRemaining: 0,
    // ✅ NEW — GST Hold / GST Cannot Hold
    curGstHoldTotal: 0, curGstHoldPaid: 0, curGstHoldRemaining: 0,
    curGstCannotHoldTotal: 0, curGstCannotHoldPaid: 0, curGstCannotHoldRemaining: 0,
    pastGstHoldTotal: 0, pastGstHoldPaid: 0, pastGstHoldRemaining: 0,
    pastGstCannotHoldTotal: 0, pastGstCannotHoldPaid: 0, pastGstCannotHoldRemaining: 0,
  };
  // pre-onboarding (legacy) outstanding rows, placed by their OWN dueMonth:
  // before the requested month → past, same month → current, later → not
  // counted yet. No requested month → all past. Counted even when the site has
  // no billing cycle up to the requested month yet.
  const targetIndex = requestedMonthYear ? requestedMonthYear.year * 12 + (requestedMonthYear.month - 1) : null;
  const legacyBucket = (dueMonthLabel) => {
    if (targetIndex === null) return "past";
    const parts = String(dueMonthLabel || "").trim().split(/\s+/);
    const mIdx = MONTH_NAMES_FOR_CYCLES.findIndex((m) => m.toLowerCase() === String(parts[0] || "").toLowerCase());
    const year = Number(parts[1]);
    if (mIdx < 0 || !year) return "past";
    const idx = year * 12 + mIdx;
    if (idx < targetIndex) return "past";
    if (idx === targetIndex) return "cur";
    return null;
  };
  const addLegacy = (kind, rows, amountKey) => {
    (rows || []).forEach((row) => {
      const amt = Number(row[amountKey] || 0);
      if (amt <= 0) return;
      const bucket = legacyBucket(row.dueMonth);
      if (!bucket) return;
      const paid = row.isPaid || (row.utrNumber && String(row.utrNumber).trim() !== "");
      t[`${bucket}${kind}Total`] += amt;
      t[`${bucket}${kind}${paid ? "Paid" : "Remaining"}`] += amt;
      if (kind === "Gst") {
        // ✅ NEW — outstanding GST counts as Hold
        t[`${bucket}GstHoldTotal`] += amt;
        t[`${bucket}GstHold${paid ? "Paid" : "Remaining"}`] += amt;
      }
    });
  };

  // ✅ NEW — New Bill (arrears) / Advance totals, ALL months (not by bucket):
  // rent (netPayable / rentPaid) and GST (gstAmount / gstPaid) separately,
  // GST split Hold (withGst 1 / not set) / Cannot Hold (withGst 2, the parent
  // bill's when the arrears bill has none)
  const revisionTotals = {
    newBill: { rentTotal: 0, rentPaid: 0, gstHoldTotal: 0, gstHoldPaid: 0, gstCannotHoldTotal: 0, gstCannotHoldPaid: 0, rentPendingApproval: 0, gstPendingApproval: 0 },
    advance: { rentTotal: 0, rentPaid: 0, gstHoldTotal: 0, gstHoldPaid: 0, gstCannotHoldTotal: 0, gstCannotHoldPaid: 0, rentPendingApproval: 0, gstPendingApproval: 0 },
  };
  // ✅ NEW — the same totals by the bill's month: cur = requested month, past = before it
  // (later months only in the all-months totals above)
  const emptyRevisionTotals = () => ({ rentTotal: 0, rentPaid: 0, gstHoldTotal: 0, gstHoldPaid: 0, gstCannotHoldTotal: 0, gstCannotHoldPaid: 0, rentPendingApproval: 0, gstPendingApproval: 0 });
  const revisionMonthTotals = {
    newBill: { cur: emptyRevisionTotals(), past: emptyRevisionTotals() },
    advance: { cur: emptyRevisionTotals(), past: emptyRevisionTotals(), future: emptyRevisionTotals() }, // ✅ NEW — future: advance only
  };
  // ✅ NEW — advance month after the requested month → "future" (advance only; New Bill unchanged)
  const revisionBucket = (kind, dueMonthLabel) => {
    const bucket = legacyBucket(dueMonthLabel);
    if (bucket) return bucket;
    return kind === "advance" && targetIndex !== null ? "future" : null;
  };
  // ✅ NEW — Pending rent revisions of active sites (no bill yet → paid 0)
  if (Array.isArray(options.pendingRevisions) && options.pendingRevisions.length) {
    const activeIds = new Set(
      (mediaDocs || []).filter((m) => (m.mediaDetails || []).some((d) => d.status === 1)).map((m) => String(m._id)),
    );
    options.pendingRevisions.forEach((rv) => {
      if (!rv || rv.status !== "Pending" || !activeIds.has(String(rv.mediaId))) return;
      const p = pendingRevisionAmounts(rv);
      const tt = revisionTotals[p.kind];
      tt.rentTotal += p.rent;
      tt.rentPendingApproval += p.rent;
      if (p.gst > 0) {
        tt[`gst${p.gstKind}Total`] += p.gst;
        tt.gstPendingApproval += p.gst;
      }
      // ✅ NEW — by month
      pendingRevisionMonthParts(rv).forEach((part) => {
        const bucket = revisionBucket(p.kind, part.month);
        if (!bucket) return;
        const mt = revisionMonthTotals[p.kind][bucket];
        mt.rentTotal += part.rent;
        mt.rentPendingApproval += part.rent;
        if (part.gst > 0) {
          mt[`gst${p.gstKind}Total`] += part.gst;
          mt.gstPendingApproval += part.gst;
        }
      });
    });
  }
  const addRevisionTotals = (media) => {
    const parentWithGst = new Map((media.rentalDue || []).map((d) => [String(d._id), d.withGst]));
    (media.arrearsDue || []).forEach((b) => {
      if (!b || (b.type !== "arrears" && b.type !== "advance")) return;
      const tt = revisionTotals[b.type === "advance" ? "advance" : "newBill"];
      const rent = Number(b.netPayable || 0);
      const gst = Number(b.gstAmount || 0);
      tt.rentTotal += rent;
      tt.rentPaid += Math.min(rent, Number(b.rentPaid || 0));
      if (gst > 0) {
        const kind = effectiveWithGst(b, parentWithGst.get(String(b.parentRentalDueId))) === 2 ? "CannotHold" : "Hold";
        tt[`gst${kind}Total`] += gst;
        tt[`gst${kind}Paid`] += Math.min(gst, Number(b.gstPaid || 0));
      }
      // ✅ NEW — by the bill's month
      const bucket = revisionBucket(b.type === "advance" ? "advance" : "newBill", b.dueMonth);
      if (bucket) {
        const mt = revisionMonthTotals[b.type === "advance" ? "advance" : "newBill"][bucket];
        mt.rentTotal += rent;
        mt.rentPaid += Math.min(rent, Number(b.rentPaid || 0));
        if (gst > 0) {
          const kind = effectiveWithGst(b, parentWithGst.get(String(b.parentRentalDueId))) === 2 ? "CannotHold" : "Hold";
          mt[`gst${kind}Total`] += gst;
          mt[`gst${kind}Paid`] += Math.min(gst, Number(b.gstPaid || 0));
        }
      }
    });
  };

  const curCannotHoldOwners = new Set(); // ✅ NEW
  const pastCannotHoldOwners = new Set(); // ✅ NEW
  const curHoldPendingOwners = new Set(); // ✅ NEW
  const pastHoldPendingOwners = new Set(); // ✅ NEW

  // ✅ NEW — rent revision arrears / advance bills (media.arrearsDue[]), placed
  // by their OWN dueMonth like the legacy rows: rent and GST each Total / Paid /
  // Remaining; GST Hold (withGst 1 / not set) or Cannot Hold (withGst 2, the
  // parent bill's when the arrears bill has none)
  const addRevisionBills = (media) => {
    const parentWithGst = new Map((media.rentalDue || []).map((d) => [String(d._id), d.withGst]));
    const ownerKeys = (media.landOwners || []).map((o) =>
      o.landOwnerMasterId ? String(o.landOwnerMasterId) : `${String(media._id)}_${String(o._id || o.name || "")}`,
    );
    (media.arrearsDue || []).forEach((b) => {
      if (!b || (b.type !== "arrears" && b.type !== "advance")) return;
      const bucket = legacyBucket(b.dueMonth);
      if (!bucket) return;
      const rent = Number(b.netPayable || 0);
      const rentPaid = Math.min(rent, Number(b.rentPaid || 0));
      t[`${bucket}RentTotal`] += rent;
      t[`${bucket}RentPaid`] += rentPaid;
      t[`${bucket}RentRemaining`] += rent - rentPaid;

      const gst = Number(b.gstAmount || 0);
      if (gst <= 0) return;
      const gstPaid = Math.min(gst, Number(b.gstPaid || 0));
      const kind = effectiveWithGst(b, parentWithGst.get(String(b.parentRentalDueId))) === 2 ? "CannotHold" : "Hold";
      t[`${bucket}GstTotal`] += gst;
      t[`${bucket}GstPaid`] += gstPaid;
      t[`${bucket}GstRemaining`] += gst - gstPaid;
      t[`${bucket}Gst${kind}Total`] += gst;
      t[`${bucket}Gst${kind}Paid`] += gstPaid;
      t[`${bucket}Gst${kind}Remaining`] += gst - gstPaid;
      if (kind === "CannotHold") ownerKeys.forEach((k) => (bucket === "cur" ? curCannotHoldOwners : pastCannotHoldOwners).add(k));
      else if (gst - gstPaid > 0) ownerKeys.forEach((k) => (bucket === "cur" ? curHoldPendingOwners : pastHoldPendingOwners).add(k));
    });
  };

  for (const media of mediaDocs || []) {
    if ((media.mediaDetails || []).some((d) => d.status === 1)) {
      addLegacy("Rent", media.rentalPayment?.rentalOutstandingHistory, "baseRentOutstandingAmount");
      addLegacy("Gst", media.rentalPayment?.gstOutstandingHistory, "gstOutStandingAmount");
      // ✅ CHANGED — New Bill / Advance no longer added to the current / past
      // rent + GST fields; they are only in newBill* / advance* fields below
      // addRevisionBills(media);
      addRevisionTotals(media); // ✅ NEW
    }
    const s = getOverallSummaryForCycle(media, requestedMonthYear);
    t.curRentTotal += s.splitCurRentTotal; t.curRentPaid += s.splitCurRentPaid; t.curRentRemaining += s.splitCurRentRemaining;
    t.curGstTotal += s.splitCurGstTotal; t.curGstPaid += s.splitCurGstPaid; t.curGstRemaining += s.splitCurGstRemaining;
    t.pastRentTotal += s.splitPastRentTotal; t.pastRentPaid += s.splitPastRentPaid; t.pastRentRemaining += s.splitPastRentRemaining;
    t.pastGstTotal += s.splitPastGstTotal; t.pastGstPaid += s.splitPastGstPaid; t.pastGstRemaining += s.splitPastGstRemaining;
    // ✅ NEW
    // ✅ NEW — distinct landowners of sites with GST Cannot Hold (current / past)
    // and with GST Hold still pending (same sites as the site-filter
    // currentMonthGstPendingSites / pastGstPendingSites filters: unpaid GST Hold
    // bills; past also unpaid pre-onboarding GST outstanding rows)
    {
      const ownerKeys = (media.landOwners || []).map((o) =>
        o.landOwnerMasterId ? String(o.landOwnerMasterId) : `${String(media._id)}_${String(o._id || o.name || "")}`,
      );
      if (Number(s.splitCurGstCannotHoldTotal || 0) > 0) ownerKeys.forEach((k) => curCannotHoldOwners.add(k));
      if (Number(s.splitPastGstCannotHoldTotal || 0) > 0) ownerKeys.forEach((k) => pastCannotHoldOwners.add(k));
      const isActiveSite = (media.mediaDetails || []).some((d) => d.status === 1);
      const pastLegacyGstPending =
        isActiveSite &&
        (media.rentalPayment?.gstOutstandingHistory || []).some(
          (row) =>
            Number(row.gstOutStandingAmount || 0) > 0 &&
            !(row.isPaid || (row.utrNumber && String(row.utrNumber).trim() !== "")) &&
            legacyBucket(row.dueMonth) === "past",
        );
      if (Number(s.splitCurGstHoldRemaining || 0) > 0) ownerKeys.forEach((k) => curHoldPendingOwners.add(k));
      if (Number(s.splitPastGstHoldRemaining || 0) > 0 || pastLegacyGstPending) ownerKeys.forEach((k) => pastHoldPendingOwners.add(k));
    }
    ["cur", "past"].forEach((b) => {
      const B = b === "cur" ? "Cur" : "Past";
      ["Hold", "CannotHold"].forEach((kind) => {
        ["Total", "Paid", "Remaining"].forEach((part) => {
          t[`${b}Gst${kind}${part}`] += Number(s[`split${B}Gst${kind}${part}`] || 0);
        });
      });
    });
  }
  const r = (n) => Math.floor(Number(n) || 0);
  return {
    newOverAllCurrentMonthRentAmount: r(t.curRentTotal),
    newCurrentMonthRentAmountPaid: r(t.curRentPaid),
    newCurrentMonthRentRemaining: r(t.curRentRemaining),
    newOverAllCurrentMonthGstAmount: r(t.curGstTotal),
    newCurrentMonthGstAmountPaid: r(t.curGstPaid),
    newCurrentMonthGstRemaining: r(t.curGstRemaining),
    newOverAllPastMonthRentAmount: r(t.pastRentTotal),
    newPastMonthRentAmountPaid: r(t.pastRentPaid),
    newPastMonthRentRemaining: r(t.pastRentRemaining),
    newOverAllPastGstAmount: r(t.pastGstTotal),
    newPastGstAmountPaid: r(t.pastGstPaid),
    newPastGstRemaining: r(t.pastGstRemaining),
    // ✅ NEW — GST split: Hold (withGst 1 + outstanding GST) / Cannot Hold
    // (withGst 2), each Total / Paid / Remaining
    newOverAllCurrentMonthGstHoldAmount: r(t.curGstHoldTotal),
    newCurrentMonthGstHoldAmountPaid: r(t.curGstHoldPaid),
    newCurrentMonthGstHoldRemaining: r(t.curGstHoldRemaining),
    newOverAllCurrentMonthGstCannotHoldAmount: r(t.curGstCannotHoldTotal),
    newCurrentMonthGstCannotHoldAmountPaid: r(t.curGstCannotHoldPaid),
    newCurrentMonthGstCannotHoldRemaining: r(t.curGstCannotHoldRemaining),
    newOverAllPastGstHoldAmount: r(t.pastGstHoldTotal),
    newPastGstHoldAmountPaid: r(t.pastGstHoldPaid),
    newPastGstHoldRemaining: r(t.pastGstHoldRemaining),
    newOverAllPastGstCannotHoldAmount: r(t.pastGstCannotHoldTotal),
    newPastGstCannotHoldAmountPaid: r(t.pastGstCannotHoldPaid),
    newPastGstCannotHoldRemaining: r(t.pastGstCannotHoldRemaining),
    // ✅ NEW — distinct landowners with GST Cannot Hold
    newCurrentMonthGstCannotHoldLandOwners: curCannotHoldOwners.size,
    newPastGstCannotHoldLandOwners: pastCannotHoldOwners.size,
    // ✅ NEW — distinct landowners with GST Hold still pending
    newCurrentMonthGstHoldPendingLandOwners: curHoldPendingOwners.size,
    newPastGstHoldPendingLandOwners: pastHoldPendingOwners.size,
    // ✅ NEW — New Bill / Advance (all months): rent, GST Hold and GST Cannot Hold, Total / Paid / Remaining
    ...["newBill", "advance"].reduce((acc, k) => {
      const tt = revisionTotals[k];
      acc[`${k}RentOverAllAmount`] = r(tt.rentTotal);
      acc[`${k}RentPaidAmount`] = r(tt.rentPaid);
      acc[`${k}RentRemainingAmount`] = r(tt.rentTotal - tt.rentPaid);
      ["Hold", "CannotHold"].forEach((kind) => {
        acc[`${k}Gst${kind}OverAllAmount`] = r(tt[`gst${kind}Total`]);
        acc[`${k}Gst${kind}PaidAmount`] = r(tt[`gst${kind}Paid`]);
        acc[`${k}Gst${kind}RemainingAmount`] = r(tt[`gst${kind}Total`] - tt[`gst${kind}Paid`]);
      });
      acc[`${k}RentPendingApprovalAmount`] = r(tt.rentPendingApproval); // ✅ NEW — part of OverAll not yet CMD approved
      acc[`${k}GstPendingApprovalAmount`] = r(tt.gstPendingApproval); // ✅ NEW
      // ✅ NEW — same keys for the requested month (CurrentMonth) and past months (PastMonth)
      // ✅ NEW — advance also FutureMonth (advance month after the requested month)
      [["CurrentMonth", "cur"], ["PastMonth", "past"], ...(k === "advance" ? [["FutureMonth", "future"]] : [])].forEach(([label, bucket]) => {
        const mt = revisionMonthTotals[k][bucket];
        acc[`${k}${label}RentOverAllAmount`] = r(mt.rentTotal);
        acc[`${k}${label}RentPaidAmount`] = r(mt.rentPaid);
        acc[`${k}${label}RentRemainingAmount`] = r(mt.rentTotal - mt.rentPaid);
        ["Hold", "CannotHold"].forEach((kind) => {
          acc[`${k}${label}Gst${kind}OverAllAmount`] = r(mt[`gst${kind}Total`]);
          acc[`${k}${label}Gst${kind}PaidAmount`] = r(mt[`gst${kind}Paid`]);
          acc[`${k}${label}Gst${kind}RemainingAmount`] = r(mt[`gst${kind}Total`] - mt[`gst${kind}Paid`]);
        });
        acc[`${k}${label}RentPendingApprovalAmount`] = r(mt.rentPendingApproval);
        acc[`${k}${label}GstPendingApprovalAmount`] = r(mt.gstPendingApproval);
      });
      return acc;
    }, {}),
  };
}
exports.calculateNewOverallLedgerSummary = calculateNewOverallLedgerSummary;
exports.pendingRevisionAmounts = pendingRevisionAmounts; // ✅ NEW
exports.pendingRevisionMonthParts = pendingRevisionMonthParts; // ✅ NEW — site-filter month filters

function calculateOverallLedgerSummary(mediaDocs, requestedMonthYear, options = {}) {
  const includeLandOwnerCounts = !!options.includeLandOwnerCounts;
  // ✅ NEW — options.includePastPaidAmounts: past rent / GST paid + remaining
  // (remaining = the existing pastRentPending / pastGstPending). Off by default.
  const includePastPaidAmounts = !!options.includePastPaidAmounts;
  const pastPaid = {
    rent: 0,
    rentSites: new Set(),
    rentOwners: new Set(),
    gst: 0,
    gstSites: new Set(),
    gstOwners: new Set(),
    rentTotal: 0,
    rentTotalSites: new Set(),
    rentTotalOwners: new Set(),
    gstTotal: 0,
    gstTotalSites: new Set(),
    gstTotalOwners: new Set(),
  };
  const landOwnerSets = includeLandOwnerCounts
    ? Object.fromEntries(LAND_OWNER_COUNT_CONDITIONS.map(([key]) => [key, new Set()]))
    : null;
  const summary = {
    totalLedgerAmount: 0,
    totalLedgerAmountSites: new Set(),
    totalLedgerGstAmount: 0,
    totalLedgerGstAmountSites: new Set(),
    totalLedgerPendingAmount: 0,
    totalLedgerPendingAmountSites: new Set(),
    totalGstPendingAmount: 0,
    totalGstPendingAmountSites: new Set(),
    overallDueMonthAmount: 0, // ✅ NEW
    overallDueMonthAmountSites: new Set(), // ✅ NEW
    currentMonthRentPending: 0,
    currentMonthRentPendingSites: new Set(),
    currentMonthGstPending: 0,
    currentMonthGstPendingSites: new Set(),
    currentMonthRentPaid: 0,
    currentMonthRentPaidSites: new Set(),
    currentMonthGstPaid: 0,
    currentMonthGstPaidSites: new Set(),
    overAllCurrentRentalAmount: 0, // ✅ NEW
    overAllCurrentRentalAmountSites: new Set(),
    overAllCurrentMonthGstAmount: 0, // ✅ NEW
    overAllCurrentMonthGstAmountSites: new Set(),
    pastRentPending: 0,
    pastRentPendingSites: new Set(),
    pastGstPending: 0,
    pastGstPendingSites: new Set(),
    currentMonthOverallDueAmount: 0,
    currentMonthOverallDueAmountSites: new Set(),
    totalOutstanding: 0,
    totalOutstandingSites: new Set(),
  };

  for (const media of mediaDocs) {
    const s = getOverallSummaryForCycle(media, requestedMonthYear);
    const activeDetails = (media.mediaDetails || []).filter(d => d.status === 1);

    const addSites = (set, hasCondition) => {
      if (hasCondition) {
        activeDetails.forEach(d => set.add(String(d._id)));
      }
    };

    summary.totalLedgerAmount += s.totalLedgerAmount;
    addSites(summary.totalLedgerAmountSites, s.hasTotalLedger);

    summary.totalLedgerGstAmount += s.totalLedgerGstAmount;
    addSites(summary.totalLedgerGstAmountSites, s.hasTotalGst);

    summary.totalLedgerPendingAmount += s.totalLedgerPendingAmount;
    addSites(summary.totalLedgerPendingAmountSites, s.hasPendingLedger);

    summary.totalGstPendingAmount += s.totalGstPendingAmount;
    addSites(summary.totalGstPendingAmountSites, s.hasPendingGst);

    summary.overallDueMonthAmount += s.totalDueMonthAmount; // ✅ NEW
    addSites(summary.overallDueMonthAmountSites, s.hasDueMonth); // ✅ NEW

    summary.currentMonthRentPending += s.currentMonthRentPending;
    addSites(summary.currentMonthRentPendingSites, s.hasCurrentMonthRentPending);

    summary.currentMonthGstPending += s.currentMonthGstPending;
    addSites(summary.currentMonthGstPendingSites, s.hasCurrentMonthGstPending);

    summary.currentMonthRentPaid += s.currentMonthRentPaid;
    addSites(summary.currentMonthRentPaidSites, s.hasCurrentMonthRentPaid);

    summary.currentMonthGstPaid += s.currentMonthGstPaid;
    addSites(summary.currentMonthGstPaidSites, s.hasCurrentMonthGstPaid);

    summary.overAllCurrentRentalAmount += s.currentMonthRentalAmount; // ✅ NEW
    addSites(summary.overAllCurrentRentalAmountSites, s.currentMonthRentalAmount > 0);

    summary.overAllCurrentMonthGstAmount += s.currentMonthGstAmount; // ✅ NEW
    addSites(summary.overAllCurrentMonthGstAmountSites, s.currentMonthGstAmount > 0);

    summary.pastRentPending += s.pastRentPending;
    addSites(summary.pastRentPendingSites, s.hasPastRentPending);

    summary.pastGstPending += s.pastGstPending;
    addSites(summary.pastGstPendingSites, s.hasPastGstPending);

    summary.currentMonthOverallDueAmount += s.currentMonthOverallDueAmount;
    addSites(summary.currentMonthOverallDueAmountSites, s.hasCurrentMonthOverallDueAmount);

    summary.totalOutstanding += s.totalOutstanding;
    addSites(summary.totalOutstandingSites, s.hasTotalOutstanding);

    // same condition as the *Sites count; only sites with an active face count
    if (includeLandOwnerCounts && activeDetails.length > 0) {
      const ownerKeys = (media.landOwners || []).map((o) =>
        o.landOwnerMasterId ? String(o.landOwnerMasterId) : `${String(media._id)}_${String(o._id || o.name || "")}`,
      );
      for (const [key, condition] of LAND_OWNER_COUNT_CONDITIONS) {
        if (condition(s)) ownerKeys.forEach((k) => landOwnerSets[key].add(k));
      }
    }

    // ✅ NEW — past paid totals (same site / landowner rules as above)
    if (includePastPaidAmounts) {
      pastPaid.rent += Number(s.pastRentPaid || 0);
      addSites(pastPaid.rentSites, s.hasPastRentPaid);
      pastPaid.gst += Number(s.pastGstPaid || 0);
      addSites(pastPaid.gstSites, s.hasPastGstPaid);
      pastPaid.rentTotal += Number(s.pastRentTotal || 0);
      addSites(pastPaid.rentTotalSites, s.hasPastRentTotal);
      pastPaid.gstTotal += Number(s.pastGstTotal || 0);
      addSites(pastPaid.gstTotalSites, s.hasPastGstTotal);
      if (activeDetails.length > 0) {
        const ownerKeys = (media.landOwners || []).map((o) =>
          o.landOwnerMasterId ? String(o.landOwnerMasterId) : `${String(media._id)}_${String(o._id || o.name || "")}`,
        );
        if (s.hasPastRentPaid) ownerKeys.forEach((k) => pastPaid.rentOwners.add(k));
        if (s.hasPastGstPaid) ownerKeys.forEach((k) => pastPaid.gstOwners.add(k));
        if (s.hasPastRentTotal) ownerKeys.forEach((k) => pastPaid.rentTotalOwners.add(k));
        if (s.hasPastGstTotal) ownerKeys.forEach((k) => pastPaid.gstTotalOwners.add(k));
      }
    }
  }

  const pastPaidAmounts = includePastPaidAmounts
    ? {
        pastRentPaidAmount: Math.floor(pastPaid.rent),
        pastRentPaidAmountSites: pastPaid.rentSites.size,
        ...(includeLandOwnerCounts ? { pastRentPaidAmountLandOwners: pastPaid.rentOwners.size } : {}),
        pastRentRemainingAmount: Math.floor(summary.pastRentPending),
        pastRentRemainingAmountSites: summary.pastRentPendingSites.size,
        ...(includeLandOwnerCounts ? { pastRentRemainingAmountLandOwners: landOwnerSets.pastRentPending.size } : {}),
        pastGstPaidAmount: Math.floor(pastPaid.gst),
        pastGstPaidAmountSites: pastPaid.gstSites.size,
        ...(includeLandOwnerCounts ? { pastGstPaidAmountLandOwners: pastPaid.gstOwners.size } : {}),
        pastGstRemainingAmount: Math.floor(summary.pastGstPending),
        pastGstRemainingAmountSites: summary.pastGstPendingSites.size,
        ...(includeLandOwnerCounts ? { pastGstRemainingAmountLandOwners: landOwnerSets.pastGstPending.size } : {}),
        // full past amount, nothing deducted for payments
        newOverAllPastRentAmount: Math.floor(pastPaid.rentTotal),
        newOverAllPastRentAmountSites: pastPaid.rentTotalSites.size,
        ...(includeLandOwnerCounts ? { newOverAllPastRentAmountLandOwners: pastPaid.rentTotalOwners.size } : {}),
        newOverAllPastGstAmount: Math.floor(pastPaid.gstTotal),
        newOverAllPastGstAmountSites: pastPaid.gstTotalSites.size,
        ...(includeLandOwnerCounts ? { newOverAllPastGstAmountLandOwners: pastPaid.gstTotalOwners.size } : {}),
      }
    : {};

  const landOwnerCounts = includeLandOwnerCounts
    ? Object.fromEntries(Object.entries(landOwnerSets).map(([key, set]) => [`${key}LandOwners`, set.size]))
    : {};


  return {
    totalLedgerAmount: Math.floor(summary.totalLedgerAmount),
    totalLedgerAmountSites: summary.totalLedgerAmountSites.size,
    totalLedgerGstAmount: Math.floor(summary.totalLedgerGstAmount),
    totalLedgerGstAmountSites: summary.totalLedgerGstAmountSites.size,
    totalLedgerPendingAmount: Math.floor(summary.totalLedgerPendingAmount),
    totalLedgerPendingAmountSites: summary.totalLedgerPendingAmountSites.size,
    totalGstPendingAmount: Math.floor(summary.totalGstPendingAmount),
    totalGstPendingAmountSites: summary.totalGstPendingAmountSites.size,
    overallDueMonthAmount: Math.floor(summary.overallDueMonthAmount), // ✅ NEW
    overallDueMonthAmountSites: summary.overallDueMonthAmountSites.size, // ✅ NEW
    currentMonthRentPending: Math.floor(summary.currentMonthRentPending),
    currentMonthRentPendingSites: summary.currentMonthRentPendingSites.size,
    currentMonthGstPending: Math.floor(summary.currentMonthGstPending),
    currentMonthGstPendingSites: summary.currentMonthGstPendingSites.size,
    currentMonthRentPaid: Math.floor(summary.currentMonthRentPaid),
    currentMonthRentPaidSites: summary.currentMonthRentPaidSites.size,
    currentMonthGstPaid: Math.floor(summary.currentMonthGstPaid),
    currentMonthGstPaidSites: summary.currentMonthGstPaidSites.size,
    overAllCurrentRentalAmount: Math.floor(summary.overAllCurrentRentalAmount), // ✅ NEW
    overAllCurrentRentalAmountSites: summary.overAllCurrentRentalAmountSites.size,
    overAllCurrentMonthGstAmount: Math.floor(summary.overAllCurrentMonthGstAmount), // ✅ NEW
    overAllCurrentMonthGstAmountSites: summary.overAllCurrentMonthGstAmountSites.size,
    pastRentPending: Math.floor(summary.pastRentPending),
    pastRentPendingSites: summary.pastRentPendingSites.size,
    pastGstPending: Math.floor(summary.pastGstPending),
    pastGstPendingSites: summary.pastGstPendingSites.size,
    currentMonthOverallDueAmount: Math.floor(summary.currentMonthOverallDueAmount),
    currentMonthOverallDueAmountSites: summary.currentMonthOverallDueAmountSites.size,
    totalOutstanding: Math.floor(summary.totalOutstanding),
    totalOutstandingSites: summary.totalOutstandingSites.size,
    ...landOwnerCounts,
    ...pastPaidAmounts,
  };
}
exports.computeOutstandingSummary = computeOutstandingSummary;
exports.dedupeGstBalanceHistory = dedupeGstBalanceHistory; // ✅ ADDED — export so landOwnerController can dedupe before computing pending totals
exports.getOwnerWiseOutstanding = getOwnerWiseOutstanding; // ✅ ADDED
exports.calculateOverallLedgerSummary = calculateOverallLedgerSummary; // ✅ NEW
exports.getOverallSummaryForCycle = getOverallSummaryForCycle; // ✅ NEW: export for filter consistency
exports.ensureRentalDueForCycles = ensureRentalDueForCycles; // ✅ NEW
exports.isOwnerModePaidForCycle = isOwnerModePaidForCycle; // ✅ NEW
exports.isGstPaidForCycle = isGstPaidForCycle;
exports.executeBulkPaymentBatch = executeBulkPaymentBatch; // used by the Gmail UTR processor (same engine as manual ledger-save) // ✅ NEW
exports.getRequiredModesShared = getRequiredModesShared;
exports.getAllDueCycles = getAllDueCycles;
exports.resolveExpectedGstForCycle = resolveExpectedGstForCycle; // ✅ NEW — used by Rental OOH Excel (unpaid rows)
