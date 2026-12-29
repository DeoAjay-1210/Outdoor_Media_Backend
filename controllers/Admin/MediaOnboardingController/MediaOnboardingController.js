
const MediaOnboarding = require("../../../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema");
const { successResponse, errorResponse } = require("../../../utils/response");
const path = require("path");
const XLSX = require("xlsx");
const LandOwnerMaster = require("../../../models/Admin/LandOwnerMasterSchema/LandOwnerMasterSchema"); // ✅ ADDED


const escapeRegex = (str) => (str ? String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : "");

const mongoose = require("mongoose");
const {
  syncOrLinkMediaOwnerToMaster,
  correctLinkedSiteAmounts,
  removeLinkedSiteFromMaster,
  resolveMediaOwnerBankAccounts, // ✅ NEW — landOwners[].bankAccountId
} = require("../landOwnerMasterController/landOwnerMasterController");
const { generateMissedEntriesForMedia } = require("./RentalDueNew2Controller");
const appraisalRevision = require("../../../utils/appraisalRevision");
const { getRentForDueDate } = require("../../../utils/appraisalRent"); // ✅ NEW — lock approved months on rent change

// ─────────────────────────────────────────────────────────────
// PROCESS FILES HELPER
// ─────────────────────────────────────────────────────────────
const processUploadedFile = (uploadedFile) => {
  if (uploadedFile) {
    const { getFileUrl } = require("../../../middleware/dynamicFileUpload");

    let fileType = "other";
    if (uploadedFile.mimetype.startsWith("image/")) {
      fileType = "image";
    } else if (uploadedFile.mimetype === "application/pdf") {
      fileType = "pdf";
    }

    return {
      originalName: uploadedFile.originalname,
      fileName: uploadedFile.filename || uploadedFile.key?.split("/").pop(),
      filePath: getFileUrl(uploadedFile),
      mimeType: uploadedFile.mimetype,
      size: uploadedFile.size,
      fileType,
      uploadedAt: nowIST(),
    };
  }
  return null;
};

// ─────────────────────────────────────────────────────────────
// VALIDATE OWNER PAYMENT CATEGORIES
// ─────────────────────────────────────────────────────────────
const validateOwnerPaymentCategories = (
  landOwners,
  netPayable,
  rentalGstApplicable,
) => {
  for (const owner of landOwners) {
    const cat = Number(owner.paymentCategory);
    const ownerGstApplicable = Number(owner.gstApplicable || 0);

    if (rentalGstApplicable === 1) {
      if (cat !== 2) {
        return {
          valid: false,
          message: `Owner "${owner.name}": When rental GST is applicable, paymentCategory must be 2 (Online) only.`,
        };
      }
    } else {
      if (cat === 1 && ownerGstApplicable === 1) {
        return {
          valid: false,
          message: `Owner "${owner.name}": gstApplicable cannot be 1 when paymentCategory is 1 (Cash only).`,
        };
      }

      if (cat === 2 || cat === 3) {
        const onlineMode = Number(owner.onlineMode);
        if (![1, 2, 3].includes(onlineMode)) {
          return {
            valid: false,
            message: `Owner "${owner.name}": onlineMode is required and must be 1 (Bank Transfer), 2 (UPI), or 3 (Cheque)`,
          };
        }
      }

      if (cat === 3) {
        const cashAmt = Number(owner.cashAmount) || 0;
        const onlineAmt = Number(owner.onlineAmount) || 0;

        if (cashAmt < 0 || onlineAmt < 0) {
          return {
            valid: false,
            message: `Owner "${owner.name}": cashAmount and onlineAmount must be >= 0`,
          };
        }

        let ownerShare = 0;
        if (Number(owner.typeShare) === 1) {
          ownerShare = Math.floor(
            ((netPayable * (Number(owner.sharePercentage) || 0)) / 100).toFixed(
              2,
            ),
          );
        } else {
          ownerShare = Math.floor((Number(owner.shareAmount) || 0).toFixed(2));
        }

        const splitTotal = Math.floor((cashAmt + onlineAmt).toFixed(2));
        if (Math.abs(splitTotal - ownerShare) > 1) {
          return {
            valid: false,
            message: `Owner "${owner.name}": cashAmount (${cashAmt}) + onlineAmount (${onlineAmt}) = ${splitTotal} does not match owner share amount ${ownerShare}.`,
          };
        }

        if (ownerGstApplicable === 1 && onlineAmt <= 0) {
          return {
            valid: false,
            message: `Owner "${owner.name}": gstApplicable is 1 but onlineAmount is 0.`,
          };
        }
      }
    }

    if (![1, 2, 3].includes(cat)) {
      return {
        valid: false,
        message: `Owner "${owner.name}": paymentCategory must be 1 (Cash), 2 (Online), or 3 (Cash+Online)`,
      };
    }
  }

  return { valid: true };
};

const validateLandOwnerShares = (
  landOwners,
  totalRentalAmount,
  gstApplicable, // ✅ tdsApplicable/tdsPercentage params REMOVED
) => {
  // ✅ No TDS deduction here anymore — the pool owners split is just
  // totalRentalAmount (+ GST if applicable). TDS is validated separately,
  // per owner, further down.
  let gstAmount = 0;
  let totalWithGst = totalRentalAmount;

  if (gstApplicable === 1) {
    const envGstPct = Math.floor(process.env.GST_PERCENTAGE || "18");
    gstAmount = Math.floor(((totalRentalAmount * envGstPct) / 100).toFixed(2));
    totalWithGst = Math.floor((totalRentalAmount + gstAmount).toFixed(2));
  }

  const netPayable = Math.floor(totalWithGst.toFixed(2));

  if (!landOwners || !landOwners.length) {
    return { valid: false, message: "At least one land owner is required" };
  }

  let totalComputedAmount = 0;
  let hasPercentageShare = false;
  let hasFixedShare = false;

  for (const owner of landOwners) {
    const typeShare = Number(owner.typeShare);

    if (!typeShare || (typeShare !== 1 && typeShare !== 2)) {
      return {
        valid: false,
        message: `Owner "${owner.name || "Unknown"}": typeShare must be 1 (percentage) or 2 (fixed amount).`,
      };
    }

    if (typeShare === 1) {
      hasPercentageShare = true;
      const sharePercentage = Number(owner.sharePercentage);

      if (
        isNaN(sharePercentage) ||
        sharePercentage < 0 ||
        sharePercentage > 100
      ) {
        return {
          valid: false,
          message: `Owner "${owner.name || "Unknown"}": sharePercentage must be between 0 and 100.`,
        };
      }

      totalComputedAmount += Math.floor(
        ((netPayable * sharePercentage) / 100).toFixed(2),
      );
    } else if (typeShare === 2) {
      hasFixedShare = true;
      const shareAmount = Number(owner.shareAmount);

      if (isNaN(shareAmount) || shareAmount < 0) {
        return {
          valid: false,
          message: `Owner "${owner.name || "Unknown"}": shareAmount must be >= 0.`,
        };
      }

      totalComputedAmount += Math.floor(shareAmount.toFixed(2));
    }

    
  }

  if (hasPercentageShare && !hasFixedShare) {
    let percentageSum = 0;
    for (const owner of landOwners) {
      if (Number(owner.typeShare) === 1) {
        percentageSum += Number(owner.sharePercentage || 0);
      }
    }

    if (Math.abs(percentageSum - 100) > 0.01) {
      return {
        valid: false,
        message: `Total percentage shares (${percentageSum.toFixed(2)}%) must equal 100%.`,
      };
    }
  }

  const diff = Math.abs(totalComputedAmount - netPayable);

  if (diff > 2) {
    return {
      valid: false,
      message: `Net payable amount (${netPayable.toFixed(2)}). Difference: ${diff.toFixed(2)}`,
    };
  }

  return {
    valid: true,
    netPayable,
    gstAmount,
    totalComputedAmount,
  };
};
// ─────────────────────────────────────────────────────────────
// VALIDATE GST
// ─────────────────────────────────────────────────────────────
const validateGst = (rentalPayment) => {
  const gstApplicable = Number(rentalPayment?.gstApplicable) || 0;

  if (gstApplicable === 1) {
    if (!rentalPayment?.gstNumber || !rentalPayment.gstNumber.trim()) {
      return {
        valid: false,
        message: "rentalPayment.gstNumber is required when gstApplicable is 1",
      };
    }
  }

  return { valid: true };
};

const IST_OFFSET_MS = 330 * 60000; // 5h30m

const nowIST = () => new Date(Date.now() + IST_OFFSET_MS);

const toDateOnly = (input) => {
  const d = new Date(input);
  // Use UTC date parts to construct a UTC date. This prevents the date from
  // shifting when constructive a midnight-UTC object, regardless of the
  // server's local time zone.
  return new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()),
  );
};

const dayKey = (input) => toDateOnly(input).getTime();
const todayKey = () => dayKey(nowIST());

const monthKey = (input) => {
  const d = toDateOnly(input);
  return d.getUTCFullYear() * 12 + d.getUTCMonth();
};
const thisMonthKey = () => monthKey(nowIST());

const sameDay = (a, b) => dayKey(a) === dayKey(b);
const isFutureDate = (date) => dayKey(date) > todayKey();

const dateString = (date) => {
  const d = toDateOnly(date);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
};
const processGstOutstandingHistory = (rentalPayment, userName) => {
  if (!rentalPayment) return rentalPayment;

  // If outStandingStatus is 1, manage history
  if (rentalPayment.outStantStatus === 1) {
    // ✅ Check if history is provided in request AND has items
    if (
      rentalPayment.gstOutstandingHistory &&
      Array.isArray(rentalPayment.gstOutstandingHistory) &&
      rentalPayment.gstOutstandingHistory.length > 0
    ) {
      // Process each entry - keep existing data
      rentalPayment.gstOutstandingHistory = rentalPayment.gstOutstandingHistory.map(
        (item) => ({
          dueMonth: item.dueMonth,
          gstOutStandingAmount: item.gstOutStandingAmount || 0,
          // ✅ Keep existing _id, updatedAt, updatedBy if they exist
          _id: item._id || new mongoose.Types.ObjectId(),
          updatedBy: userName,
          updatedAt: nowIST(),
        }),
      );

      // Remove duplicates (keep latest)
      const uniqueHistory = [];
      const seenMonths = new Set();
      for (const item of rentalPayment.gstOutstandingHistory) {
        if (!seenMonths.has(item.dueMonth)) {
          seenMonths.add(item.dueMonth);
          uniqueHistory.push(item);
        }
      }
      rentalPayment.gstOutstandingHistory = uniqueHistory;

      // Calculate total
      rentalPayment.gstOutStandingAmount = rentalPayment.gstOutstandingHistory.reduce(
        (sum, item) => sum + (item.gstOutStandingAmount || 0),
        0,
      );
    }
    // ✅ If history array is empty in request, keep it empty (user intentionally cleared it)
    else if (
      rentalPayment.gstOutstandingHistory &&
      Array.isArray(rentalPayment.gstOutstandingHistory) &&
      rentalPayment.gstOutstandingHistory.length === 0
    ) {
      rentalPayment.gstOutStandingAmount = 0;
    }
    // ✅ Auto-generate only if history field is MISSING (undefined) in request AND we have a lastBillPaidDate
    else if (rentalPayment.lastBillPaidDate) {
      // Auto-generate from lastBillPaidDate
      const lastBillDate = new Date(rentalPayment.lastBillPaidDate);
      const currentDate = nowIST();

      const monthsDiff =
        (currentDate.getFullYear() - lastBillDate.getFullYear()) * 12 +
        (currentDate.getMonth() - lastBillDate.getMonth());

      // Start from i=1 to skip the month of lastBillPaidDate, as it's already paid.
      // This ensures "cannot create against" the paid month.
      if (monthsDiff >= 1) {
        const gstAmount =
          rentalPayment.gstAmount ||
          (rentalPayment.totalRentalAmount * rentalPayment.gstPercentage) / 100;

        rentalPayment.gstOutstandingHistory = [];
        for (let i = 1; i <= monthsDiff; i++) {
          const date = new Date(lastBillDate);
          date.setMonth(date.getMonth() + i);
          const dueMonth =
            date.toLocaleString("default", { month: "short" }) +
            " " +
            date.getFullYear();

          rentalPayment.gstOutstandingHistory.push({
            dueMonth: dueMonth,
            gstOutStandingAmount: gstAmount,
            updatedBy: userName,
            updatedAt: nowIST(),
          });
        }

        rentalPayment.gstOutStandingAmount = rentalPayment.gstOutstandingHistory.reduce(
          (sum, item) => sum + item.gstOutStandingAmount,
          0,
        );
      } else {
        rentalPayment.gstOutstandingHistory = [];
        rentalPayment.gstOutStandingAmount = 0;
      }
    }
  } else {
    // If outStandingStatus is 0, clear everything
    rentalPayment.gstOutstandingHistory = [];
    rentalPayment.gstOutStandingAmount = 0;
  }

  return rentalPayment;
};
const APPRAISAL_FREQUENCY_MONTHS = { 1: 12, 2: 24, 3: 36 };
const APPRAISAL_FREQUENCY_LABEL = {
  1: "1 Year",
  2: "2 Years",
  3: "3 Years",
  4: "Custom",
};
const APPRAISAL_FREQUENCY_MONTHS_MAP = { 1: 12, 2: 24, 3: 36 };

// ✅ NEW — "September 2026" label of a bill (its dueMonth, else from dueDate)
const RENT_LOCK_MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const billMonthLabel = (b) => {
  if (b?.dueMonth) return String(b.dueMonth);
  const d = b?.dueDate ? new Date(b.dueDate) : null;
  return d && !Number.isNaN(d.getTime()) ? `${RENT_LOCK_MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}` : "";
};

const handleRentalAmountHistory = (mediaData, existingMedia, userName) => {
  const incomingAmount = Number(
    mediaData.rentalPayment?.totalRentalAmount ?? 0,
  );

  if (!mediaData.rentalPayment) {
    return { currentBaseRent: incomingAmount, rentActuallyChanged: false };
  }

  // Carry forward existing history (deep-copy safely without losing Date objects).
  let history = existingMedia
    ? (existingMedia.rentalPayment?.rentalAmountHistory || []).map((h) =>
        h.toObject ? h.toObject() : { ...h },
      )
    : [];

  const isNew = !existingMedia;
  let rentActuallyChanged = false;

  if (isNew) {
    history = [
      {
              amount: incomingAmount,
              previousAmount: 0,
              updatedBy: userName,
              updatedAt: nowIST(),
              isManualChange: false,
              isInitial: true,
              isAppraisal: false,
            },
    ];
    rentActuallyChanged = true; // first-ever entry counts as a "change"
  } else {
    const oldAmount = Number(
      existingMedia.rentalPayment?.totalRentalAmount ?? 0,
    );

    // ✅ NEW — months kept at a fixed rent (rent revision / CMD-approved months)
        // are carried forward: the edit form does not send them back
        const keptMonths = (existingMedia.rentalPayment?.rentRevisionKeptMonths || []).map((k) =>
          k && k.toObject ? k.toObject() : { ...k },
        );

    if (incomingAmount !== oldAmount) {

    // ✅ NEW — rent change is CMD-approval based: a month already CMD approved
          // keeps the rent it was approved at (locked); every month NOT approved yet
          // (past ones too) and future months take the new rent.
          (existingMedia.rentalDue || []).forEach((b) => {
            if (!b || Number(b.approvalStatus) !== 3 || !b.dueDate) return;
            const label = billMonthLabel(b);
            if (!label || keptMonths.some((k) => k && k.dueMonth === label)) return;
            const lockedRent = getRentForDueDate(existingMedia, b.dueDate);
            if (lockedRent > 0) {
              keptMonths.push({ dueMonth: label, rent: lockedRent, source: "approvedBeforeRentChange", lockedAt: nowIST() });
            }
          });

          // new rent applies from the first bill month (not only from this month)
          const rp = existingMedia.rentalPayment || {};
          const startCandidates = [rp.billingStartDate, ...(existingMedia.rentalDue || []).map((b) => b?.dueDate)]
            .map((d) => (d ? new Date(d) : null))
            .filter((d) => d && !Number.isNaN(d.getTime()));
          const effectiveFrom = startCandidates.length
            ? new Date(Math.min(...startCandidates.map((d) => d.getTime())))
            : null;

      // Genuinely different amount → record it.
       history.push({
              amount: incomingAmount,
              previousAmount: oldAmount,
              updatedBy: userName,
              updatedAt: nowIST(),
              isManualChange: true,
              isInitial: false,
              isAppraisal: false,
              ...(effectiveFrom ? { effectiveFrom } : {}),
            });
      rentActuallyChanged = true;
    }
    if (keptMonths.length) mediaData.rentalPayment.rentRevisionKeptMonths = keptMonths;
            // ✅ NEW — rent revision advances (deducted from a later bill) carried forward too
            const advanceAdjustments = (existingMedia.rentalPayment?.advanceAdjustments || []).map((a) =>
              a && a.toObject ? a.toObject() : { ...a },
            );
            if (advanceAdjustments.length) mediaData.rentalPayment.advanceAdjustments = advanceAdjustments;
          }


  history.sort((a, b) => b.updatedAt - a.updatedAt);
  mediaData.rentalPayment.rentalAmountHistory = history;
  return { currentBaseRent: incomingAmount, rentActuallyChanged };
};

const validateAppraisalFrequency = (agreement, appraisal) => {
  if (Number(appraisal?.applicable) !== 1) return { valid: true };

  const startDate = agreement?.startDate ? new Date(agreement.startDate) : null;
  const endDate = agreement?.endDate ? new Date(agreement.endDate) : null;
  const frequency = Number(appraisal?.frequency);

  if (!startDate || !endDate) {
    return {
      valid: false,
      message:
        "agreement.startDate and agreement.endDate are required when appraisal.applicable is 1",
    };
  }

  if (![1, 2, 3, 4].includes(frequency)) {
    return {
      valid: false,
      message:
        "appraisal.frequency must be 1 (Year), 2 (Years), 3 (3 Years), or 4 (Custom)",
    };
  }

  let months;
  if (frequency === 4) {
    months = Number(appraisal?.customFrequencyMonths);
    if (!months || months < 1 || !Number.isInteger(months)) {
      return {
        valid: false,
        message:
          "appraisal.customFrequencyMonths is required and must be a positive integer when frequency is 4 (Custom)",
      };
    }
  } else {
    months = APPRAISAL_FREQUENCY_MONTHS[frequency];
  }

  // candidateDate is still computed in case you want to use/display it,
  // but it no longer blocks validation even if it falls on/after endDate.
  const candidateDate = new Date(startDate);
  candidateDate.setMonth(candidateDate.getMonth() + months);

  return { valid: true };
};
const computeAppraisalAmount = (entry, previousRent) => {
  if (Number(entry.type) === 1) {
    return Math.floor((previousRent * Number(entry.percentage || 0)) / 100);
  }
  if (Number(entry.type) === 2) {
    return Math.floor(Number(entry.fixedAmount || 0));
  }
  return 0;
};

// ✅ NEW — first month whose bill is NOT paid yet (month after lastBillPaidDate).
// An appraisal in a PAST month from here on (e.g. last bill paid 12-07-2026,
// appraisal in August) applies to the bills still to be generated for those
// past months. null → no lastBillPaidDate (old behaviour).
const billableFromMonthKey = (rentalPayment) => {
  const k = rentalPayment?.lastBillPaidDate ? monthKey(rentalPayment.lastBillPaidDate) : null;
  return k === null || Number.isNaN(k) ? null : k + 1;
};

const cascadeHistory = (
  history,
  baseRent,
  netPayable,
  rentActuallyChanged = false,
  appliedCurrentMonthAmount = null, // amount of this month's appraisal ALREADY included in the old rent
  billableFromKey = null, // ✅ NEW — create flow only: past months from here on are applied like this month
) => {
  const currentMonth = thisMonthKey();
  // ✅ NEW — a month whose appraisal is applied (bump): the current month, and
  // with billableFromKey also the past months whose bills are still to come
  const isBumpMonth = (k) =>
    k === currentMonth || (billableFromKey !== null && k !== null && k >= billableFromKey && k < currentMonth);
  const sorted = (history || [])
    .filter((h) => h.appraisalDate)
    .sort((a, b) => new Date(a.appraisalDate) - new Date(b.appraisalDate));

  if (!sorted.length) return sorted;

  let prev = Number(baseRent || 0);

  // ✅ FIXED — a PAST appraisal that was actually applied (e.g. Sep 2026:
  // 52000 + 2000 = 54000) is history and must keep its recorded values.
  // Previously every past entry was recalculated from the FIRST rent (50k)
  // with appraisalAmount forced to 0, so it showed 50000 + 0 = 50000.
  const isAppliedPastEntry = (entry) =>
    monthKey(entry.appraisalDate) < currentMonth &&
    !entry.isAnchorEntry &&
    Number(entry.appraisalAmount || 0) > 0 &&
    Number(entry.newRent || 0) > 0;

  // Find the latest due entry index (month <= currentMonth)
  let latestDueIdx = -1;
  for (let i = 0; i < sorted.length; i++) {
    if (monthKey(sorted[i].appraisalDate) <= currentMonth) {
      latestDueIdx = i;
    }
  }

  if (rentActuallyChanged) {
    const targetAmount = Number(netPayable ?? prev);

    if (latestDueIdx !== -1) {
      // Process past entries prior to latestDueIdx
      for (let i = 0; i < latestDueIdx; i++) {
        const entry = sorted[i];
        if (isAppliedPastEntry(entry)) {
          prev = Number(entry.newRent);
          continue;
        }
        const entryMonthKey = monthKey(entry.appraisalDate);
        entry.previousRent = prev;
        const isPastAnchor = entry.isAnchorEntry && entryMonthKey < currentMonth;
        if (isPastAnchor || (entryMonthKey < currentMonth && !isBumpMonth(entryMonthKey))) {
          entry.appraisalAmount = 0;
        } else {
          entry.appraisalAmount = computeAppraisalAmount(entry, prev);
        }
        entry.newRent = Math.floor(prev + entry.appraisalAmount);
        prev = entry.newRent;
      }

      // Re-baseline the current active checkpoint (latest due entry) to the new manual rent
      const latestDueEntry = sorted[latestDueIdx];
      const isCurrentMonthBump =
        isBumpMonth(monthKey(latestDueEntry.appraisalDate)) &&
        !latestDueEntry.isAnchorEntry;

      if (isCurrentMonthBump && appliedCurrentMonthAmount !== null) {
        // ✅ FIXED — this month's appraisal was ALREADY added to the old rent
        // (e.g. 50k -> 52k). A manual edit now (52k -> 54k) is the FINAL rent;
        // don't add the appraisal amount on top again (was giving 56k).
        // Fixed type: record the entry's (possibly just edited) fixedAmount.
        const recordedAmount =
          Number(latestDueEntry.type) === 2
            ? computeAppraisalAmount(latestDueEntry, 0)
            : appliedCurrentMonthAmount;
        latestDueEntry.appraisalAmount = recordedAmount;
        latestDueEntry.previousRent = Math.max(
          targetAmount - recordedAmount,
          0,
        );
        latestDueEntry.newRent = targetAmount;
      } else if (isCurrentMonthBump) {
        // ✅ FIXED — appraisal falls in the CURRENT month: the manual rent is
        // the base, and this month's appraisal amount is added on top of it
        // (previously newRent was flattened to targetAmount, dropping the bump).
        latestDueEntry.previousRent = targetAmount;
        latestDueEntry.appraisalAmount = computeAppraisalAmount(
          latestDueEntry,
          targetAmount,
        );
        latestDueEntry.newRent = Math.floor(
          targetAmount + latestDueEntry.appraisalAmount,
        );
      } else {
        latestDueEntry.newRent = targetAmount;
      }
      prev = latestDueEntry.newRent;

      // Cascade all future entries starting from targetAmount
      for (let i = latestDueIdx + 1; i < sorted.length; i++) {
        const entry = sorted[i];
        entry.previousRent = prev;
        entry.appraisalAmount = computeAppraisalAmount(entry, prev);
        entry.newRent = Math.floor(prev + entry.appraisalAmount);
        prev = entry.newRent;
      }
    } else {
      // All entries are in the future
      prev = targetAmount;
      for (let i = 0; i < sorted.length; i++) {
        const entry = sorted[i];
        entry.previousRent = prev;
        entry.appraisalAmount = computeAppraisalAmount(entry, prev);
        entry.newRent = Math.floor(prev + entry.appraisalAmount);
        prev = entry.newRent;
      }
    }
  } else {
    // Rent was NOT changed in this request (e.g. user edited an unrelated field or appraisal date)
    if (latestDueIdx !== -1) {
      // Process past entries prior to latestDueIdx
      for (let i = 0; i < latestDueIdx; i++) {
        const entry = sorted[i];
        if (isAppliedPastEntry(entry)) {
          prev = Number(entry.newRent);
          continue;
        }
        const entryMonthKey = monthKey(entry.appraisalDate);
        entry.previousRent = prev;
        const isPastAnchor = entry.isAnchorEntry && entryMonthKey < currentMonth;
        if (isPastAnchor || (entryMonthKey < currentMonth && !isBumpMonth(entryMonthKey))) {
          entry.appraisalAmount = 0;
        } else {
          entry.appraisalAmount = computeAppraisalAmount(entry, prev);
        }
        entry.newRent = Math.floor(prev + entry.appraisalAmount);
        prev = entry.newRent;
      }

      const latestDueEntry = sorted[latestDueIdx];
      const entryMonthKey = monthKey(latestDueEntry.appraisalDate);
      const configEdited = !!latestDueEntry._configEdited;
      delete latestDueEntry._configEdited;

      if (
        isBumpMonth(entryMonthKey) &&
        !configEdited &&
        Number(netPayable || 0) > 0 &&
        Number(latestDueEntry.newRent || 0) === Number(netPayable) &&
        Number(latestDueEntry.appraisalAmount || 0) > 0
      ) {
        // ✅ This month's appraisal is already reflected in the current rent
        // (applied earlier, or rent manually adjusted after applying) — keep
        // it as-is so re-saving never adds the appraisal amount again.
        prev = latestDueEntry.newRent;
      } else if (isBumpMonth(entryMonthKey) && !latestDueEntry.isAnchorEntry) {
        // ✅ (anchor entry = appraisal already in the entered rent → no bump on re-save)
        // ✅ FIXED — use the entry's own stored previousRent (the rent before
        // this month's bump) instead of the chained value. Past entries are
        // flattened to seedBaseRent, so the chain often equals the ORIGINAL
        // base rent and the "bump" landed on the already-current rent —
        // meaning nothing was added to totalRentalAmount.
        const base = Number(latestDueEntry.previousRent || 0) || prev;
        latestDueEntry.previousRent = base;
        latestDueEntry.appraisalAmount = computeAppraisalAmount(
          latestDueEntry,
          base,
        );
        latestDueEntry.newRent = Math.floor(
          base + latestDueEntry.appraisalAmount,
        );
        prev = latestDueEntry.newRent;
      } else {
        const activeRent = Number(netPayable || latestDueEntry.newRent || prev);
        latestDueEntry.newRent = activeRent;
        prev = activeRent;
      }

      // Cascade all future entries starting from activeRent
      for (let i = latestDueIdx + 1; i < sorted.length; i++) {
        const entry = sorted[i];
        entry.previousRent = prev;
        entry.appraisalAmount = computeAppraisalAmount(entry, prev);
        entry.newRent = Math.floor(prev + entry.appraisalAmount);
        prev = entry.newRent;
      }
    } else {
      // Normal cascade when all entries are in the future
      for (const entry of sorted) {
        const entryMonthKey = monthKey(entry.appraisalDate);
        entry.previousRent = prev;
        const isPastAnchor = entry.isAnchorEntry && entryMonthKey < currentMonth;

        if (isPastAnchor || (entryMonthKey < currentMonth && !isBumpMonth(entryMonthKey))) {
          entry.appraisalAmount = 0;
        } else {
          entry.appraisalAmount = computeAppraisalAmount(entry, prev);
        }

        entry.newRent = Math.floor(prev + entry.appraisalAmount);
        prev = entry.newRent;
      }
    }
  }

  sorted.forEach((entry) => delete entry._configEdited);
  return sorted;
};

const scaleLandOwnersForRentChange = (landOwners, oldAmount, newAmount) => {
  if (!Array.isArray(landOwners) || !landOwners.length) return;
  if (!newAmount || newAmount <= 0) return;

  const ratio = oldAmount && oldAmount > 0 ? newAmount / oldAmount : 1;
  if (!isFinite(ratio) || ratio <= 0) return;

  let fixedSum = 0;
  const fixedOwners = [];

  landOwners.forEach((owner) => {
    if (Number(owner.typeShare) === 1) {
      const pct = Number(owner.sharePercentage || 0);
      owner.shareAmount = Math.floor((newAmount * pct) / 100);
    } else if (Number(owner.typeShare) === 2) {
      owner.shareAmount = oldAmount > 0
        ? Math.floor(Number(owner.shareAmount || 0) * ratio)
        : Number(owner.shareAmount || 0);
      fixedOwners.push(owner);
      fixedSum += owner.shareAmount;
    }
  });

  if (fixedOwners.length > 0 && fixedOwners.length === landOwners.length) {
    const fixedDiff = newAmount - fixedSum;
    if (fixedDiff !== 0 && oldAmount > 0) {
      fixedOwners[fixedOwners.length - 1].shareAmount += fixedDiff;
    }
  }

  landOwners.forEach((owner) => {
    const cat = Number(owner.paymentCategory);

    if (cat === 1) {
      owner.cashAmount = owner.shareAmount;
      owner.onlineAmount = 0;
    } else if (cat === 2) {
      owner.cashAmount = 0;
      owner.onlineAmount = owner.shareAmount;
    } else if (cat === 3) {
      owner.cashAmount = oldAmount > 0 ? Math.floor(Number(owner.cashAmount || 0) * ratio) : Number(owner.cashAmount || 0);
      owner.onlineAmount = oldAmount > 0 ? Math.floor(Number(owner.onlineAmount || 0) * ratio) : Number(owner.onlineAmount || 0);

      const splitDiff = owner.shareAmount - (owner.cashAmount + owner.onlineAmount);
      if (splitDiff !== 0) {
        if (owner.onlineAmount > 0) {
          owner.onlineAmount += splitDiff;
        } else {
          owner.cashAmount += splitDiff;
        }
      }
    }
  });
};

const buildAppraisalScheduleFromAnchor = ({
  anchorDate,
  frequency,
  customFrequencyMonths,
  type,
  percentage,
  fixedAmount,
  baseRent,
  userName,
}) => {
  const base = Number(baseRent || 0);
  const currentMonth = thisMonthKey();
  const anchorMonth = monthKey(anchorDate);

  // If anchor date falls in the current month/year, apply appraisal amount immediately.
  const isCurrentMonth = anchorMonth === currentMonth;

  const entryForCalc = {
    type,
    percentage: percentage || 0,
    fixedAmount: Number(fixedAmount || 0),
  };

  const appraisalAmt = isCurrentMonth
    ? computeAppraisalAmount(entryForCalc, base)
    : 0;
  const newRentVal = base + appraisalAmt;

  const seedEntry = {
    appraisalDate: toDateOnly(anchorDate),
    type,
    percentage: percentage || 0,
    fixedAmount: Number(fixedAmount || 0),
    frequency: Number(frequency),
    customFrequencyMonths: Number(customFrequencyMonths || 0),
    previousRent: base,
    appraisalAmount: appraisalAmt,
    newRent: newRentVal,
    isAnchorEntry: !isCurrentMonth,
    updatedBy: userName,
    updatedAt: nowIST(),
  };

  let history = [seedEntry];
  history = autoScheduleFutureAppraisalEntries(history, userName);

  if (
    history[0] &&
    dayKey(history[0].appraisalDate) === dayKey(seedEntry.appraisalDate)
  ) {
    history[0].previousRent = base;
    history[0].appraisalAmount = appraisalAmt;
    history[0].newRent = newRentVal;
    history[0].isAnchorEntry = !isCurrentMonth;
  }

  return history;
};
const backfillHistoricalAppraisalEntries = (
  history,
  agreementStartDate,
  userName,
) => {
  if (!Array.isArray(history) || !history.length || !agreementStartDate)
    return history;

  const start = toDateOnly(agreementStartDate);
  history.sort((a, b) => new Date(a.appraisalDate) - new Date(b.appraisalDate));

  let earliestDate = new Date(history[0].appraisalDate);
  if (dayKey(earliestDate) <= dayKey(start)) return history;

  const monthsToSub = getFrequencyMonths(
    history[0].frequency,
    history[0].customFrequencyMonths,
  );
  if (monthsToSub <= 0) return history;

  let current = new Date(earliestDate);
  let safety = 0;

  while (safety < 60) {
    safety++;
    current.setMonth(current.getMonth() - monthsToSub);
    if (dayKey(current) < dayKey(start)) break;

    const backEntry = {
      appraisalDate: toDateOnly(current),
      type: history[0].type,
      percentage: history[0].percentage,
      fixedAmount: history[0].fixedAmount,
      frequency: history[0].frequency,
      customFrequencyMonths: history[0].customFrequencyMonths,
      previousRent: 0,
      appraisalAmount: 0,
      newRent: 0,
      updatedBy: userName,
      updatedAt: nowIST(),
    };
    history.unshift(backEntry);
  }

  // Ensure an anchor entry exists at the agreement start date if missing
  if (dayKey(history[0].appraisalDate) > dayKey(start)) {
    history.unshift({
      appraisalDate: start,
      type: history[0].type,
      percentage: history[0].percentage,
      fixedAmount: history[0].fixedAmount,
      frequency: history[0].frequency,
      customFrequencyMonths: history[0].customFrequencyMonths,
      previousRent: 0,
      appraisalAmount: 0,
      newRent: 0,
      isAnchorEntry: true,
      updatedBy: userName,
      updatedAt: nowIST(),
    });
  }

  return history;
};

// ✅ NEW — the appraisal moves made by appraisal hold releases on this site:
// [{ fromKey, toKey }] (month keys). Saved on the release event
// (appraisalDateFrom / appraisalDateTo); releases saved before that → from the
// held bill's month to the release month.
const releasedAppraisalMoves = (existingMedia) => {
  const moves = [];
  for (const bill of existingMedia?.rentalDue || []) {
    const events = Array.isArray(bill?.appraisalHold?.history) ? bill.appraisalHold.history : [];
    const ownHold = events.some((ev) => ev?.action === "hold");
    for (const ev of events) {
      if (ev?.action !== "release") continue;
      let fromKey = ev.appraisalDateFrom ? monthKey(ev.appraisalDateFrom) : null;
      let toKey = ev.appraisalDateTo ? monthKey(ev.appraisalDateTo) : null;
      if ((fromKey === null || toKey === null) && ownHold && bill.dueDate && ev.at) {
        fromKey = monthKey(bill.dueDate);
        toKey = monthKey(ev.at);
      }
      if (fromKey !== null && toKey !== null && toKey > fromKey) moves.push({ fromKey, toKey });
    }
  }
  return moves;
};

// ✅ NEW — incoming lastAppraisalDate is the OLD (pre-release) month and the
// stored one is the month the release moved it to → keep the stored dates
// (nextAppraisalDate too, when it is the old schedule). Anything else → as sent.
const keepReleasedAppraisalDates = (appraisal, existingMedia) => {
  if (!appraisal || !existingMedia?.appraisal) return;
  const storedLast = existingMedia.appraisal.lastAppraisalDate;
  const storedNext = existingMedia.appraisal.nextAppraisalDate;
  if (!appraisal.lastAppraisalDate || !storedLast) return;
  const inLastKey = monthKey(appraisal.lastAppraisalDate);
  const storedLastKey = monthKey(storedLast);
  if (inLastKey === null || storedLastKey === null || inLastKey === storedLastKey) return;
  const move = releasedAppraisalMoves(existingMedia).find(
    (mv) => mv.fromKey === inLastKey && mv.toKey === storedLastKey,
  );
  if (!move) return;
  const shift = move.toKey - move.fromKey;
  appraisal.lastAppraisalDate = storedLast;
  if (
    storedNext &&
    appraisal.nextAppraisalDate &&
    monthKey(appraisal.nextAppraisalDate) === monthKey(storedNext) - shift
  ) {
    appraisal.nextAppraisalDate = storedNext;
  }
};

const handleAppraisalLogic = async (
  mediaData,
  existingMedia,
  userName,
  currentBaseRent,
  rentActuallyChanged,
) => {
  const appraisal = mediaData.appraisal;
  const agreement = mediaData.agreement || existingMedia?.agreement;

  if (!appraisal || Number(appraisal.applicable) !== 1) return mediaData;
  if (!agreement?.startDate || !agreement?.endDate) return mediaData;

  // ✅ NEW — UPDATE only: an appraisal hold release moves the appraisal to the
  // release month (e.g. 01.09.2026 → 01.10.2026). A form loaded before that
  // release re-sends the OLD dates, which would rebuild the history back to
  // September. Old dates that a release moved → the stored (moved) dates.
  if (existingMedia) keepReleasedAppraisalDates(appraisal, existingMedia);

  const today = todayKey();
  const currentMonth = thisMonthKey();

  const agreementStartDate = new Date(agreement.startDate);
  const agreementEndDate = new Date(agreement.endDate);

  let months = 0;
  if (Number(appraisal.frequency) === 4) {
    months = Number(appraisal.customFrequencyMonths || 0);
    if (months <= 0) {
      throw new Error("Custom frequency months must be greater than 0");
    }
  } else {
    months = APPRAISAL_FREQUENCY_MONTHS_MAP[Number(appraisal.frequency)] || 12;
  }

  const netPayable = Number(
    currentBaseRent ?? mediaData.rentalPayment?.totalRentalAmount ?? 0,
  );
  const isNew = !existingMedia;

  let nextDate = null;
  if (appraisal.nextAppraisalDate) {
    nextDate = toDateOnly(appraisal.nextAppraisalDate);
    appraisal.nextAppraisalDate = nextDate;
  }

  // ── CREATE flow ───────────────────────────────────────────────────────────
  if (isNew) {
    const manualLastAppraisalDate = appraisal.lastAppraisalDate
      ? toDateOnly(appraisal.lastAppraisalDate)
      : null;

    // ✅ FIXED — Detect if any dates were explicitly provided in the request
    // before computing defaults.
    const hasIncomingLastDate = !!mediaData.appraisal?.lastAppraisalDate;
    const hasIncomingNextDate = !!mediaData.appraisal?.nextAppraisalDate;

    if (!nextDate && !manualLastAppraisalDate) {
      const firstDate = new Date(agreementStartDate);
      firstDate.setMonth(firstDate.getMonth() + months);
      nextDate = toDateOnly(firstDate);
      appraisal.nextAppraisalDate = nextDate;
    }

    const seedDate = manualLastAppraisalDate || nextDate;
    const currentMonth = thisMonthKey();

    // ✅ Only treat this as a flat "anchor checkpoint" when lastAppraisalDate
    // was explicitly given. When it wasn't (only nextAppraisalDate / computed
    // firstDate), this seed IS the actual first appraisal event and must be
    // bumped by the percentage/fixedAmount — not left flat.
    // ✅ FIXED — a lastAppraisalDate in the CURRENT month is a real appraisal
    // event (bump applied), same as buildAppraisalScheduleFromAnchor does on update.
    // ✅ NEW — past months whose bills are still to be generated (after the last
    // paid bill, e.g. last bill 12-07-2026 → August, September, …): an appraisal
    // there is applied to those bills, like a current-month appraisal
    const billableFromKey = billableFromMonthKey(mediaData.rentalPayment);
    const isBillablePastMonth = (d) => {
      const k = d ? monthKey(d) : null;
      return billableFromKey !== null && k !== null && k >= billableFromKey && k < currentMonth;
    };
    // ✅ FIXED — first-time entry: a lastAppraisalDate in the CURRENT month is an
    // appraisal that already happened, so the entered rent already includes it
    // (20k stays 20k, not 20k + 5% = 21k). Next cycle bumps as usual.
    const isAnchorSeed =
      !!manualLastAppraisalDate &&
      !isBillablePastMonth(manualLastAppraisalDate); // ✅ NEW

    appraisal.history = [];
    if (seedDate) {
      const seedEntry = {
        appraisalDate: seedDate,
        type: appraisal.type,
        percentage: appraisal.percentage || 0,
        fixedAmount: Number(appraisal.fixedAmount || 0),
        frequency: Number(appraisal.frequency),
        customFrequencyMonths: Number(appraisal.customFrequencyMonths || 0),
        previousRent: netPayable,
        appraisalAmount: 0,
        newRent: netPayable,
        isAnchorEntry: isAnchorSeed,
        updatedBy: userName,
        updatedAt: nowIST(),
      };

      if (!isAnchorSeed) {
        // ✅ NEW — no lastAppraisalDate given, so nextAppraisalDate is a
        // real, due appraisal event. We apply the bump if it's current month or in the future.
        // ✅ NEW — also a past month whose bill is still to be generated
        if (monthKey(seedDate) >= currentMonth || isBillablePastMonth(seedDate)) {
          seedEntry.appraisalAmount = computeAppraisalAmount(
            seedEntry,
            netPayable,
          );
        } else {
          seedEntry.appraisalAmount = 0;
        }
        seedEntry.newRent = Math.floor(netPayable + seedEntry.appraisalAmount);
      }

      appraisal.history.push(seedEntry);

      appraisal.history = autoScheduleFutureAppraisalEntries(
        appraisal.history,
        userName,
      );

      // ✅ FIXED — Only backfill to agreement start date if NO appraisal dates
      // (neither last nor next) were provided in the request. If the user
      // provides a date during onboarding, we respect it as the definitive
      // starting point for history and don't backfill to 2024.
      if (!hasIncomingLastDate && !hasIncomingNextDate) {
        appraisal.history = backfillHistoricalAppraisalEntries(
          appraisal.history,
          agreement.startDate,
          userName,
        );
      }

      appraisal.history = cascadeHistory(
        appraisal.history,
        netPayable,
        netPayable,
        true,
        null,
        billableFromKey, // ✅ NEW — past months with bills still to come get their appraisal
      );

      const lastEntry = appraisal.history[appraisal.history.length - 1];
      if (lastEntry)
        appraisal.nextAppraisalDate = new Date(lastEntry.appraisalDate);
    }

    if (manualLastAppraisalDate) {
      appraisal.lastAppraisalDate = manualLastAppraisalDate;
    }
    mediaData.appraisal = appraisal;
    return mediaData;
  }

  // ── UPDATE flow ───────────────────────────────────────────────────────────
  const oldAppraisal = existingMedia.appraisal
    ? JSON.parse(JSON.stringify(existingMedia.appraisal))
    : {};

  const oldRent = Number(existingMedia?.rentalPayment?.totalRentalAmount ?? 0);

  let history = (
    Array.isArray(oldAppraisal.history) ? oldAppraisal.history : []
  )
    .filter((h) => h.appraisalDate)
    .map((h) => ({ ...h }))
    .sort((a, b) => new Date(a.appraisalDate) - new Date(b.appraisalDate));

  // ✅ Was this month's appraisal already added to the existing rent? Read it
  // from the OLD history (before this request modifies any entry), so a
  // manual rent edit afterwards doesn't get the same appraisal added again.
  const alreadyAppliedCurrentEntry = history.find(
    (h) =>
      monthKey(h.appraisalDate) === thisMonthKey() &&
      !h.isAnchorEntry &&
      Number(h.appraisalAmount || 0) > 0 &&
      Number(h.newRent || 0) === oldRent,
  );
  const appliedCurrentMonthAmount = alreadyAppliedCurrentEntry
    ? Number(alreadyAppliedCurrentEntry.appraisalAmount)
    : null;

  // ✅ FIXED — The seed baseline for recalculating history must be the
  // previousRent of the FIRST entry in history, not the current total rent.
  // Using the current rent (which already includes applied appraisals)
  // would cause the baseline to shift forward every time we save,
  // leading to "double bumps" where 10% is added on top of 10% repeatedly.
  const seedBaseRent =
    history.length > 0 ? Number(history[0].previousRent || 0) : netPayable;

  let isNewFutureEntry = false;

  const existingLastAppraisalDate = existingMedia.appraisal?.lastAppraisalDate
    ? toDateOnly(existingMedia.appraisal.lastAppraisalDate)
    : null;

  const incomingLastAppraisalDate = appraisal.lastAppraisalDate
    ? toDateOnly(appraisal.lastAppraisalDate)
    : null;

  const anchorDateChanged =
    incomingLastAppraisalDate &&
    (!existingLastAppraisalDate ||
      dayKey(incomingLastAppraisalDate) !== dayKey(existingLastAppraisalDate));

  const configChanged =
    Number(appraisal.frequency) !==
      Number(existingMedia.appraisal?.frequency) ||
    Number(appraisal.customFrequencyMonths || 0) !==
      Number(existingMedia.appraisal?.customFrequencyMonths || 0) ||
    Number(appraisal.type) !== Number(existingMedia.appraisal?.type) ||
    Number(appraisal.percentage || 0) !==
      Number(existingMedia.appraisal?.percentage || 0) ||
    Number(appraisal.fixedAmount || 0) !==
      Number(existingMedia.appraisal?.fixedAmount || 0);

  // Rows a revision of the appraisal AMOUNT must not touch: bills already approved and rows on CMD hold (pending approval).
  // Rows before the current month are never offered to a revision (existing rule). See utils/appraisalRevision.js.
  const revisionCtx = {
    currentMonthKey: thisMonthKey(),
    approvedMonths: appraisalRevision.approvedMonthKeys(existingMedia.rentalDue),
    held: Number(existingMedia.appraisal?.appraisalHold) === 1,
    holdDate: existingMedia.appraisal?.appraisalHoldDate || null,
  };
  let revisionEffectiveFrom = null; // first history row that took the revised amount rule (null: none did)

  const manualLastAppraisalDateUpdate =
    incomingLastAppraisalDate && anchorDateChanged
      ? incomingLastAppraisalDate
      : null;

  if (manualLastAppraisalDateUpdate) {
    const anchorMonth = monthKey(manualLastAppraisalDateUpdate);
    // ✅ PRESERVE existing history entries that occurred BEFORE the new anchor month
    // This ensures that 2024, 2025, etc. dates do not change when the user
    // updates the lastAppraisalDate to a later date like 2026-05-15.
    const preserved = history.filter(
      (h) => monthKey(h.appraisalDate) < anchorMonth,
    );

    const getLatestEffectiveRent = () => {
      if (netPayable > 0) return netPayable;
      const amountHistory =
        mediaData.rentalPayment?.rentalAmountHistory ||
        existingMedia?.rentalPayment?.rentalAmountHistory ||
        [];
      if (Array.isArray(amountHistory) && amountHistory.length > 0) {
        const valid = amountHistory.find((h) => Number(h.amount) > 0);
        if (valid) return Number(valid.amount);
      }
      return Number(existingMedia?.rentalPayment?.totalRentalAmount || 0);
    };

    const effectiveRent = getLatestEffectiveRent();

    // ✅ FIXED — double appraisal on re-save. If an appraisal from the anchor
    // month onwards (up to this month) is ALREADY applied to the existing rent
    // (e.g. rent 50k -> 52k this month), rebuilding from the current rent would
    // add the same 2k again (52k -> 54k). Rebuild from that entry's
    // previousRent (the rent before the bump) instead.
    //
    // This only applies when the form RE-SENDS a date that is already in the
    // history (stale form after the dates moved forward). When the user picks
    // a genuinely NEW date (e.g. 14.09 -> 18.09), it is a new appraisal: it is
    // added on top of the CURRENT rent (55k + 5k = 60k).
    const existingRent = Number(
      existingMedia?.rentalPayment?.totalRentalAmount ?? 0,
    );
    const anchorDateAlreadyInHistory = history.some(
      (h) => dayKey(h.appraisalDate) === dayKey(manualLastAppraisalDateUpdate),
    );
    const alreadyAppliedEntry = anchorDateAlreadyInHistory && history.find(
      (h) =>
        monthKey(h.appraisalDate) >= anchorMonth &&
        monthKey(h.appraisalDate) <= currentMonth &&
        !h.isAnchorEntry &&
        Number(h.appraisalAmount || 0) > 0 &&
        Number(h.newRent || 0) === existingRent,
    );

    // If rent was manually changed in this update, use the new manual rent as base for the new anchor.
    // Stale re-send of an existing date → the pre-appraisal rent (no double add).
    // New date → the current rent (new appraisal is added on top of it).
    // ✅ NEW — only the DAY changed inside the SAME month (e.g. 08.12 → 09.12):
    // it is the same appraisal, not a new one. Rebuild from that month's entry's
    // pre-appraisal rent, so the amount is not added again (21k → 22,050 → …).
    const sameMonthEntry =
      !rentActuallyChanged &&
      existingLastAppraisalDate &&
      monthKey(existingLastAppraisalDate) === anchorMonth
        ? history.find((h) => monthKey(h.appraisalDate) === anchorMonth)
        : null;
    const sameMonthBase = sameMonthEntry
      ? Number(sameMonthEntry.isAnchorEntry ? sameMonthEntry.newRent || 0 : sameMonthEntry.previousRent || 0)
      : 0;

    const newBaseRentForAnchor = rentActuallyChanged
      ? netPayable
      : sameMonthBase > 0
        ? sameMonthBase
      : alreadyAppliedEntry && Number(alreadyAppliedEntry.previousRent || 0) > 0
        ? Number(alreadyAppliedEntry.previousRent)
        : !anchorDateAlreadyInHistory && effectiveRent > 0
          ? effectiveRent
          : preserved.length > 0
            ? Number(preserved[preserved.length - 1].newRent || 0)
            : effectiveRent;

    console.log("[Appraisal Recalculation Trace]", {
      initialBaseRent: seedBaseRent,
      latestRentalHistoryAmount:
        mediaData.rentalPayment?.rentalAmountHistory?.[0]?.amount,
      latestManualRentAmount: netPayable,
      appraisalCurrentRent: oldAppraisal?.currentRent,
      appraisalPreviousRent: history[0]?.previousRent,
      lastAppraisalDate: manualLastAppraisalDateUpdate,
      nextAppraisalDate: appraisal.nextAppraisalDate,
      effectiveRentUsed: newBaseRentForAnchor,
    });

    const newSchedule = buildAppraisalScheduleFromAnchor({
      anchorDate: manualLastAppraisalDateUpdate,
      frequency: appraisal.frequency,
      customFrequencyMonths: appraisal.customFrequencyMonths,
      type: appraisal.type,
      percentage: appraisal.percentage,
      fixedAmount: appraisal.fixedAmount,
      baseRent: newBaseRentForAnchor,
      userName,
    });

    // ✅ NEW — same-month date change of an anchor (appraisal already in the
    // rent, e.g. first-time entry) → stays an anchor, no bump.
    if (sameMonthBase > 0 && sameMonthEntry.isAnchorEntry && newSchedule[0]) {
      newSchedule[0].previousRent = sameMonthBase;
      newSchedule[0].appraisalAmount = 0;
      newSchedule[0].newRent = sameMonthBase;
      newSchedule[0].isAnchorEntry = true;
    }

    history = [...preserved, ...newSchedule];
    if (configChanged && newSchedule.length) revisionEffectiveFrom = newSchedule[0].appraisalDate;
  } else {
    // ✅ Update future entries with new appraisal config parameters if configuration changed
    if (configChanged) {
      // ✅ The CURRENT month's open appraisal also takes the new config, so changing the amount (e.g. 2k -> 3k) REPLACES this
      // cycle's amount on the same base (51k + 3k = 54k) instead of stacking it on the next cycle (existing rule). Rows whose bill
      // is approved, and rows on hold (pending approval), keep their stored amounts — never recomputed by a revision.
      const { affected } = appraisalRevision.applyConfigToHistory(history, appraisal, revisionCtx, {
        userName,
        now: nowIST(),
      });
      if (affected.length) {
        revisionEffectiveFrom = affected
          .map((e) => e.appraisalDate)
          .sort((x, y) => new Date(x) - new Date(y))[0];
      }
    }

    if (nextDate) {
    const nextDay = dayKey(nextDate);
    const existingIdx = history.findIndex(
      (h) => dayKey(h.appraisalDate) === nextDay,
    );

    let appliedEntry = null;

    if (existingIdx !== -1 && appraisalRevision.isEntryFrozen(history[existingIdx], revisionCtx)) {
      // approved / held row: kept exactly as stored
      appliedEntry = history[existingIdx];
    } else if (existingIdx !== -1) {
      const previousFrequency = Number(history[existingIdx].frequency);
      const previousCustomMonths = Number(
        history[existingIdx].customFrequencyMonths || 0,
      );

      history[existingIdx] = {
        ...history[existingIdx],
        type: appraisal.type,
        percentage: appraisal.percentage || 0,
        fixedAmount: Number(appraisal.fixedAmount || 0),
        frequency: Number(appraisal.frequency),
        customFrequencyMonths: Number(appraisal.customFrequencyMonths || 0),
        updatedBy: userName,
        updatedAt: nowIST(),
      };

      const e = history[existingIdx];
      const currentMonth = thisMonthKey();
      const isCurrentOrFutureMonth = monthKey(e.appraisalDate) >= currentMonth;

      if (rentActuallyChanged && isCurrentOrFutureMonth) {
        e.previousRent = netPayable;
      }

      // ✅ skip bump computation if this entry is an anchor checkpoint
      if (!e.isAnchorEntry) {
        // ✅ Only bump if it's current or future month
        if (isCurrentOrFutureMonth) {
          e.appraisalAmount = computeAppraisalAmount(e, e.previousRent);
        } else {
          e.appraisalAmount = 0;
        }
        e.newRent = Math.floor(e.previousRent + e.appraisalAmount);
      } else {
        e.appraisalAmount = 0;
        e.newRent = e.previousRent;
      }

      const frequencyChanged =
        e.frequency !== previousFrequency ||
        (e.frequency === 4 && e.customFrequencyMonths !== previousCustomMonths);

      if (frequencyChanged) {
        history = history.slice(0, existingIdx + 1);
      } else {
        let prev = e.newRent;
        for (let i = existingIdx + 1; i < history.length; i++) {
          if (monthKey(history[i].appraisalDate) >= currentMonth) {
            history[i].previousRent = prev;
            history[i].appraisalAmount = computeAppraisalAmount(
              history[i],
              prev,
            );
            history[i].newRent = Math.floor(prev + history[i].appraisalAmount);
            prev = history[i].newRent;
          }
        }
      }

      appliedEntry = e;
    } else {
      if (history.length > 0) {
        let latestIdx = 0;
        for (let i = 1; i < history.length; i++) {
          if (
            new Date(history[i].appraisalDate) >
            new Date(history[latestIdx].appraisalDate)
          ) {
            latestIdx = i;
          }
        }

        const movedEntry = history[latestIdx];
        movedEntry.appraisalDate = nextDate;
        movedEntry.type = appraisal.type;
        movedEntry.percentage = appraisal.percentage || 0;
        movedEntry.fixedAmount = Number(appraisal.fixedAmount || 0);
        movedEntry.frequency = Number(appraisal.frequency);
        movedEntry.customFrequencyMonths = Number(
          appraisal.customFrequencyMonths || 0,
        );
        movedEntry.isAnchorEntry = false; // ✅ moved entry is a real appraisal event
        movedEntry.updatedBy = userName;
        movedEntry.updatedAt = nowIST();

        if (monthKey(nextDate) >= currentMonth) isNewFutureEntry = true;

        history.sort(
          (a, b) => new Date(a.appraisalDate) - new Date(b.appraisalDate),
        );

        appliedEntry = history.find((h) => monthKey(h.appraisalDate) === monthKey(nextDate));
      } else {
        // ✅ no existing history at all — nextDate is the first, real
        // appraisal event (no anchor exists), so compute the bump directly
        history.push({
          appraisalDate: nextDate,
          type: appraisal.type,
          percentage: appraisal.percentage || 0,
          fixedAmount: Number(appraisal.fixedAmount || 0),
          frequency: Number(appraisal.frequency),
          customFrequencyMonths: Number(appraisal.customFrequencyMonths || 0),
          previousRent: seedBaseRent,
          appraisalAmount: 0,
          newRent: 0,
          isAnchorEntry: false,
          updatedBy: userName,
          updatedAt: nowIST(),
        });

        appliedEntry = history[0];
      }
    }

    if (appliedEntry && monthKey(appliedEntry.appraisalDate) <= currentMonth) {
      const hasLaterEntry = history.some(
        (h) => monthKey(h.appraisalDate) > monthKey(appliedEntry.appraisalDate),
      );

      if (!hasLaterEntry) {
        history = autoScheduleFutureAppraisalEntries(history, userName);
      }
    }
    }
  }

  // ✅ Only backfill if NO anchor date exists (neither incoming nor existing).
  // If the user has established an anchor (e.g. 2025), we respect it as the
  // official start of the appraisal schedule and don't backfill to 2024.
  const effectiveAnchorDate =
    incomingLastAppraisalDate || existingLastAppraisalDate;

  if (!effectiveAnchorDate) {
    history = backfillHistoricalAppraisalEntries(
      history,
      agreement.startDate,
      userName,
    );
  }

  // ✅ Use centralized cascade logic to ensure all rents are correct
  // and past appraisal amounts are forced to 0.
  appraisal.history = cascadeHistory(
    history,
    seedBaseRent,
    netPayable,
    rentActuallyChanged,
    appliedCurrentMonthAmount,
  );

  // transient hand-over to recordAppraisalRevision (never persisted)
  appraisal._revisionMeta = { effectiveFrom: revisionEffectiveFrom };

  // Set the frequency metadata based on the current/first entry
  const currentEntryForMeta = history
    .filter((h) => monthKey(h.appraisalDate) <= currentMonth)
    .sort((a, b) => new Date(b.appraisalDate) - new Date(a.appraisalDate))[0];

  if (currentEntryForMeta) {
    appraisal.frequency = currentEntryForMeta.frequency;
    appraisal.customFrequencyMonths =
      currentEntryForMeta.customFrequencyMonths || 0;
  } else if (history.length > 0) {
    const firstEntry = history[0];
    appraisal.frequency = firstEntry.frequency;
    appraisal.customFrequencyMonths = firstEntry.customFrequencyMonths || 0;
  }

  return mediaData;
};

// Update flow only. revisionHistory is append-only and always comes from the STORED document (a client-sent copy is ignored, so
// a save can neither drop nor forge audit rows). A new row is added when the appraisal AMOUNT rule (type / percentage / fixed
// amount) changed on a site whose appraisal stays applicable. A revision is an audit event, not an appraisal transaction.
const recordAppraisalRevision = (mediaData, existingMedia, userName) => {
  const next = mediaData?.appraisal;
  if (!next) return;
  const meta = next._revisionMeta || {};
  const reason = next.revisionReason;
  delete next._revisionMeta;
  delete next.revisionReason;

  const stored = Array.isArray(existingMedia?.appraisal?.revisionHistory)
    ? existingMedia.appraisal.revisionHistory.map((r) => (typeof r?.toObject === "function" ? r.toObject() : { ...r }))
    : [];
  next.revisionHistory = stored;

  const previous = existingMedia?.appraisal;
  // first-time setup (or a hold being released) is not a revision: only applicable → applicable changes of the amount rule
  if (!previous || Number(previous.applicable) !== 1 || Number(next.applicable) !== 1) return;
  const revision = appraisalRevision.buildRevision({
    previous,
    next,
    baseRent: Number(existingMedia?.rentalPayment?.totalRentalAmount ?? 0),
    changedBy: userName,
    changedAt: nowIST(),
    reason,
    effectiveFrom: meta.effectiveFrom || null,
  });
  if (revision) next.revisionHistory = [...stored, revision];
};

const recomputeAppraisalSummary = (appraisal, fallbackBaseRent = 0) => {
  if (!appraisal) return appraisal;
  if (Number(appraisal.applicable) !== 1) {
    appraisal.currentRent = Number(fallbackBaseRent || 0);
    appraisal.appraisalAmount = 0;
    appraisal.totalAppraisalAmount = Number(fallbackBaseRent || 0);

    return appraisal;
  }
  const currentMonth = thisMonthKey();

  if (!Array.isArray(appraisal.history) || !appraisal.history.length) {
    const pendingDate = appraisal.nextAppraisalDate
      ? toDateOnly(appraisal.nextAppraisalDate)
      : null;

    appraisal.lastAppraisalDate =
      pendingDate && monthKey(pendingDate) <= currentMonth ? pendingDate : null;

    return appraisal;
  }

  const sorted = appraisal.history
    .filter((h) => h.appraisalDate)
    .map((h) => ({ ...h, monthKey: monthKey(h.appraisalDate) }))
    .sort((a, b) => a.monthKey - b.monthKey);

  if (!sorted.length) {
    const pendingDate = appraisal.nextAppraisalDate
      ? toDateOnly(appraisal.nextAppraisalDate)
      : null;

    appraisal.lastAppraisalDate =
      pendingDate && monthKey(pendingDate) <= currentMonth ? pendingDate : null;

    return appraisal;
  }

  const baseRent = Number(sorted[0].previousRent ?? fallbackBaseRent ?? 0);

  const dueEntries = sorted.filter((h) => h.monthKey <= currentMonth);
  const futureEntries = sorted.filter((h) => h.monthKey > currentMonth);

  appraisal.lastAppraisalDate =
    dueEntries.length > 0
      ? new Date(dueEntries[dueEntries.length - 1].appraisalDate)
      : null;

  const currentEntry =
    dueEntries.length > 0 ? dueEntries[dueEntries.length - 1] : null;

  appraisal.currentRent = currentEntry
    ? Number(currentEntry.newRent || currentEntry.previousRent || baseRent)
    : baseRent;

  const nextEntry = futureEntries.length > 0 ? futureEntries[0] : null;

  appraisal.nextAppraisalDate = nextEntry
    ? new Date(nextEntry.appraisalDate)
    : null;

  // ✅ FIXED — type/percentage/fixedAmount still show the UPCOMING
  // schedule's config (nextEntry preferred, falls back to
  // currentEntry) — this is just display metadata about the
  // appraisal rule, not the amount itself.
  const configEntry = nextEntry || currentEntry;
  if (configEntry) {
    appraisal.type = configEntry.type;
    appraisal.percentage = configEntry.percentage || 0;
    appraisal.fixedAmount = configEntry.fixedAmount || 0;
  }

  // ✅ FIXED — appraisalAmount/totalAppraisalAmount now ALWAYS come
  // from currentEntry (the currently ACTIVE/applied appraisal), never
  // from nextEntry. This is what was wrong before — a future entry's
  // amount (e.g. August's 54000) was leaking into the CURRENT display
  // even though that bump hasn't happened yet.
  if (currentEntry) {
    appraisal.appraisalAmount = Number(currentEntry.appraisalAmount || 0);
    appraisal.totalAppraisalAmount = Math.floor(
      Number(currentEntry.newRent || appraisal.currentRent || 0),
    );
  } else {
    appraisal.appraisalAmount = 0;
    appraisal.totalAppraisalAmount = Math.floor(
      Number(appraisal.currentRent || 0),
    );
  }

  return appraisal;
};

const getFrequencyMonths = (frequency, customMonths) => {
  // const EXTRA_BUFFER_MONTHS = 1; // every frequency gets +1 month added

  if (Number(frequency) === 4) {
    return Number(customMonths || 0) || 1;
    //  + EXTRA_BUFFER_MONTHS;
  }
  return (
    APPRAISAL_FREQUENCY_MONTHS_MAP[Number(frequency)] || 12
    // + EXTRA_BUFFER_MONTHS
  );
};
const autoScheduleFutureAppraisalEntries = (history, userName) => {
  if (!Array.isArray(history) || !history.length) return history;

  const currentMonth = thisMonthKey();
  let safety = 0;

  while (safety < 60) {
    safety++;

    const sorted = [...history].sort(
      (a, b) => new Date(a.appraisalDate) - new Date(b.appraisalDate),
    );
    const lastEntry = sorted[sorted.length - 1];

    if (monthKey(lastEntry.appraisalDate) > currentMonth) break; // already future month — stop

    const monthsToAdd = getFrequencyMonths(
      lastEntry.frequency,
      lastEntry.customFrequencyMonths,
    );

    const nextDate = new Date(lastEntry.appraisalDate);
    nextDate.setMonth(nextDate.getMonth() + monthsToAdd);
    const nextDateOnly = toDateOnly(nextDate);

    const autoEntry = {
      appraisalDate: nextDateOnly,
      type: lastEntry.type,
      percentage: lastEntry.percentage || 0,
      fixedAmount: lastEntry.fixedAmount || 0,
      frequency: lastEntry.frequency,
      customFrequencyMonths: lastEntry.customFrequencyMonths || 0,
      previousRent: lastEntry.newRent || 0,
      appraisalAmount: 0,
      newRent: 0,
      updatedBy: userName,
      updatedAt: nowIST(),
    };

    if (monthKey(nextDateOnly) >= currentMonth) {
      autoEntry.appraisalAmount = computeAppraisalAmount(
        autoEntry,
        autoEntry.previousRent,
      );
    } else {
      autoEntry.appraisalAmount = 0;
    }
    autoEntry.newRent = Math.floor(
      autoEntry.previousRent + autoEntry.appraisalAmount,
    );

    history.push(autoEntry);
  }

  history.sort((a, b) => new Date(a.appraisalDate) - new Date(b.appraisalDate));
  return history;
};
const buildNextAppraisalEntry = (appliedEntry, userName) => {
  const monthsToAdd = getFrequencyMonths(
    appliedEntry.frequency,
    appliedEntry.customFrequencyMonths,
  );

  const nextDate = new Date(appliedEntry.appraisalDate);
  nextDate.setMonth(nextDate.getMonth() + monthsToAdd);
  const nextDateOnly = toDateOnly(nextDate);

  const nextEntry = {
    appraisalDate: nextDateOnly,
    type: appliedEntry.type,
    percentage: appliedEntry.percentage || 0,
    fixedAmount: appliedEntry.fixedAmount || 0,
    frequency: appliedEntry.frequency,
    customFrequencyMonths: appliedEntry.customFrequencyMonths || 0,
    previousRent: appliedEntry.newRent || 0,
    appraisalAmount: 0,
    newRent: 0,
    updatedBy: userName,
    updatedAt: nowIST(),
  };

  nextEntry.appraisalAmount = computeAppraisalAmount(
    nextEntry,
    nextEntry.previousRent,
  );
  nextEntry.newRent = Math.floor(
    nextEntry.previousRent + nextEntry.appraisalAmount,
  );

  return nextEntry;
};
// ✅ NEW — REVERT rent (and every landOwner's share) back to the
// pre-appraisal base amount the instant appraisal.applicable flips
// from 1 -> 0 in THIS request. Without this, turning appraisal off
// left totalRentalAmount — and every landOwner's shareAmount — stuck
// at the last applied appraisal bump forever, since nothing else in
// this file undoes an appraisal once applied; applyAppraisalRentIfDuent
// only ever pushes rent UP when applicable === 1, it never runs (and
// never reverts anything) once applicable === 0.
const revertAppraisalRentIfTurnedOff = (mediaData, existingMedia) => {
  if (!existingMedia) return false;

  const wasApplicable = Number(existingMedia.appraisal?.applicable) === 1;
  const isNowApplicable = Number(mediaData.appraisal?.applicable) === 1;
  const wasHeld = Number(existingMedia.appraisal?.appraisalHold) === 1;
  const isNowHeld = Number(mediaData.appraisal?.appraisalHold) === 1;

  const wasEffectivelyActive = wasApplicable && !wasHeld;
  const isNowEffectivelyActive = isNowApplicable && !isNowHeld;
  // Only fires on the exact 1 -> 0 transition, in THIS request.
  if (!wasApplicable || isNowApplicable) return false;

  const history = Array.isArray(existingMedia.appraisal?.history)
    ? existingMedia.appraisal.history
    : [];

  const currentMonth = thisMonthKey();

  // Same "currently active entry" lookup applyAppraisalRentIfDuent uses —
  // the latest entry whose month has actually arrived.
  const dueEntries = history
    .filter((h) => h.appraisalDate && monthKey(h.appraisalDate) <= currentMonth)
    .sort((a, b) => new Date(b.appraisalDate) - new Date(a.appraisalDate));

  // previousRent on that entry IS the base rent from before this
  // appraisal bump was applied — exactly what we revert back to.
  const baseRent =
    dueEntries.length > 0
      ? Number(dueEntries[0].previousRent || 0)
      : Number(
          history[0]?.previousRent ??
            existingMedia.rentalPayment?.totalRentalAmount ??
            0,
        );

  if (!baseRent) return false;

  if (!mediaData.rentalPayment) mediaData.rentalPayment = {};
  mediaData.rentalPayment.totalRentalAmount = baseRent;

  return true;
};
// This is for Appraisal Amout based TotalRentalAmount Calculation
const applyAppraisalRentIfDuent = (
  mediaData,
  existingMedia,
  userName,
  rentActuallyChanged,
) => {
  const appraisal = mediaData.appraisal;
  if (!appraisal || Number(appraisal.applicable) !== 1) return false;

  if (Number(appraisal.appraisalHold) === 1) return false;
  if (!Array.isArray(appraisal.history) || !appraisal.history.length)
    return false;

  const currentMonth = thisMonthKey();

  // Latest entry whose month has actually arrived (current or past month).
  const dueEntries = appraisal.history
    .filter((h) => h.appraisalDate && monthKey(h.appraisalDate) <= currentMonth)
    .sort((a, b) => new Date(b.appraisalDate) - new Date(a.appraisalDate));

  if (!dueEntries.length) return false;

  const latestDueEntry = dueEntries[0];

  // If rent was manually changed in this request, do not let a PAST appraisal
  // overwrite it. A CURRENT-month appraisal is still added on top of the new
  // manual rent (cascadeHistory already set newRent = manualRent + appraisalAmount).
  // ✅ NEW — on CREATE, a past-month appraisal whose bills are still to be
  // generated (after lastBillPaidDate) IS applied to the rent (e.g. 50k → 52k)
  const billableFromKey = !existingMedia ? billableFromMonthKey(mediaData.rentalPayment) : null;
  const isBillablePast =
    billableFromKey !== null &&
    !latestDueEntry.isAnchorEntry &&
    Number(latestDueEntry.appraisalAmount || 0) > 0 &&
    monthKey(latestDueEntry.appraisalDate) >= billableFromKey;
  if (
    rentActuallyChanged &&
    monthKey(latestDueEntry.appraisalDate) !== currentMonth &&
    !isBillablePast
  )
    return false;
  const appraisedRent = Number(latestDueEntry.newRent || 0);
  if (!appraisedRent) return false;

  const currentTotalRentalAmount = Number(
    mediaData.rentalPayment?.totalRentalAmount ??
      existingMedia?.rentalPayment?.totalRentalAmount ??
      0,
  );

  // Already applied (or already matches) — nothing to do this time.
  if (appraisedRent === currentTotalRentalAmount) return false;

  if (!mediaData.rentalPayment) mediaData.rentalPayment = {};
  mediaData.rentalPayment.totalRentalAmount = appraisedRent;
  const landOwnersForScale = Array.isArray(mediaData.landOwners)
    ? mediaData.landOwners
    : existingMedia?.landOwners
      ? JSON.parse(JSON.stringify(existingMedia.landOwners))
      : [];

  if (currentTotalRentalAmount > 0) {
    scaleLandOwnersForRentChange(
      landOwnersForScale,
      currentTotalRentalAmount,
      appraisedRent,
    );
    mediaData.landOwners = landOwnersForScale;
  }
  // Track this exactly like a manual rent change, in the SAME history array.
  let history = Array.isArray(mediaData.rentalPayment.rentalAmountHistory)
    ? mediaData.rentalPayment.rentalAmountHistory
    : existingMedia
      ? (existingMedia.rentalPayment?.rentalAmountHistory || []).map((h) =>
          h.toObject ? h.toObject() : { ...h },
        )
      : [];

  history.push({
    amount: appraisedRent,
    updatedBy: `${userName} (Appraisal applied - ${dateString(latestDueEntry.appraisalDate)})`,
    updatedAt: nowIST(),
  });

  history.sort((a, b) => b.updatedAt - a.updatedAt);
  mediaData.rentalPayment.rentalAmountHistory = history;
  return true;
};
const applyOwnerApprovalBillingShift = (mediaData, media, userName) => {
  const isOwnerApprovalNow =
    mediaData.rentalStatus !== undefined &&
    Number(mediaData.rentalStatus) === 3 &&
    Number(media.rentalStatus) !== 3;

  if (!isOwnerApprovalNow) return false;

  const existingNextBillingDate = media.rentalPayment?.nextBillingDate;
  if (!existingNextBillingDate) return false;

  const paymentFrequency = Number(
    mediaData.rentalPayment?.paymentFrequency ??
      media.rentalPayment?.paymentFrequency ??
      1,
  );
  const customPaymentFrequency = Number(
    mediaData.rentalPayment?.customPaymentFrequency ??
      media.rentalPayment?.customPaymentFrequency ??
      0,
  );

  if (!mediaData.rentalPayment) mediaData.rentalPayment = {};

  const frequencyMap = { 1: 1, 2: 3, 3: 6, 4: 12, 5: 24 };
  const monthsToAdd =
    paymentFrequency === 6
      ? customPaymentFrequency || 1
      : frequencyMap[paymentFrequency] || 1;

  // The cycle that was just approved becomes the new "last paid" date.
  const newLastBillPaidDate = toDateOnly(existingNextBillingDate);

  // Roll forward one cycle from there.
  const nextDate = new Date(newLastBillPaidDate);
  nextDate.setMonth(nextDate.getMonth() + monthsToAdd);
  const newNextBillingDate = toDateOnly(nextDate);

  // ✅ NEW: store the previous cycle start
  mediaData.rentalPayment.previousBillGenerateDate = media.rentalPayment.lastBillPaidDate;
  mediaData.rentalPayment.lastBillPaidDate = newLastBillPaidDate;
  mediaData.rentalPayment.nextBillingDate = newNextBillingDate;

  return true;
};
const handleAgreementHistory = (mediaData, existingMedia, userName) => {
  if (!mediaData.agreement) return;

  const incoming = mediaData.agreement;
  const existing = existingMedia?.agreement;

  const isNew = !existingMedia;

  // Sync totalRentalAmount between top-level rentalPayment and agreement.rentalPayment
  const incomingRentAmt = Number(
    incoming.rentalPayment?.totalRentalAmount ??
      mediaData.rentalPayment?.totalRentalAmount ??
      existing?.rentalPayment?.totalRentalAmount ??
      0,
  );

  if (!incoming.rentalPayment) incoming.rentalPayment = {};
  incoming.rentalPayment.totalRentalAmount = incomingRentAmt;

  if (mediaData.rentalPayment) {
    mediaData.rentalPayment.totalRentalAmount = incomingRentAmt;
  }

  const existingRentAmt = Number(
    existing?.rentalPayment?.totalRentalAmount ?? 0,
  );
  const agreementRentChanged = isNew || incomingRentAmt !== existingRentAmt;

  // Step 4: stamp updatedAt/updatedBy on agreement.rentalPayment when amount changes.
  if (agreementRentChanged) {
    incoming.rentalPayment.updatedBy = userName;
    incoming.rentalPayment.updatedAt = nowIST();
  } else if (existing?.rentalPayment?.updatedAt) {
    // Carry forward the existing stamp if nothing changed.
    incoming.rentalPayment.updatedBy =
      incoming.rentalPayment.updatedBy ?? existing.rentalPayment.updatedBy;
    incoming.rentalPayment.updatedAt =
      incoming.rentalPayment.updatedAt ?? existing.rentalPayment.updatedAt;
  }

  // Decide whether to push or update an agreement history snapshot.
  const startChanged =
    isNew ||
    !existing?.startDate ||
    dayKey(incoming.startDate) !== dayKey(existing.startDate);
  const endChanged =
    isNew ||
    !existing?.endDate ||
    dayKey(incoming.endDate) !== dayKey(existing.endDate);

  // Get existing agreementHistory array
  let existingHistory = (
    mediaData.agreementHistory ||
    existingMedia?.agreementHistory ||
    []
  ).map((h) => (h.toObject ? h.toObject() : { ...h }));

  // Find if an entry in agreementHistory matches the incoming agreement dates
  let matchingIdx = -1;
  if (incoming.startDate && incoming.endDate) {
    matchingIdx = existingHistory.findIndex(
      (h) =>
        h.startDate &&
        h.endDate &&
        dayKey(h.startDate) === dayKey(incoming.startDate) &&
        dayKey(h.endDate) === dayKey(incoming.endDate),
    );
  }

  if (matchingIdx !== -1) {
    // Update the existing agreementHistory entry with new rent amount and details
    existingHistory[matchingIdx] = {
      ...existingHistory[matchingIdx],
      startDate: incoming.startDate,
      endDate: incoming.endDate,
      reminderBeforeExpiry:
        incoming.reminderBeforeExpiry ??
        existingHistory[matchingIdx].reminderBeforeExpiry,
      advanceRent:
        incoming.advanceRent ?? existingHistory[matchingIdx].advanceRent ?? 0,
      status: incoming.status ?? existingHistory[matchingIdx].status ?? 1,
      agreementPDF:
        incoming.agreementPDF ?? existingHistory[matchingIdx].agreementPDF,
      reason: incoming.reason ?? existingHistory[matchingIdx].reason,
      agreementStatus: incoming.agreementStatus ?? existingHistory[matchingIdx].agreementStatus, // ✅ NEW
      rentalPayment: {
        totalRentalAmount: incomingRentAmt,
        paymentFrequency: incoming.rentalPayment?.paymentFrequency ?? 1,
        customPaymentFrequency:
          Number(incoming.rentalPayment?.paymentFrequency) === 6
            ? (incoming.rentalPayment?.customPaymentFrequency ?? null)
            : null,
        updatedBy: incoming.rentalPayment?.updatedBy ?? userName,
        updatedAt: incoming.rentalPayment?.updatedAt ?? nowIST(),
      },
      updatedBy: userName,
      uploadedAt: nowIST(),
    };
  } else if (isNew || startChanged || endChanged || agreementRentChanged) {
    // Push new snapshot if no matching entry exists and something changed
    const snapshot = {
      startDate: incoming.startDate,
      endDate: incoming.endDate,
      reminderBeforeExpiry: incoming.reminderBeforeExpiry,
      advanceRent: incoming.advanceRent ?? 0,
      status: incoming.status ?? 1,
      agreementPDF: incoming.agreementPDF,
      reason: incoming.reason,
      agreementStatus: incoming.agreementStatus, // ✅ NEW — 1=Original 2=Draft
      rentalPayment: {
        totalRentalAmount: incomingRentAmt,
        paymentFrequency: incoming.rentalPayment?.paymentFrequency ?? 1,
        customPaymentFrequency:
          Number(incoming.rentalPayment?.paymentFrequency) === 6
            ? (incoming.rentalPayment?.customPaymentFrequency ?? null)
            : null,
        updatedBy: incoming.rentalPayment?.updatedBy ?? userName,
        updatedAt: incoming.rentalPayment?.updatedAt ?? nowIST(),
      },
      updatedBy: userName,
      uploadedAt: nowIST(),
    };
    existingHistory.push(snapshot);
  }

  mediaData.agreementHistory = existingHistory;
};

const computeAgreementStatus = (startDate, endDate, reminderDays) => {
  if (!startDate || !endDate) return 1;
  const daysUntilExpiry = Math.floor(
    (dayKey(endDate) - todayKey()) / (1000 * 60 * 60 * 24),
  );
  if (daysUntilExpiry < 0) return 3;
  if (daysUntilExpiry <= reminderDays) return 2;
  return 1;
};
// This is for rental GST & Landowner Based GST Applicable New Flag Added Function
const detectInitialGstApplicableFlag = (mediaData) => {
  const rentalGstApplicable =
    Number(mediaData.rentalPayment?.gstApplicable) === 1;

  const anyOwnerGstApplicable = Array.isArray(mediaData.landOwners)
    ? mediaData.landOwners.some((o) => Number(o.gstApplicable) === 1)
    : false;

  return rentalGstApplicable || anyOwnerGstApplicable ? 2 : 0;
};
// This is for Media Onboarding Save
// ✅ NEW — appraisal switched back ON in media onboarding while CMD-held:
// every held bill of the site is marked released (hold 0, who / when / why)
// and its own amounts go back to what they were before the hold. The site
// rent is re-applied by the normal appraisal logic of the same save.
// Direct $set per bill — runs after the save. Never throws.
async function releaseAppraisalHoldsAfterReapply(mediaId, userName) {
  try {
    const fresh = await MediaOnboarding.findById(mediaId).select("rentalDue").lean();
    const heldBills = (fresh?.rentalDue || []).filter((e) => Number(e.appraisalHold?.hold) === 1);
    for (const bill of heldBills) {
      const h = bill.appraisalHold || {};
      const releasedAt = nowIST();
      // ✅ NEW — this automatic release is added to the hold / release list
      // lazy require: avoids a circular import
      const { buildAppraisalHoldHistory } = require("./AppraisalHoldController");
      const history = buildAppraisalHoldHistory(h);
      history.push({ action: "release", reason: "Appraisal re-applied from media onboarding", by: userName || "", byUserId: null, at: releasedAt });
      const $set = {
        "rentalDue.$[e].appraisalHold.hold": 0,
        "rentalDue.$[e].appraisalHold.releasedBy": userName || "",
        "rentalDue.$[e].appraisalHold.releasedAt": releasedAt,
        "rentalDue.$[e].appraisalHold.releaseReason": "Appraisal re-applied from media onboarding",
        "rentalDue.$[e].appraisalHold.history": history,
      };
      const before = h.siteReduced ? h.amountsSnapshot?.before?.entry : null;
      const after = h.siteReduced ? h.amountsSnapshot?.after?.entry : null;
      Object.keys(before || {}).forEach((k) => {
        // only a value still at the held amount goes back
        if (Number(bill[k]) === Number(after?.[k])) $set[`rentalDue.$[e].${k}`] = Number(before[k]);
      });
      await MediaOnboarding.updateOne({ _id: mediaId }, { $set }, { arrayFilters: [{ "e._id": bill._id }], timestamps: false });
    }
  } catch (err) {
    console.error("[appraisalHold] release after re-apply failed:", err.message);
  }
}

const mediaOnboarding = async (req, res) => {
  try {
    const { id } = req.body;
    const mediaData = req.body;
    const userName = req.user?.userName || "Admin";
Object.keys(mediaData).forEach((key) => {
  const match = key.match(/^mediaDetails\[(\d+)\]siteBillMode$/);
  if (match) {
    const index = parseInt(match[1]);
    if (!mediaData.mediaDetails) mediaData.mediaDetails = [];
    if (typeof mediaData.mediaDetails === "string") {
      try {
        mediaData.mediaDetails = JSON.parse(mediaData.mediaDetails);
      } catch {
        mediaData.mediaDetails = [];
      }
    }
    if (Array.isArray(mediaData.mediaDetails)) {
      if (!mediaData.mediaDetails[index]) mediaData.mediaDetails[index] = {};
      mediaData.mediaDetails[index].siteBillMode = mediaData[key];
    }
  }
});
// ✅ NEW — form-data "mediaDetails[i]authorityType" / "mediaDetails[i][authorityType]" (same as siteBillMode above)
Object.keys(mediaData).forEach((key) => {
  const match = key.match(/^mediaDetails[(d+)][?authorityType]?$/);
  if (!match) return;
  const index = parseInt(match[1]);
  if (!mediaData.mediaDetails) mediaData.mediaDetails = [];
  if (typeof mediaData.mediaDetails === "string") {
    try {
      mediaData.mediaDetails = JSON.parse(mediaData.mediaDetails);
    } catch {
      mediaData.mediaDetails = [];
    }
  }
  if (Array.isArray(mediaData.mediaDetails)) {
    if (!mediaData.mediaDetails[index]) mediaData.mediaDetails[index] = {};
    mediaData.mediaDetails[index].authorityType = mediaData[key];
  }
});
    const jsonFields = [
      "mediaDetails",
      "landOwners",
      "rentalPayment",
      "agreement",
      "agreementHistory",
      "appraisal",
      "gstOutstandingHistory",
    ];
    jsonFields.forEach((field) => {
      if (mediaData[field] && typeof mediaData[field] === "string") {
        try {
          mediaData[field] = JSON.parse(mediaData[field]);
        } catch {
          /* leave as-is */
        }
      }
    });
if (
  mediaData.rentalPayment &&
  typeof mediaData.rentalPayment.gstOutstandingHistory === "string"
) {
  try {
    mediaData.rentalPayment.gstOutstandingHistory = JSON.parse(
      mediaData.rentalPayment.gstOutstandingHistory,
    );
  } catch {
    mediaData.rentalPayment.gstOutstandingHistory = [];
  }
}
if (Array.isArray(mediaData.rentalPayment?.gstOutstandingHistory)) {
  mediaData.rentalPayment.gstOutstandingHistory =
    mediaData.rentalPayment.gstOutstandingHistory.map((item) => ({
      ...item,
      gstOutStandingAmount: Number(item?.gstOutStandingAmount || 0),
    }));
}
    if (mediaData.rentalPayment) {
      if (mediaData.rentalPayment.totalRentalAmount !== undefined)
        mediaData.rentalPayment.totalRentalAmount = Number(
          mediaData.rentalPayment.totalRentalAmount,
        );
      if (mediaData.rentalPayment.paymentFrequency)
        mediaData.rentalPayment.paymentFrequency = Number(
          mediaData.rentalPayment.paymentFrequency,
        );
      if (mediaData.rentalPayment.customPaymentFrequency !== undefined)
        mediaData.rentalPayment.customPaymentFrequency = Number(
          mediaData.rentalPayment.customPaymentFrequency,
        );
      // if (mediaData.rentalPayment.tdsApplicable !== undefined)
      //   mediaData.rentalPayment.tdsApplicable = Number(
      //     mediaData.rentalPayment.tdsApplicable,
      //   );
      if (mediaData.rentalPayment.gstApplicable !== undefined)
        mediaData.rentalPayment.gstApplicable = Number(
          mediaData.rentalPayment.gstApplicable,
        );
          if (mediaData.rentalPayment.outStantStatus !== undefined)
    mediaData.rentalPayment.outStantStatus = Number(
      mediaData.rentalPayment.outStantStatus,
    );
    }

    const getFileByFieldName = (fieldName) => {
      if (!req.files) return null;
      const file = req.files.find((f) => f.fieldname === fieldName);
      return file || null;
    };
    // req.files is now a flat array of { fieldname, ... }
    const files = req.files || [];

    // matches "landOwners[3][bankPassbook]" -> index "3"
    const parseLandOwnerFile = (fieldname) => {
      const match = fieldname.match(
        /^landOwners\[(\d+)\]\[(bankPassbook|cancelCheckLeaf|panCardImage|aadharCardImage|pancardImage|AAdharCardImage|cancelcheck leaf)\]$/,
      );
      return match ? { index: Number(match[1]), key: match[2] } : null;
    };

    const findOtherFile = (fieldName) =>
      files.find((f) => f.fieldname === fieldName);
    const OWNER_FILE_FIELDS = [
      "bankPassbook",
      "cancelCheckLeaf",
      "panCardImage",
      "aadharCardImage",
    ];
    const FILE_OBJECT_FIELDS = [
      "frontView",
      "previousLedger",
      // "sideView",
      // "locationView",
      "additionalImages",
    ];
    if (mediaData.landOwners && Array.isArray(mediaData.landOwners)) {
      const hasValue = (v) => v !== undefined && v !== null && v !== "";
      const ownerFileMap = {};
      files.forEach((f) => {
        const parsed = parseLandOwnerFile(f.fieldname);
        if (parsed) {
          ownerFileMap[parsed.index] = ownerFileMap[parsed.index] || {};
          ownerFileMap[parsed.index][parsed.key] = f;
        }
      });
       const resolveOwnerImageValue = (fieldValue) => {
        if (typeof fieldValue !== "string") return null;
        const urlValue = fieldValue.trim();
        if (!urlValue.startsWith("http")) return null;
        return {
          originalName: urlValue.split("/").pop(),
          fileName: urlValue.split("/").pop(),
          filePath: urlValue,
          mimeType: null,
          size: null,
          fileType: "image",
          uploadedAt: nowIST(),
        };
      };

      mediaData.landOwners = mediaData.landOwners.map((owner, index) => {
        const ownerFiles = ownerFileMap[index] || {};

        // ✅ FIXED — binary file first, URL string fallback second, for
        // each of the 4 owner image fields. Supports alternate names from frontend.
        if (ownerFiles.bankPassbook) {
          owner.bankPassbook = req.processFile(ownerFiles.bankPassbook);
        } else {
          const urlObj = resolveOwnerImageValue(owner.bankPassbook);
          if (urlObj) owner.bankPassbook = urlObj;
        }

        const cancelCheckFile = ownerFiles.cancelCheckLeaf || ownerFiles["cancelcheck leaf"];
        const cancelCheckInput = owner.cancelCheckLeaf || owner["cancelcheck leaf"];
        if (cancelCheckFile) {
          owner.cancelCheckLeaf = req.processFile(cancelCheckFile);
        } else {
          const urlObj = resolveOwnerImageValue(cancelCheckInput);
          if (urlObj) owner.cancelCheckLeaf = urlObj;
        }

        const panFile = ownerFiles.panCardImage || ownerFiles.pancardImage;
        const panInput = owner.panCardImage || owner.pancardImage;
        if (panFile) {
          owner.panCardImage = req.processFile(panFile);
        } else {
          const urlObj = resolveOwnerImageValue(panInput);
          if (urlObj) owner.panCardImage = urlObj;
        }

        const aadharFile = ownerFiles.aadharCardImage || ownerFiles.AAdharCardImage;
        const aadharInput = owner.aadharCardImage || owner.AAdharCardImage;
        if (aadharFile) {
          owner.aadharCardImage = req.processFile(aadharFile);
        } else {
          const urlObj = resolveOwnerImageValue(aadharInput);
          if (urlObj) owner.aadharCardImage = urlObj;
        }

        // Cleanup alternate names to avoid cluttering DB
        delete owner.pancardImage;
        delete owner.AAdharCardImage;
        delete owner["cancelcheck leaf"];
        // const OWNER_FILE_FIELDS = [
        //   "bankPassbook",
        //   "cancelCheckLeaf",
        //   "panCardImage",
        // ];
        // OWNER_FILE_FIELDS.forEach((field) => {
        //   if (owner[field] !== undefined && typeof owner[field] === "string") {
        //     delete owner[field];
        //   }
        // });
        return {
          ...owner,
          typeShare: hasValue(owner.typeShare)
            ? Number(owner.typeShare)
            : undefined,
          sharePercentage: hasValue(owner.sharePercentage)
            ? Number(owner.sharePercentage)
            : undefined,
          shareAmount: hasValue(owner.shareAmount)
            ? Number(owner.shareAmount)
            : undefined,
          paymentCategory: hasValue(owner.paymentCategory)
            ? Number(owner.paymentCategory)
            : undefined,
          onlineMode: hasValue(owner.onlineMode)
            ? Number(owner.onlineMode)
            : undefined,
          cashAmount: hasValue(owner.cashAmount)
            ? Number(owner.cashAmount)
            : undefined,
          onlineAmount: hasValue(owner.onlineAmount)
            ? Number(owner.onlineAmount)
            : undefined,
          tdsApplicable: hasValue(owner.tdsApplicable)
            ? Number(owner.tdsApplicable)
            : undefined,
          tdsPercentage: hasValue(owner.tdsPercentage)
            ? Number(owner.tdsPercentage)
            : undefined,
          tdsAmount: hasValue(owner.tdsAmount) ? Number(owner.tdsAmount) : undefined,
          gstApplicable: hasValue(owner.gstApplicable)
            ? Number(owner.gstApplicable)
            : undefined,
          gstPercentage: hasValue(owner.gstPercentage)
            ? Number(owner.gstPercentage)
            : undefined,
          gstAmount: hasValue(owner.gstAmount) ? Number(owner.gstAmount) : undefined,
          totalAmountWithGst: hasValue(owner.totalAmountWithGst)
            ? Number(owner.totalAmountWithGst)
            : undefined,
        };
      });
    }
    if (mediaData.landOwners?.length === 1) {
      const owner = mediaData.landOwners[0];
      if (!owner.typeShare) {
        owner.typeShare = 1;
        owner.sharePercentage = 100;
      }
    }

    if (!mediaData.agreement && existingMediaForValidation?.agreement && mediaData.rentalPayment) {
      mediaData.agreement = JSON.parse(
        JSON.stringify(existingMediaForValidation.agreement),
      );
    }

    if (mediaData.agreement) {
      if (mediaData.agreement.startDate) {
        mediaData.agreement.startDate = toDateOnly(
          mediaData.agreement.startDate,
        );
      }
      if (mediaData.agreement.endDate) {
        mediaData.agreement.endDate = toDateOnly(mediaData.agreement.endDate);
      }
      if (mediaData.reminderBeforeExpiry)
        mediaData.agreement.reminderBeforeExpiry = Number(
          mediaData.agreement.reminderBeforeExpiry,
        );
      if (mediaData.rentalPayment) {
        if (!mediaData.agreement.rentalPayment) {
          mediaData.agreement.rentalPayment = {};
        }
        mediaData.agreement.rentalPayment = {
          ...mediaData.agreement.rentalPayment,
          totalRentalAmount: mediaData.rentalPayment.totalRentalAmount || 0,
          paymentFrequency: mediaData.rentalPayment.paymentFrequency || 1,
          customPaymentFrequency:
            mediaData.rentalPayment.customPaymentFrequency || 0,
        };
      }
      mediaData.agreement.updatedBy = userName;
    }

    if (mediaData.rentalPayment?.lastBillPaidDate) {
      mediaData.rentalPayment.lastBillPaidDate = toDateOnly(
        mediaData.rentalPayment.lastBillPaidDate,
      );
    }
    if (mediaData.rentalPayment?.nextBillingDate) {
      mediaData.rentalPayment.nextBillingDate = toDateOnly(
        mediaData.rentalPayment.nextBillingDate,
      );
    }
    if (mediaData.rentalPayment?.billingStartDate) {
      mediaData.rentalPayment.billingStartDate = toDateOnly(
        mediaData.rentalPayment.billingStartDate,
      );
    }

    if (mediaData.appraisal) {
      if (mediaData.appraisal.applicable !== undefined)
        mediaData.appraisal.applicable = Number(mediaData.appraisal.applicable);
      if (mediaData.appraisal.type)
        mediaData.appraisal.type = Number(mediaData.appraisal.type);
      if (mediaData.appraisal.percentage)
        mediaData.appraisal.percentage = Number(mediaData.appraisal.percentage);
      if (mediaData.appraisal.fixedAmount)
        mediaData.appraisal.fixedAmount = Number(
          mediaData.appraisal.fixedAmount,
        );
      if (mediaData.appraisal.frequency)
        mediaData.appraisal.frequency = Number(mediaData.appraisal.frequency);
      if (mediaData.appraisal.customFrequencyMonths)
        mediaData.appraisal.customFrequencyMonths = Number(
          mediaData.appraisal.customFrequencyMonths,
        );
      if (mediaData.appraisal.nextAppraisalDate) {
        mediaData.appraisal.nextAppraisalDate = toDateOnly(
          mediaData.appraisal.nextAppraisalDate,
        );
      }
      if (mediaData.appraisal.lastAppraisalDate) {
        mediaData.appraisal.lastAppraisalDate = toDateOnly(
          mediaData.appraisal.lastAppraisalDate,
        );
      }
    }

    if (mediaData.mediaDetails && Array.isArray(mediaData.mediaDetails)) {
      mediaData.mediaDetails = mediaData.mediaDetails.map((detail) => ({
        ...detail,
        width: detail.width !== undefined ? Number(detail.width) : detail.width,
        height: detail.height !== undefined ? Number(detail.height) : detail.height,
       status: detail.status !== undefined && detail.status !== null ? Number(detail.status) : detail.status,
siteBillMode: detail.siteBillMode !== undefined && detail.siteBillMode !== null && detail.siteBillMode !== "" ? Number(detail.siteBillMode) : null,
        // ✅ NEW — authorityType: trimmed text; not sent → left out (kept from the saved face below)
        ...(detail.authorityType !== undefined && detail.authorityType !== null ? { authorityType: String(detail.authorityType).trim() } : {}),

      }));
    }

    if (mediaData.numberOfLandOwners)
      mediaData.numberOfLandOwners = Number(mediaData.numberOfLandOwners);
    let existingMediaForValidation = null;
    if (id) {
      existingMediaForValidation = await MediaOnboarding.findById(id);
      if (!existingMediaForValidation) {
        return errorResponse(res, "Media not found with this ID", null, 404);
      }
      // ✅ NEW — update without authorityType for a face → keep the saved value (matched by face _id, else mediaCode)
      if (Array.isArray(mediaData.mediaDetails)) {
        const savedFaces = existingMediaForValidation.mediaDetails || [];
        mediaData.mediaDetails.forEach((detail) => {
          if (!detail || detail.authorityType !== undefined) return;
          const saved =
            (detail._id && savedFaces.find((f) => String(f._id) === String(detail._id))) ||
            (detail.mediaCode && savedFaces.find((f) => f.mediaCode === detail.mediaCode));
          if (saved && saved.authorityType) detail.authorityType = saved.authorityType;
        });
      }
      if (existingMediaForValidation.appraisal) {
        const existingAppraisalPlain = JSON.parse(
          JSON.stringify(existingMediaForValidation.appraisal),
        );

        mediaData.appraisal = {
          ...existingAppraisalPlain,
          ...(mediaData.appraisal || {}),
          // history is backend-computed — never take it from the
          // request payload here. Let handleAppraisalLogic (below)
          // recompute it fresh from the existing history it reads via
          // existingMedia.appraisal.history internally.
          history: existingAppraisalPlain.history || [],
        };
      }
    }
    // ✅ NEW — restore missing financial/profile fields for existing
    // owners from the database BEFORE scaling and validation. Without
    // this, partial updates (e.g. only changing the owner's phone)
    // would wipe out onlineAmount/cashAmount/GST/TDS fields since they
    // default to undefined in the map() above.
    if (existingMediaForValidation && Array.isArray(mediaData.landOwners)) {
      mediaData.landOwners.forEach((owner) => {
        // ✅ Match by landOwnerMasterId (best) or _id (fallback)
        const existing = existingMediaForValidation.landOwners?.find(
          (ex) =>
            (owner.landOwnerMasterId &&
              ex.landOwnerMasterId &&
              String(ex.landOwnerMasterId) === String(owner.landOwnerMasterId)) ||
            (owner._id && String(ex._id) === String(owner._id))
        );
        if (!existing) return;

        const FIELDS_TO_RESTORE = [
          "typeShare",
          "sharePercentage",
          "shareAmount",
          "paymentCategory",
          "onlineMode",
          "cashAmount",
          "onlineAmount",
          "tdsApplicable",
          "tdsPercentage",
          "tdsAmount",
          "gstApplicable",
          "gstPercentage",
          "gstAmount",
          "totalAmountWithGst",
          "phone",
          "bankName",
          "ifsc",
          "accountNumber",
          "upiId",
          "panNumber",
          "aadharCardNumber",
          "eligibleMode",
          "landOwnerBillMode",
          "agreementBillMode"
        ];

        FIELDS_TO_RESTORE.forEach((field) => {
          if (owner[field] === undefined && existing[field] !== undefined) {
            owner[field] = existing[field];
          }
        });

        // Special handling for file objects — restore if missing, null,
        // empty string, or an unconverted URL string.
        OWNER_FILE_FIELDS.forEach((field) => {
          const val = owner[field];
          if (
            val === undefined ||
            val === null ||
            val === "" ||
            typeof val === "string"
          ) {
            if (existing[field]) {
              owner[field] = existing[field];
            }
          }
        });

        // Preserve _id too for validation/matching
        if (!owner._id && existing._id) {
          owner._id = existing._id;
        }
      });
    }

    if (id) {
      revertAppraisalRentIfTurnedOff(mediaData, existingMediaForValidation);
    }
    // ✅ NEW — auto-rescale landOwners proportionally BEFORE validation,
    // whenever totalRentalAmount changed on update. This fixes the bug
    // where a rent-amount edit (manual OR via appraisal) combined with
    // STALE landOwner split figures (still matching the OLD amount)
    // was correctly rejected by validateLandOwnerShares/
    // validateOwnerPaymentCategories — since nothing rescaled the
    // owners' cashAmount/onlineAmount/fixed shareAmount until AFTER
    // validation already ran (inside applyAppraisalRentIfDuent, which
    // only fires for appraisal-triggered changes, and only runs post-
    // validation). Now this happens up front, for ANY totalRentalAmount
    // change (manual or appraisal-triggered), so validation always sees
    // figures that are already proportionally consistent.
    if (
      existingMediaForValidation &&
      mediaData.rentalPayment?.totalRentalAmount !== undefined &&
      Array.isArray(mediaData.landOwners) &&
      mediaData.landOwners.length > 0
    ) {
      const oldAmount = Number(
        existingMediaForValidation.rentalPayment?.totalRentalAmount || 0,
      );
      const newAmount = Number(mediaData.rentalPayment.totalRentalAmount);

      if (oldAmount > 0 && oldAmount !== newAmount) {
        scaleLandOwnersForRentChange(
          mediaData.landOwners,
          oldAmount,
          newAmount,
        );
      }
    }

    if (mediaData.rentalPayment) {
      const gstCheck = validateGst(mediaData.rentalPayment);
      if (!gstCheck.valid)
        return errorResponse(res, gstCheck.message, null, 400);
    }
 if (mediaData.rentalPayment) {
      mediaData.rentalPayment = processGstOutstandingHistory(
        mediaData.rentalPayment,
        userName
      );
    }
    // if (
    //   mediaData.landOwners?.length &&
    //   mediaData.rentalPayment?.totalRentalAmount
    // ) {
    //   const tdsApplicable = Number(mediaData.rentalPayment.tdsApplicable) || 0;
    //   const envTdsPercent = Math.floor(process.env.TDS_PERCENTAGE || "0");
    //   const tdsPercentage =
    //     tdsApplicable === 1
    //       ? envTdsPercent > 0
    //         ? envTdsPercent
    //         : Number(mediaData.rentalPayment.tdsPercentage || 0)
    //       : 0;
    //   const rentalGstApplicable =
    //     Number(mediaData.rentalPayment.gstApplicable) || 0;

    //   const shareCheck = validateLandOwnerShares(
    //     mediaData.landOwners,
    //     Number(mediaData.rentalPayment.totalRentalAmount),
    //     tdsApplicable,
    //     tdsPercentage,
    //     rentalGstApplicable,
    //   );
    //   if (!shareCheck.valid)
    //     return errorResponse(res, shareCheck.message, null, 400);

    //   const pmCatCheck = validateOwnerPaymentCategories(
    //     mediaData.landOwners,
    //     shareCheck.netPayable,
    //     rentalGstApplicable,
    //   );
    //   if (!pmCatCheck.valid)
    //     return errorResponse(res, pmCatCheck.message, null, 400);
    // }
    if (
      mediaData.landOwners?.length &&
      mediaData.rentalPayment?.totalRentalAmount
    ) {
      const rentalGstApplicable =
        Number(mediaData.rentalPayment.gstApplicable) || 0;

      // ✅ FIXED — no more tdsApplicable/tdsPercentage passed in; TDS is
      // validated per-owner inside validateLandOwnerShares now.
      const shareCheck = validateLandOwnerShares(
        mediaData.landOwners,
        Number(mediaData.rentalPayment.totalRentalAmount),
        rentalGstApplicable,
      );
      if (!shareCheck.valid)
        return errorResponse(res, shareCheck.message, null, 400);

      const pmCatCheck = validateOwnerPaymentCategories(
        mediaData.landOwners,
        shareCheck.netPayable,
        rentalGstApplicable,
      );
      if (!pmCatCheck.valid)
        return errorResponse(res, pmCatCheck.message, null, 400);
    }
    if (mediaData.appraisal && mediaData.agreement) {
      const appraisalCheck = validateAppraisalFrequency(
        mediaData.agreement,
        mediaData.appraisal,
      );
      if (!appraisalCheck.valid)
        return errorResponse(res, appraisalCheck.message, null, 400);
    }

    // ✅ NEW — rentalPayment.billDate (5, 10, 15, 20, 25, 30). Not sent on an
    // edit → the site's saved value is kept; never set → filled on save.
    if (mediaData.rentalPayment && typeof mediaData.rentalPayment === "object") {
      const rawBillDate = mediaData.rentalPayment.billDate;
      if (rawBillDate !== undefined && rawBillDate !== null && rawBillDate !== "") {
        if (![5, 10, 15, 20, 25, 30].includes(Number(rawBillDate))) {
          return errorResponse(res, "billDate must be one of 5, 10, 15, 20, 25, 30", null, 400);
        }
        mediaData.rentalPayment.billDate = Number(rawBillDate);
      } else if (existingMediaForValidation?.rentalPayment?.billDate) {
        mediaData.rentalPayment.billDate = existingMediaForValidation.rentalPayment.billDate;
      }
    }

    // ✅ NEW — keep the CMD appraisal hold flag (POST /admin/appraisal-hold)
    // when a site edit sends appraisal without it — otherwise the save would
    // reset it to 0 and the pre-save hook would re-apply the held appraisal.
    // ✅ NEW — keep each landowner's CMD TDS hold (POST /admin/tds-hold) when a
    // site edit sends landOwners without it — otherwise the save would reset
    // tdsHold to 0 and the save hook would put the TDS back.
    if (Array.isArray(mediaData.landOwners) && Array.isArray(existingMediaForValidation?.landOwners)) {
      mediaData.landOwners.forEach((o) => {
        if (!o || (o.tdsHold !== undefined && o.tdsHold !== "")) return;
        const prev = existingMediaForValidation.landOwners.find(
          (x) =>
            (o._id && String(x._id) === String(o._id)) ||
            (o.landOwnerMasterId && x.landOwnerMasterId && String(x.landOwnerMasterId) === String(o.landOwnerMasterId)),
        );
        if (prev && Number(prev.tdsHold) === 1) {
          const prevDetail =
            typeof prev.tdsHoldDetail?.toObject === "function" ? prev.tdsHoldDetail.toObject() : prev.tdsHoldDetail || {};
          // ✅ NEW — TDS switched back ON here (tdsApplicable 0 → 1) while held →
          // the hold ends and the save hook calculates tdsAmount again
          if (Number(prev.tdsApplicable) !== 1 && Number(o.tdsApplicable) === 1) {
            const releasedAt = nowIST();
            // ✅ NEW — this automatic release is added to the hold / release list
            // lazy require: avoids a circular import
            const { buildTdsHoldHistory } = require("./TdsHoldController");
            const history = buildTdsHoldHistory(prevDetail);
            history.push({ action: "release", reason: "TDS re-applied from media onboarding", by: userName || "", byUserId: null, at: releasedAt });
            o.tdsHold = 0;
            o.tdsHoldDetail = {
              ...prevDetail,
              releasedBy: userName || "",
              releasedAt,
              releaseReason: "TDS re-applied from media onboarding",
              history,
            };
          } else {
            o.tdsHold = 1;
            o.tdsHoldDetail = prevDetail;
          }
        } else if (prev && prev.tdsHoldDetail && prev.tdsHoldDetail.heldAt && !o.tdsHoldDetail) {
          // ✅ NEW — released earlier: keep its hold / release remarks on a site edit
          o.tdsHoldDetail =
            typeof prev.tdsHoldDetail.toObject === "function" ? prev.tdsHoldDetail.toObject() : prev.tdsHoldDetail;
        }
      });
    }

    // ✅ NEW — appraisal switched back ON here (applicable 0 → 1) while held →
    // the hold ends: appraisalHold 0 (release date stored); the held bills are
    // marked released after the save (releaseAppraisalHoldsAfterReapply).
    let appraisalReappliedFromHold = false;
    if (
      mediaData.appraisal &&
      typeof mediaData.appraisal === "object" &&
      Number(existingMediaForValidation?.appraisal?.appraisalHold) === 1 &&
      Number(existingMediaForValidation?.appraisal?.applicable) !== 1 &&
      Number(mediaData.appraisal.applicable) === 1
    ) {
      mediaData.appraisal.appraisalHold = 0;
      mediaData.appraisal.appraisalReleaseDate = nowIST();
      appraisalReappliedFromHold = true;
    } else if (
      mediaData.appraisal &&
      typeof mediaData.appraisal === "object" &&
      (mediaData.appraisal.appraisalHold === undefined || mediaData.appraisal.appraisalHold === "") &&
      Number(existingMediaForValidation?.appraisal?.appraisalHold) === 1
    ) {
      mediaData.appraisal.appraisalHold = 1;
    }

    // ✅ NEW — landOwners[].bankAccountId → copy the chosen bank account's
    // details onto the owner. Runs before ANY save, so an invalid id
    // returns 400 with nothing written. No id sent → old flow unchanged.
    if (Array.isArray(mediaData.landOwners)) {
      try {
        await resolveMediaOwnerBankAccounts(mediaData.landOwners);
      } catch (bankErr) {
        return errorResponse(res, bankErr.message, null, bankErr.statusCode || 400);
      }
    }

    // const uploadedAgreementPDF = req.files?.agreementPDF?.[0];
    // if (uploadedAgreementPDF) {
    //   if (!mediaData.agreement) mediaData.agreement = {};
    //   mediaData.agreement.agreementPDF = req.processFile(uploadedAgreementPDF);
    // }
    // if (req.files?.frontView?.[0])
    //   mediaData.frontView = req.processFile(req.files.frontView[0]);
    // if (req.files?.sideView?.[0])
    //   mediaData.sideView = req.processFile(req.files.sideView[0]);
    // if (req.files?.locationView?.[0])
    //   mediaData.locationView = req.processFile(req.files.locationView[0]);
    // if (req.files?.additionalImages?.[0])
    //   mediaData.additionalImages = req.processFile(
    //     req.files.additionalImages[0],
    //   );
    const uploadedAgreementPDF = findOtherFile("agreement[agreementPDF]");
    if (uploadedAgreementPDF) {
      if (!mediaData.agreement) mediaData.agreement = {};
      mediaData.agreement.agreementPDF = req.processFile(uploadedAgreementPDF);
    }

      const frontViewFile = findOtherFile("frontView");
      if (frontViewFile) mediaData.frontView = req.processFile(frontViewFile);

    const previousLedgerFile = findOtherFile("previousLedger");
    if (previousLedgerFile) mediaData.previousLedger = req.processFile(previousLedgerFile);

    const sideViewFile = findOtherFile("sideView");
    if (sideViewFile) mediaData.sideView = req.processFile(sideViewFile);

    const locationViewFile = findOtherFile("locationView");
    if (locationViewFile)
      mediaData.locationView = req.processFile(locationViewFile);
    const additionalImagesFile = findOtherFile("additionalImages");
    if (additionalImagesFile)
      mediaData.additionalImages = req.processFile(additionalImagesFile);

    // ✅ NEW — per-face front view image. File field "mediaDetails[i][frontView]",
    // or a URL string inside the mediaDetails JSON to keep a saved image.
    // Not sent on update → the face keeps its saved image; "" or null removes it.
    if (Array.isArray(mediaData.mediaDetails)) {
      files.forEach((f) => {
        const match = f.fieldname.match(/^mediaDetails\[(\d+)\]\[frontView\]$/);
        if (match && mediaData.mediaDetails[Number(match[1])]) {
          mediaData.mediaDetails[Number(match[1])].frontView = req.processFile(f);
        }
      });

      mediaData.mediaDetails.forEach((detail) => {
        if (detail.frontView === "" || detail.frontView === null) {
          delete detail.frontView;
          return;
        }
        if (typeof detail.frontView === "string") {
          const urlValue = detail.frontView.trim();
          if (urlValue.startsWith("http")) {
            detail.frontView = {
              originalName: urlValue.split("/").pop(),
              fileName: urlValue.split("/").pop(),
              filePath: urlValue,
              mimeType: null,
              size: null,
              fileType: "image",
              uploadedAt: nowIST(),
            };
          } else {
            delete detail.frontView;
            return;
          }
        }
        if (detail.frontView === undefined && existingMediaForValidation) {
          const existingDetail = existingMediaForValidation.mediaDetails?.find(
            (ex) =>
              (detail.mediaCode && ex.mediaCode && String(ex.mediaCode) === String(detail.mediaCode)) ||
              (detail._id && String(ex._id) === String(detail._id)),
          );
          if (existingDetail?.frontView?.filePath) {
            detail.frontView = existingDetail.toObject().frontView;
          }
        }
      });
    }
    // const FILE_OBJECT_FIELDS = [
    //   "frontView",
    //   "sideView",
    //   "locationView",
    //   "additionalImages",
    // ];
    FILE_OBJECT_FIELDS.forEach((field) => {
      if (
        mediaData[field] !== undefined &&
        typeof mediaData[field] === "string"
      ) {
        const urlValue = mediaData[field].trim();
        if (urlValue.startsWith("http")) {
          // ✅ FIX — previousLedger is a PDF, but the generic loop was forcing "image"
          const isPdf = field === "previousLedger";
          mediaData[field] = {
            originalName: urlValue.split("/").pop(),
            fileName: urlValue.split("/").pop(),
            filePath: urlValue,
            mimeType: isPdf ? "application/pdf" : null,
            size: null,
            fileType: isPdf ? "pdf" : "image",
            uploadedAt: nowIST(),
          };
        } else {
          delete mediaData[field];
        }
      }
    });

    // Same problem can occur for agreement.agreementPDF since `agreement` is
    // replaced wholesale — guard it too.
    // if (
    //   mediaData.agreement &&
    //   typeof mediaData.agreement.agreementPDF === "string"
    // ) {
    //   delete mediaData.agreement.agreementPDF;
    // }
    let media;
    let isNew = false;

    if (id) {
      // ── UPDATE ──────────────────────────────────────────────────────────
      // media = await MediaOnboarding.findById(id);
      // if (!media)
      //   return errorResponse(res, "Media not found with this ID", null, 404);
      media = existingMediaForValidation;
      delete mediaData.id;

      // ✅ NEW — Identify removed landowners and cleanup their Master links
      if (media.landOwners && Array.isArray(mediaData.landOwners)) {
        const incomingMasterIds = new Set(
          mediaData.landOwners
            .map((o) => o.landOwnerMasterId && String(o.landOwnerMasterId))
            .filter(Boolean)
        );

        for (const existingOwner of media.landOwners) {
          if (
            existingOwner.landOwnerMasterId &&
            !incomingMasterIds.has(String(existingOwner.landOwnerMasterId))
          ) {
            await removeLinkedSiteFromMaster(
              existingOwner.landOwnerMasterId,
              media._id
            );
          }
        }
      }

      if (mediaData.agreement) {
        const pdf = mediaData.agreement.agreementPDF;

        // Case 1: already a proper file object (fresh upload via
        // findOtherFile/processFile earlier, or the frontend echoed
        // back the previously-saved object) — keep as-is.
        const isValidFileObject =
          pdf && typeof pdf === "object" && (pdf.fileName || pdf.filePath);

        // Case 2: frontend sent a URL string instead of a binary
        // upload (e.g. re-selecting the already-uploaded doc).
        const isUrlString =
          typeof pdf === "string" && /^https?:\/\/.+/i.test(pdf.trim());

        if (isValidFileObject) {
          // keep as-is
        } else if (isUrlString) {
          const trimmedUrl = pdf.trim();
          const urlFileName = trimmedUrl.split("/").pop() || "agreement.pdf";

          mediaData.agreement.agreementPDF = {
            originalName: urlFileName,
            fileName: urlFileName,
            filePath: trimmedUrl,
            mimeType: "application/pdf",
            size: media.agreement?.agreementPDF?.size || 0,
            fileType: "pdf",
            uploadedAt:
              media.agreement?.agreementPDF?.filePath === trimmedUrl
                ? media.agreement?.agreementPDF?.uploadedAt || nowIST()
                : nowIST(),
          };
        } else if (media.agreement?.agreementPDF) {
          // Case 3: nothing new sent, but an existing DB value exists
          // — preserve it.
          mediaData.agreement.agreementPDF = media.agreement.agreementPDF;
        } else {
          // Case 4: nothing new sent AND no existing DB value either.
          // DELETE the key entirely instead of assigning `undefined`
          // to it — assigning explicit `undefined` as a key value
          // causes Mongoose to attempt casting it against the
          // agreementPDF sub-schema on save, throwing a CastError.
          // Deleting leaves the key simply absent, which Mongoose
          // handles cleanly.
          delete mediaData.agreement.agreementPDF;
        }
      }
      // if (mediaData.landOwners && Array.isArray(mediaData.landOwners)) {
      //   mediaData.landOwners.forEach((owner, idx) => {
      //     const existingOwner = media.landOwners?.[idx];
      //     OWNER_FILE_FIELDS.forEach((field) => {
      //       if (typeof owner[field] === "string") {
      //         owner[field] = existingOwner ? existingOwner[field] : undefined;
      //       }
      //     });
      //   });
      // }
      if (mediaData.landOwners && Array.isArray(mediaData.landOwners)) {
        mediaData.landOwners.forEach((owner) => {
          // ✅ Match by landOwnerMasterId (best) or _id (fallback) instead of index
          const existingOwner = media.landOwners?.find(
            (ex) =>
              (owner.landOwnerMasterId &&
                ex.landOwnerMasterId &&
                String(ex.landOwnerMasterId) === String(owner.landOwnerMasterId)) ||
              (owner._id && String(ex._id) === String(owner._id))
          );

          // ✅ NEW — preserve the EXISTING owner's real _id, matched by
          // landowner identity, whenever the frontend doesn't send a valid
          // matching _id (or sends none at all). Without this, Mongoose
          // silently generates a BRAND-NEW _id for the owner subdocument on
          // every update — permanently orphaning every ledger/GST/TDS
          // record that was already tied to the owner's original _id.
          if (existingOwner) {
            const sentIdMatchesExisting =
              owner._id && String(owner._id) === String(existingOwner._id);

            if (!sentIdMatchesExisting) {
              owner._id = existingOwner._id;
            }
          }
        });
      }

      // ✅ NEW — preserve the EXISTING mediaDetails' real _id, matched by
      // mediaCode, to prevent duplication in rentalDue entries.
      if (mediaData.mediaDetails && Array.isArray(mediaData.mediaDetails)) {
        mediaData.mediaDetails.forEach((detail) => {
          const existingDetail = media.mediaDetails?.find(
            (ex) =>
              (detail.mediaCode && ex.mediaCode && String(ex.mediaCode) === String(detail.mediaCode)) ||
              (detail._id && String(ex._id) === String(detail._id))
          );
          if (existingDetail) {
            const sentIdMatchesExisting =
              detail._id && String(detail._id) === String(existingDetail._id);

            if (!sentIdMatchesExisting) {
              detail._id = existingDetail._id;
            }
          }
        });
      }
      // ✅ ADDED — Media → LandOwnerMaster sync. For any owner that's
      // already linked (has landOwnerMasterId), push this property's
      // edits (name, amounts, GST/TDS, etc.) into the linked Master
      // record. Owners without a landOwnerMasterId are skipped.
      if (mediaData.landOwners && Array.isArray(mediaData.landOwners)) {
        const details = mediaData.mediaDetails || media.mediaDetails || [];
        const mediaInfo = {
          mediaId: media._id,
          faces: details.map(d => ({
            _id: d._id,
            mediaCode: d.mediaCode,
            mediaName: d.mediaName,
            totalSqFt: d.totalSqFt,
            siteBillMode: d.siteBillMode
          })),
          siteBillMode: details[0]?.siteBillMode,
        };

        for (const owner of mediaData.landOwners) {
          const linkedMaster = await syncOrLinkMediaOwnerToMaster(
            owner,
            userName,
            null,
            mediaInfo,
          );

          // ✅ ADDED — pull this owner's OTHER sites from the Master's
          // linkedSites (which sync just upserted THIS site into),
          // filtering THIS site out, and denormalize onto the Media
          // doc's embedded owner for display.
          if (linkedMaster && Array.isArray(linkedMaster.linkedSites)) {
            // const otherSites = linkedMaster.linkedSites.filter(
            //   (site) => String(site.mediaId) !== String(mediaInfo.mediaId),
            // );
            const otherSites = linkedMaster.linkedSites;
            // ✅ CHANGED — full field parity with LandOwnerMaster.linkedSites
            owner.linkedSites = otherSites.map((site) => {
              return {
                mediaId: site.mediaId,
                mediaDetailId: site.mediaDetailId, // ✅ Individual face ID
                mediaCode: site.mediaCode,
                mediaName: site.mediaName,
                siteBillMode: site.siteBillMode,
                paymentCategory: site.paymentCategory,
                shareAmount: site.shareAmount,
                cashAmount: site.cashAmount,
                onlineAmount: site.onlineAmount,
                updatedAt: site.updatedAt,
              };
            });
            owner.linkedMediaCount = linkedMaster.linkedMediaCount;
          } else {
            owner.linkedSites = [];
            owner.linkedMediaCount = 0;
          }
        }

        mediaData.landOwnerMasterIds = mediaData.landOwners
          .map((o) => o.landOwnerMasterId)
          .filter(Boolean);
      }

      // Step 1 & 2: track totalRentalAmount change; get the effective base rent.
      const { currentBaseRent, rentActuallyChanged } =
        handleRentalAmountHistory(mediaData, media, userName);
      mediaData.gstApplicableFlag = detectInitialGstApplicableFlag(mediaData);
      // Step 3: pass both so appraisal logic knows whether to rebase future entries.
      await handleAppraisalLogic(
        mediaData,
        media,
        userName,
        currentBaseRent,
        rentActuallyChanged,
      );
      recordAppraisalRevision(mediaData, media, userName);

      applyAppraisalRentIfDuent(
        mediaData,
        media,
        userName,
        rentActuallyChanged,
      );

      const effectiveBaseRent = Number(
        mediaData.rentalPayment?.totalRentalAmount ?? currentBaseRent,
      );

      if (mediaData.appraisal) {
        recomputeAppraisalSummary(mediaData.appraisal, effectiveBaseRent);
      }

      applyOwnerApprovalBillingShift(mediaData, media, userName);
      if (mediaData.rentalPayment && mediaData.agreement) {
        const pf = mediaData.rentalPayment.paymentFrequency || 1;
         const existingHistory = mediaData.rentalPayment.gstOutstandingHistory || [];
        mediaData.agreement.rentalPayment = {
          totalRentalAmount: mediaData.rentalPayment.totalRentalAmount || 0,
          paymentFrequency: pf,
          // Only set customPaymentFrequency when frequency is actually Custom (6).
          // Leaving it undefined otherwise avoids tripping the schema's `min: 1`
          // validator, since `required` only applies when paymentFrequency === 6.
          ...(pf === 6 && mediaData.rentalPayment.customPaymentFrequency
            ? {
                customPaymentFrequency: Number(
                  mediaData.rentalPayment.customPaymentFrequency,
                ),
              }
            : {}),
             gstOutstandingHistory: existingHistory,
        };
      }
      handleAgreementHistory(mediaData, media, userName);

      // ✅ FIXED — manage billingStartDate (the cycle-walking anchor).
      // If the user manually edits lastBillPaidDate in the property
      // settings (incoming !== existing), we treat it as a manual
      // anchor shift and update billingStartDate to match. Otherwise,
      // we preserve the existing billingStartDate to ensure cycle
      // stability (e.g. keeping the 31st as the anchor even after a
      // Feb 28th automatic bill update).
      if (!mediaData.rentalPayment) mediaData.rentalPayment = {};

      const incomingLBP = mediaData.rentalPayment?.lastBillPaidDate;
      const existingLBP = media.rentalPayment?.lastBillPaidDate
        ? toDateOnly(media.rentalPayment.lastBillPaidDate).getTime()
        : null;
      const existingBSD = media.rentalPayment?.billingStartDate
        ? toDateOnly(media.rentalPayment.billingStartDate)
        : null;

      if (incomingLBP) {
        const incomingTime = toDateOnly(incomingLBP).getTime();

        if (incomingTime !== existingLBP) {
          // Manual change detected — update anchor to follow the user's shift.
          mediaData.rentalPayment.billingStartDate = toDateOnly(incomingLBP);

          // ✅ NEW: store the previous cycle start when manually shifting LBP
          if (!mediaData.rentalPayment.previousBillGenerateDate && media.rentalPayment?.lastBillPaidDate) {
            mediaData.rentalPayment.previousBillGenerateDate = media.rentalPayment.lastBillPaidDate;
          }

          // ✅ NEW: auto-calculate nextBillingDate if not provided to ensure cycle consistency
          if (!mediaData.rentalPayment.nextBillingDate) {
            const pf = mediaData.rentalPayment.paymentFrequency || media.rentalPayment?.paymentFrequency || 1;
            const cpf = mediaData.rentalPayment.customPaymentFrequency || media.rentalPayment?.customPaymentFrequency || 0;
            const freqMap = { 1: 1, 2: 3, 3: 6, 4: 12, 5: 24 };
            const monthsToAdd = pf === 6 ? (cpf || 1) : (freqMap[pf] || 1);
            const nextDate = new Date(toDateOnly(incomingLBP));
            nextDate.setUTCMonth(nextDate.getUTCMonth() + monthsToAdd);
            mediaData.rentalPayment.nextBillingDate = nextDate;
          }
        } else if (existingBSD) {
          // No manual change — preserve the stable anchor.
          mediaData.rentalPayment.billingStartDate = existingBSD;
        }
      } else if (existingBSD) {
        mediaData.rentalPayment.billingStartDate = existingBSD;
      }

      // ✅ NEW — preserve previousBillGenerateDate on manual update
      if (
        mediaData.rentalPayment &&
        !mediaData.rentalPayment.previousBillGenerateDate &&
        media.rentalPayment?.previousBillGenerateDate
      ) {
        mediaData.rentalPayment.previousBillGenerateDate =
          media.rentalPayment.previousBillGenerateDate;
      }

      const protectedFields = [
        "_id",
        "__v",
        "createdAt",
        "updatedAt",
        "mediaId",
        "rentalDue",
        "rentalDueEntries",
        "rentalDueHistory",
        "ledger",
        "withGst1Ledger",
        "ledgerHistory",
        "tdsBalanceHistory",
        "pendingMonths",
        "agreementDocVerification",
        "verificationProgressHistory",
        "gstBalanceHistory",
        "agreementDocVerificationHistory",
        "arrearsDue", // ✅ NEW — rent revision arrears bills / payments (never from the edit form)
      ];

      Object.keys(mediaData).forEach((key) => {
        if (!protectedFields.includes(key)) {
          media[key] = mediaData[key];
        }
      });
      media.updatedAt = nowIST();
      await media.save({ timestamps: false });
      await generateMissedEntriesForMedia(media, userName);
      // ✅ NEW — appraisal re-applied from media onboarding → held bills released
      if (appraisalReappliedFromHold) {
        await releaseAppraisalHoldsAfterReapply(media._id, userName);
      }
      media = (await MediaOnboarding.findById(media._id)).toObject({ virtuals: true });
      if (media.landOwners && Array.isArray(media.landOwners)) {
        for (const savedOwner of media.landOwners) {
          if (savedOwner.landOwnerMasterId) {
            await correctLinkedSiteAmounts(
              savedOwner.landOwnerMasterId,
              media._id,
              savedOwner,
              null,
            );
          }
        }
      }
    } else {
      // ── CREATE ──────────────────────────────────────────────────────────
      isNew = true;
       if (
      mediaData.agreement &&
      typeof mediaData.agreement.agreementPDF === "string"
    ) {
      const urlValue = mediaData.agreement.agreementPDF.trim();
      if (urlValue.startsWith("http")) {
        mediaData.agreement.agreementPDF = {
          originalName: urlValue.split("/").pop(),
          fileName: urlValue.split("/").pop(),
          filePath: urlValue,
          mimeType: null,
          size: null,
          fileType: "pdf",
          uploadedAt: nowIST(),
        };
      } else {
        delete mediaData.agreement.agreementPDF;
      }
    }
      if (mediaData.landOwners && Array.isArray(mediaData.landOwners)) {
        mediaData.landOwners.forEach((owner) => {
          OWNER_FILE_FIELDS.forEach((field) => {
            if (typeof owner[field] === "string") delete owner[field];
          });
        });
      }
      // ✅ ADDED — same Media → LandOwnerMaster sync as the update
      // branch, in case a brand-new Media property is created with
      // an owner already picked from the landowner list (has a
      // landOwnerMasterId attached).
      if (mediaData.landOwners && Array.isArray(mediaData.landOwners)) {
        const generatedMediaId = new mongoose.Types.ObjectId();
        mediaData._id = generatedMediaId;

        const details = mediaData.mediaDetails || [];
        const mediaInfo = {
          mediaId: generatedMediaId,
          faces: details.map(d => ({
            _id: d._id,
            mediaCode: d.mediaCode,
            mediaName: d.mediaName,
            totalSqFt: d.totalSqFt,
            siteBillMode: d.siteBillMode
          })),
          siteBillMode: details[0]?.siteBillMode,
        };

        for (const owner of mediaData.landOwners) {
          const linkedMaster = await syncOrLinkMediaOwnerToMaster(
            owner,
            userName,
            null,
            mediaInfo,
          );

          // ✅ ADDED — same denormalization as UPDATE branch.
          if (linkedMaster && Array.isArray(linkedMaster.linkedSites)) {
            // const otherSites = linkedMaster.linkedSites.filter(
            //   (site) => String(site.mediaId) !== String(mediaInfo.mediaId),
            // );
            const otherSites = linkedMaster.linkedSites;
            owner.linkedSites = otherSites.map((site) => {
              return {
                mediaId: site.mediaId,
                mediaCode: site.mediaCode,
                mediaName: site.mediaName,
                mediaDetailsCount: site.mediaDetailsCount,
                siteBillMode: site.siteBillMode,
                paymentCategory: site.paymentCategory,
                shareAmount: site.shareAmount,
                cashAmount: site.cashAmount,
                onlineAmount: site.onlineAmount,
                updatedAt: site.updatedAt,
              };
            });
            owner.linkedMediaCount = linkedMaster.linkedMediaCount; // ✅ Uses the Master's aggregated count
          } else {
            owner.linkedSites = [];
            owner.linkedMediaCount = 0;
          }
        }

        mediaData.landOwnerMasterIds = mediaData.landOwners
          .map((o) => o.landOwnerMasterId)
          .filter(Boolean);
      }
      // Step 1 & 2: record first-ever totalRentalAmount.
      const { currentBaseRent, rentActuallyChanged } =
        handleRentalAmountHistory(mediaData, null, userName);

      // Step 2: on create, appraisal first entry uses this base.
      await handleAppraisalLogic(
        mediaData,
        null,
        userName,
        currentBaseRent,
        rentActuallyChanged,
      );

      applyAppraisalRentIfDuent(
        mediaData,
        null,
        userName,
        rentActuallyChanged,
      );

      const effectiveBaseRent = Number(
        mediaData.rentalPayment?.totalRentalAmount ?? currentBaseRent,
      );

      if (Number(mediaData.appraisal?.applicable) === 1) {
        recomputeAppraisalSummary(mediaData.appraisal, effectiveBaseRent);
      }

      mediaData.gstApplicableFlag = detectInitialGstApplicableFlag(mediaData);
      // Step 4: push first agreement history snapshot.
      if (mediaData.rentalPayment && mediaData.agreement) {
        const pf = mediaData.rentalPayment.paymentFrequency || 1;
         const existingHistory = mediaData.rentalPayment.gstOutstandingHistory || [];
        mediaData.agreement.rentalPayment = {
          totalRentalAmount: mediaData.rentalPayment.totalRentalAmount || 0,
          paymentFrequency: pf,
          // Only set customPaymentFrequency when frequency is actually Custom (6).
          // Leaving it undefined otherwise avoids tripping the schema's `min: 1`
          // validator, since `required` only applies when paymentFrequency === 6.
          ...(pf === 6 && mediaData.rentalPayment.customPaymentFrequency
            ? {
                customPaymentFrequency: Number(
                  mediaData.rentalPayment.customPaymentFrequency,
                ),
              }
            : {}),
             gstOutstandingHistory: existingHistory,
        };
      }
      handleAgreementHistory(mediaData, null, userName);

      // ✅ ADDED — initialize billingStartDate on create so it serves
      // as the stable anchor for all future cycle walking.
      if (mediaData.rentalPayment?.lastBillPaidDate) {
        mediaData.rentalPayment.billingStartDate =
          mediaData.rentalPayment.lastBillPaidDate;
      }
      mediaData.createdAt = nowIST();
      mediaData.updatedAt = nowIST();
      media = new MediaOnboarding(mediaData);
      await media.save({ timestamps: false });
      await generateMissedEntriesForMedia(media, userName);
      media = (await MediaOnboarding.findById(media._id)).toObject({ virtuals: true });
      // ✅ ADDED — same pass-2 correction as UPDATE branch.
      if (media.landOwners && Array.isArray(media.landOwners)) {
        for (const savedOwner of media.landOwners) {
          if (savedOwner.landOwnerMasterId) {
            await correctLinkedSiteAmounts(
              savedOwner.landOwnerMasterId,
              media._id,
              savedOwner,
              null,
            );
          }
        }
      }
    }

    const message = isNew
      ? "Media created successfully"
      : "Media updated successfully";
    return successResponse(res, message, media, isNew ? 201 : 200);
  } catch (error) {
    return errorResponse(res, error.message, null, 400);
  }
};

const resolveActiveAgreement = (historyArr) => {
  if (!historyArr || !historyArr.length) return null;

  const now = nowIST();
  const today = new Date(now.setHours(0, 0, 0, 0));

  const toDay = (d) => new Date(new Date(d).setHours(0, 0, 0, 0));

  // 1. Active today: startDate <= today <= endDate
  const active = historyArr.find((h) => {
    if (!h.startDate || !h.endDate) return false;
    return toDay(h.startDate) <= today && today <= toDay(h.endDate);
  });
  if (active) return active;

  // 2. Most recent past: endDate < today → pick the one with latest endDate
  const past = historyArr
    .filter((h) => h.endDate && toDay(h.endDate) < today)
    .sort((a, b) => new Date(b.endDate) - new Date(a.endDate));
  if (past.length) return past[0];

  // 3. Soonest future: startDate > today → pick the one with earliest startDate
  const future = historyArr
    .filter((h) => h.startDate && toDay(h.startDate) > today)
    .sort((a, b) => new Date(a.startDate) - new Date(b.startDate));
  if (future.length) return future[0];

  return null;
};

//agreement Save
const updateAgreement = async (req, res) => {
  try {
    // const { id } = req.body;
    const id = req.body?.id;
    const userName = req.user?.userName || "Admin";

    if (!id) {
      return errorResponse(
        res,
        "Media ID is required in request body",
        null,
        400,
      );
    }

    const media = await MediaOnboarding.findById(id);
    if (!media) {
      return errorResponse(res, "Media not found with this ID", null, 404);
    }

    let agreementData = req.body;
    if (
      agreementData.agreement &&
      typeof agreementData.agreement === "string"
    ) {
      try {
        agreementData = JSON.parse(agreementData.agreement);
      } catch (error) {
        return errorResponse(res, "Invalid agreement JSON format", null, 400);
      }
    }
    delete agreementData.id;

    // const incoming = agreementData.startDate
    //   ? agreementData
    //   : agreementData.agreement || {};
    const incoming = agreementData.startDate
      ? agreementData // flat FormData or plain JSON body
      : agreementData.agreement && typeof agreementData.agreement === "object"
        ? agreementData.agreement // nested { agreement: { startDate, ... } }
        : {};

    if (!incoming.startDate || !incoming.endDate) {
      return errorResponse(
        res,
        "startDate and endDate are required",
        null,
        400,
      );
    }

    // ─────────────────────────────────────────────
    // PDF Upload
    // ─────────────────────────────────────────────
    const uploadedAgreementPDF = req.files?.agreementPDF?.[0];
    if (uploadedAgreementPDF) {
      incoming.agreementPDF = req.processFile(uploadedAgreementPDF);
    } else if (media.agreement?.agreementPDF) {
      incoming.agreementPDF = media.agreement.agreementPDF.toObject
        ? media.agreement.agreementPDF.toObject()
        : { ...media.agreement.agreementPDF };
    }

    // ─────────────────────────────────────────────
    // Build new agreement object with rentalPayment
    // ─────────────────────────────────────────────
    const extractRentAmount = () => {
      if (incoming.totalRentalAmount !== undefined && incoming.totalRentalAmount !== null)
        return Number(incoming.totalRentalAmount);
      if (incoming.rentalPayment?.totalRentalAmount !== undefined && incoming.rentalPayment?.totalRentalAmount !== null)
        return Number(incoming.rentalPayment.totalRentalAmount);
      if (req.body?.rentalPayment?.totalRentalAmount !== undefined && req.body?.rentalPayment?.totalRentalAmount !== null)
        return Number(req.body.rentalPayment.totalRentalAmount);
      if (req.body?.totalRentalAmount !== undefined && req.body?.totalRentalAmount !== null)
        return Number(req.body.totalRentalAmount);
      return Number(media.agreement?.rentalPayment?.totalRentalAmount ?? media.rentalPayment?.totalRentalAmount ?? 0);
    };

    const incomingTotalRentalAmount = extractRentAmount();

    const paymentFrequencyValue =
      incoming.paymentFrequency !== undefined && incoming.paymentFrequency !== null
        ? Number(incoming.paymentFrequency)
        : incoming.rentalPayment?.paymentFrequency !== undefined && incoming.rentalPayment?.paymentFrequency !== null
          ? Number(incoming.rentalPayment.paymentFrequency)
          : req.body?.rentalPayment?.paymentFrequency !== undefined && req.body?.rentalPayment?.paymentFrequency !== null
            ? Number(req.body.rentalPayment.paymentFrequency)
            : media.agreement?.rentalPayment?.paymentFrequency || 1;

    const customPaymentFrequencyValue =
      incoming.customPaymentFrequency !== undefined && incoming.customPaymentFrequency !== null
        ? Number(incoming.customPaymentFrequency)
        : incoming.rentalPayment?.customPaymentFrequency !== undefined && incoming.rentalPayment?.customPaymentFrequency !== null
          ? Number(incoming.rentalPayment.customPaymentFrequency)
          : req.body?.rentalPayment?.customPaymentFrequency !== undefined && req.body?.rentalPayment?.customPaymentFrequency !== null
            ? Number(req.body.rentalPayment.customPaymentFrequency)
            : media.agreement?.rentalPayment?.customPaymentFrequency || undefined;

    // ── Detect if totalRentalAmount changed so we can stamp updatedAt/updatedBy ──
    const existingTotalRentalAmount = Number(
      media.agreement?.rentalPayment?.totalRentalAmount ?? 0,
    );

    const rentalAmountChanged =
      incomingTotalRentalAmount !== existingTotalRentalAmount;

    // Carry forward the existing stamp when the amount did NOT change.
    const rentalPaymentUpdatedAt = rentalAmountChanged
      ? nowIST()
      : (media.agreement?.rentalPayment?.updatedAt ?? nowIST());

    const rentalPaymentUpdatedBy = rentalAmountChanged
      ? userName
      : (media.agreement?.rentalPayment?.updatedBy ?? userName);

    const newAgreement = {
      startDate: toDateOnly(incoming.startDate),
      endDate: toDateOnly(incoming.endDate),
      reminderBeforeExpiry:
        incoming.reminderBeforeExpiry !== undefined
          ? Number(incoming.reminderBeforeExpiry)
          : media.agreement?.reminderBeforeExpiry || 30,
      advanceRent:
        incoming.advanceRent !== undefined
          ? Number(incoming.advanceRent)
          : media.agreement?.advanceRent || 0,
      agreementPDF: incoming.agreementPDF,
      reason: incoming.reason?.trim() || media.agreement?.reason || "",
      // ✅ NEW — 1=Original 2=Draft; keep the current value when not sent
      agreementStatus:
        incoming.agreementStatus !== undefined && incoming.agreementStatus !== null && incoming.agreementStatus !== ""
          ? Number(incoming.agreementStatus)
          : media.agreement?.agreementStatus,
      rentalPayment: {
        totalRentalAmount: incomingTotalRentalAmount,
        paymentFrequency: paymentFrequencyValue,
        customPaymentFrequency: customPaymentFrequencyValue,
        // ← stamp who changed totalRentalAmount and when
        updatedBy: rentalPaymentUpdatedBy,
        updatedAt: rentalPaymentUpdatedAt,
      },
    };

    // ─────────────────────────────────────────────
    // Validation
    // ─────────────────────────────────────────────
    if (newAgreement.startDate >= newAgreement.endDate) {
      return errorResponse(
        res,
        "Start date must be before end date",
        null,
        400,
      );
    }

    const validReminderValues = [10, 30, 60, 90];
    if (!validReminderValues.includes(newAgreement.reminderBeforeExpiry)) {
      return errorResponse(
        res,
        `reminderBeforeExpiry must be one of: ${validReminderValues.join(", ")}`,
        null,
        400,
      );
    }

    if (newAgreement.rentalPayment.totalRentalAmount < 0) {
      return errorResponse(
        res,
        "Total rental amount must be a positive number",
        null,
        400,
      );
    }

    const validPaymentFrequencies = [1, 2, 3, 4, 5, 6];
    if (
      !validPaymentFrequencies.includes(
        newAgreement.rentalPayment.paymentFrequency,
      )
    ) {
      return errorResponse(
        res,
        `paymentFrequency must be one of: ${validPaymentFrequencies.join(", ")} (1=Monthly, 2=3M, 3=6M, 4=1Y, 5=2Y)`,
        null,
        400,
      );
    }
    if (
      newAgreement.rentalPayment.paymentFrequency === 6 &&
      (!newAgreement.rentalPayment.customPaymentFrequency ||
        newAgreement.rentalPayment.customPaymentFrequency < 1)
    ) {
      return errorResponse(
        res,
        "customPaymentFrequency (number of months) is required and must be greater than 0 when paymentFrequency is 6 (Custom)",
        null,
        400,
      );
    }
    // ─────────────────────────────────────────────
    // Helper: compare two dates by day only
    // ─────────────────────────────────────────────
    const sameDay = (a, b) =>
      new Date(a).setHours(0, 0, 0, 0) === new Date(b).setHours(0, 0, 0, 0);

    // ─────────────────────────────────────────────
    // Get existing history
    // ─────────────────────────────────────────────
    let existingHistory = (media.agreementHistory || []).map((h) =>
      h.toObject ? h.toObject() : { ...h },
    );

    const currentAgreement = media.agreement;

    // ─────────────────────────────────────────────
    // 1. Preserve the current active agreement in history
    // ─────────────────────────────────────────────
    if (currentAgreement) {
      const alreadyArchived = existingHistory.some(
        (h) =>
          h.startDate &&
          h.endDate &&
          sameDay(h.startDate, currentAgreement.startDate) &&
          sameDay(h.endDate, currentAgreement.endDate),
      );

      if (!alreadyArchived) {
        const currentPaymentFrequency =
          currentAgreement.rentalPayment?.paymentFrequency || 1;

        existingHistory.push({
          startDate: new Date(currentAgreement.startDate),
          endDate: new Date(currentAgreement.endDate),
          reminderBeforeExpiry: currentAgreement.reminderBeforeExpiry || 30,
          advanceRent: currentAgreement.advanceRent || 0,
          reason: currentAgreement.reason || "",
          agreementStatus: currentAgreement.agreementStatus, // ✅ NEW
          status: computeAgreementStatus(
            currentAgreement.startDate,
            currentAgreement.endDate,
            currentAgreement.reminderBeforeExpiry || 30,
          ),
          agreementPDF: currentAgreement.agreementPDF
            ? {
                ...(currentAgreement.agreementPDF.toObject
                  ? currentAgreement.agreementPDF.toObject()
                  : currentAgreement.agreementPDF),
              }
            : undefined,
          rentalPayment: {
            totalRentalAmount:
              currentAgreement.rentalPayment?.totalRentalAmount || 0,
            paymentFrequency: currentPaymentFrequency,
            customPaymentFrequency:
              currentAgreement.rentalPayment?.customPaymentFrequency ?? null,
            // ← Carry forward the existing stamp when archiving the current agreement
            updatedBy: currentAgreement.rentalPayment?.updatedBy ?? userName,
            updatedAt: currentAgreement.rentalPayment?.updatedAt ?? nowIST(),
          },
          updatedBy: userName,
          uploadedAt: nowIST(),
        });
      }
    }

    // ─────────────────────────────────────────────
    // 2. Does a history entry with the INCOMING dates already exist?
    // ─────────────────────────────────────────────
    let entryIndex = -1;
    for (let i = existingHistory.length - 1; i >= 0; i--) {
      const h = existingHistory[i];
      if (!h.startDate || !h.endDate) continue;
      if (
        sameDay(h.startDate, newAgreement.startDate) &&
        sameDay(h.endDate, newAgreement.endDate)
      ) {
        entryIndex = i;
        break;
      }
    }

    const shouldCreateNewEntry = entryIndex === -1;

    // ─────────────────────────────────────────────
    // 3. Build the entry payload with rentalPayment
    // ─────────────────────────────────────────────

    // For the history snapshot: detect if totalRentalAmount changed vs the
    // existing history entry (if updating an existing one).
    const existingHistoryEntryRentalAmount =
      entryIndex !== -1
        ? Number(
            existingHistory[entryIndex]?.rentalPayment?.totalRentalAmount ?? 0,
          )
        : null;

    const historyEntryRentalAmountChanged =
      existingHistoryEntryRentalAmount === null ||
      incomingTotalRentalAmount !== existingHistoryEntryRentalAmount;

    const historyRentalUpdatedAt = historyEntryRentalAmountChanged
      ? nowIST()
      : (existingHistory[entryIndex]?.rentalPayment?.updatedAt ?? nowIST());

    const historyRentalUpdatedBy = historyEntryRentalAmountChanged
      ? userName
      : (existingHistory[entryIndex]?.rentalPayment?.updatedBy ?? userName);

    const entryPayload = {
      startDate: new Date(newAgreement.startDate),
      endDate: new Date(newAgreement.endDate),
      reminderBeforeExpiry: newAgreement.reminderBeforeExpiry,
      advanceRent: newAgreement.advanceRent || 0,
      reason: newAgreement.reason || "",
      // ✅ NEW — sent value wins; otherwise this history entry keeps its own status
      agreementStatus:
        incoming.agreementStatus !== undefined && incoming.agreementStatus !== null && incoming.agreementStatus !== ""
          ? Number(incoming.agreementStatus)
          : entryIndex !== -1 && existingHistory[entryIndex]?.agreementStatus !== undefined
            ? existingHistory[entryIndex].agreementStatus
            : newAgreement.agreementStatus,
      status: computeAgreementStatus(
        newAgreement.startDate,
        newAgreement.endDate,
        newAgreement.reminderBeforeExpiry,
      ),
      agreementPDF: newAgreement.agreementPDF
        ? {
            ...(newAgreement.agreementPDF.toObject
              ? newAgreement.agreementPDF.toObject()
              : newAgreement.agreementPDF),
          }
        : entryIndex !== -1
          ? existingHistory[entryIndex].agreementPDF
          : undefined,
      rentalPayment: {
        totalRentalAmount: newAgreement.rentalPayment.totalRentalAmount,
        paymentFrequency: newAgreement.rentalPayment.paymentFrequency,
        customPaymentFrequency:
          newAgreement.rentalPayment?.customPaymentFrequency ?? null,
        // ← stamp on the history snapshot entry
        updatedBy: historyRentalUpdatedBy,
        updatedAt: historyRentalUpdatedAt,
      },
      updatedBy: userName,
      uploadedAt: nowIST(),
    };

    // ─────────────────────────────────────────────
    // 4. Create new entry OR update existing one in place
    // ─────────────────────────────────────────────
    if (shouldCreateNewEntry) {
      existingHistory.push(entryPayload);
    } else {
      const existingRentalPayment =
        existingHistory[entryIndex]?.rentalPayment || {};
      const paymentFreq =
        incoming.paymentFrequency !== undefined
          ? Number(incoming.paymentFrequency)
          : existingRentalPayment.paymentFrequency || 1;
      const customPaymentFreq =
        incoming.customPaymentFrequency !== undefined
          ? Number(incoming.customPaymentFrequency)
          : existingRentalPayment.customPaymentFrequency || undefined;
      const updatedTotalRentalAmount =
        incoming.totalRentalAmount !== undefined
          ? Number(incoming.totalRentalAmount)
          : existingRentalPayment.totalRentalAmount || 0;

      // Re-check change against the existing entry's amount.
      const entryAmountChanged =
        updatedTotalRentalAmount !==
        Number(existingRentalPayment.totalRentalAmount ?? 0);

      existingHistory[entryIndex] = {
        ...existingHistory[entryIndex],
        ...entryPayload,
        rentalPayment: {
          totalRentalAmount: updatedTotalRentalAmount,
          paymentFrequency: paymentFreq,
          customPaymentFrequency: customPaymentFreq,
          // ← only refresh stamp when amount actually changed
          updatedBy: entryAmountChanged
            ? userName
            : (existingRentalPayment.updatedBy ?? userName),
          updatedAt: entryAmountChanged
            ? nowIST()
            : (existingRentalPayment.updatedAt ?? nowIST()),
        },
      };
    }

    // ─────────────────────────────────────────────
    // Resolve which agreement should be "active"
    // ─────────────────────────────────────────────
    const activeAgreement = resolveActiveAgreement(existingHistory);

    // ─────────────────────────────────────────────
    // Persist agreement + history
    // ─────────────────────────────────────────────
    media.agreementHistory = existingHistory;

    if (activeAgreement) {
      const activePaymentFreq =
        activeAgreement.rentalPayment?.paymentFrequency || 1;

      media.agreement = {
        startDate: activeAgreement.startDate,
        endDate: activeAgreement.endDate,
        reminderBeforeExpiry: activeAgreement.reminderBeforeExpiry,
        advanceRent: activeAgreement.advanceRent || 0,
        reason: activeAgreement.reason || "",
        agreementStatus: activeAgreement.agreementStatus, // ✅ NEW
        updatedBy: userName,
        status: computeAgreementStatus(
          activeAgreement.startDate,
          activeAgreement.endDate,
          activeAgreement.reminderBeforeExpiry,
        ),
        agreementPDF: activeAgreement.agreementPDF,
        rentalPayment: {
          totalRentalAmount:
            activeAgreement.rentalPayment?.totalRentalAmount || 0,
          paymentFrequency: activePaymentFreq,
          customPaymentFrequency:
            activeAgreement.rentalPayment?.customPaymentFrequency,
          // ← carry the stamp from the active history entry into the live agreement
          updatedBy: activeAgreement.rentalPayment?.updatedBy ?? userName,
          updatedAt: activeAgreement.rentalPayment?.updatedAt ?? nowIST(),
        },
      };
    } else {
      // Fallback: use the new agreement directly
      media.agreement = {
        ...newAgreement,
        status: computeAgreementStatus(
          newAgreement.startDate,
          newAgreement.endDate,
          newAgreement.reminderBeforeExpiry,
        ),
      };
    }

    // ─────────────────────────────────────────────
    // NEW: Sync top-level media.rentalPayment with the now-active agreement's
    // totalRentalAmount. Only totalRentalAmount + rentalAmountHistory are
    // touched here — gstAmount/tdsAmount/netPayable/ownerPayments are left
    // alone since they're recalculated by a separate flow (e.g. appraisal).
    // ─────────────────────────────────────────────
    const activeTotalRentalAmount =
      media.agreement?.rentalPayment?.totalRentalAmount ?? 0;
    const activePaymentFrequency =
      media.agreement?.rentalPayment?.paymentFrequency ?? 1;
    const activeCustomPaymentFrequency =
      media.agreement?.rentalPayment?.customPaymentFrequency;
    if (!media.rentalPayment) {
      // No top-level rentalPayment block exists yet — initialize minimally.
      media.rentalPayment = {
        totalRentalAmount: activeTotalRentalAmount,
        paymentFrequency: activePaymentFrequency,
        customPaymentFrequency: activeCustomPaymentFrequency,
        rentalAmountHistory: [
          {
            amount: activeTotalRentalAmount,
            updatedBy: userName,
            updatedAt: nowIST(),
          },
        ],
      };
    } else {
      const existingTopLevelAmount = Number(
        media.rentalPayment.totalRentalAmount ?? 0,
      );

      if (activeTotalRentalAmount !== existingTopLevelAmount) {
        if (
          existingTopLevelAmount > 0 &&
          Array.isArray(media.landOwners) &&
          media.landOwners.length > 0
        ) {
          scaleLandOwnersForRentChange(
            media.landOwners,
            existingTopLevelAmount,
            activeTotalRentalAmount,
          );
          media.markModified("landOwners");
        }

        const rentalAmountHistory = (
          media.rentalPayment.rentalAmountHistory || []
        ).map((h) => (h.toObject ? h.toObject() : { ...h }));

        rentalAmountHistory.push({
          amount: activeTotalRentalAmount,
          // updatedBy: userName,
          updatedBy: `${userName} (Agreement Update)`,
          updatedAt: nowIST(),
        });

        // Sort rentalAmountHistory by updatedAt DESC
        rentalAmountHistory.sort((a, b) => b.updatedAt - a.updatedAt);

        media.rentalPayment.totalRentalAmount = activeTotalRentalAmount;
        media.rentalPayment.rentalAmountHistory = rentalAmountHistory;
        // NOTE: gstAmount, tdsAmount, netPayable, ownerPayments are intentionally
        // left untouched — they're recalculated elsewhere (e.g. appraisal flow).
      }
      media.rentalPayment.paymentFrequency = activePaymentFrequency;
      media.rentalPayment.customPaymentFrequency = activeCustomPaymentFrequency;
    }

    media.updatedAt = nowIST();
    await media.save({ timestamps: false });

    const saved = await MediaOnboarding.findById(media._id)
      .select("agreement agreementHistory rentalPayment")
      .lean();

    return successResponse(
      res,
      shouldCreateNewEntry
        ? "Agreement updated successfully and previous agreement moved to history"
        : "Agreement details updated successfully",
      saved,
      200,
    );
  } catch (error) {
    console.error("Error updating agreement:", error);
    return errorResponse(
      res,
      error.message || "Failed to update agreement",
      null,
      500,
    );
  }
};

const mediaList = async (req, res) => {
  try {
    const {
      pageNumber = 1,
      count = 10,
      mediaType,
      agreementStatus,
      city,
      status,
      search,
      landOwnerName,
      landOwnerMasterId,
    } = req.body;

    const pageNumbers = parseInt(pageNumber) || 1;
    const pageSize = parseInt(count) || 10;

    // ===============================
    // SEARCH FILTER
    // ===============================

    let searchFilter = {};

    if (search && search.trim() !== "") {
      const trimmedSearch = search.trim();
      const searchRegex = new RegExp(escapeRegex(trimmedSearch), "i");

      const orConditions = [
        { mediaId: searchRegex },
        { siteCode: searchRegex },
        { "mediaDetails.mediaCode": searchRegex },
        { "mediaDetails.mediaName": searchRegex },
        { "mediaDetails.mediaType": searchRegex },
        { "mediaDetails.state": searchRegex },
        { "mediaDetails.city": searchRegex },
        { "mediaDetails.location": searchRegex },
        { "landOwners.name": searchRegex },
        {
          $expr: {
            $regexMatch: {
              input: { $toString: "$_id" },
              regex: escapeRegex(trimmedSearch),
              options: "i",
            },
          },
        },
      ];

      if (mongoose.Types.ObjectId.isValid(trimmedSearch)) {
        orConditions.push({ _id: new mongoose.Types.ObjectId(trimmedSearch) });
      }

      searchFilter = { $or: orConditions };
    }

    // ===============================
    // COMBINED FILTER
    // ===============================

    const filter = {};
    if (city) filter["mediaDetails.city"] = Array.isArray(city) ? { $in: city } : city;
    if (mediaType) {
      filter["mediaDetails.mediaType"] = Array.isArray(mediaType)
        ? { $in: mediaType }
        : mediaType;
    }
if (landOwnerMasterId) {
      const idList = Array.isArray(landOwnerMasterId)
        ? landOwnerMasterId
        : [landOwnerMasterId];
      const validIds = idList
        .filter((id) => mongoose.Types.ObjectId.isValid(id))
        .map((id) => new mongoose.Types.ObjectId(id));

      if (validIds.length > 0) {
        filter["landOwners.landOwnerMasterId"] = { $in: validIds };
      }
    } else if (landOwnerName) {
      const nameList = Array.isArray(landOwnerName)
        ? landOwnerName
        : [landOwnerName];

      filter["landOwners.name"] = {
        $in: nameList.map((n) => new RegExp(escapeRegex(n.trim()), "i")),
      };
    }
    // ── STATUS FILTER ──────────────────────────────────────────
    // 1 / 2 / 3  -> plain `status` field (unchanged legacy behavior)
    // 4          -> virtual status, maps to agreement.status === 2
    // 5          -> virtual status, maps to agreement.status === 3
    // ── STATUS FILTER ──────────────────────────────────────────
    // 1 / 2 / 3  -> plain `status` field (1=Active, 2=Inactive, 3=Pending)
    // 4          -> virtual status, maps to agreement.status === 2 (Expiring)
    // 5          -> virtual status, maps to agreement.status === 3 (Expired)
    // 6          -> virtual status, maps to agreement.agreementStatus === 2 (Draft)
    if (status !== undefined && status !== null && status !== "") {
      const statusArray = Array.isArray(status) ? status : [status];
      const statusNums = statusArray.map(Number);

      const regularStatuses = statusNums.filter(
        (s) => s !== 4 && s !== 5 && s !== 6,
      );
      const orConditions = [];

      if (regularStatuses.length > 0) {
        orConditions.push({ "mediaDetails.status": { $in: regularStatuses } });
      }
      if (statusNums.includes(4)) {
        orConditions.push({ "agreement.status": 2 });
      }
      if (statusNums.includes(5)) {
        orConditions.push({ "agreement.status": 3 });
      }
      if (statusNums.includes(6)) {
        orConditions.push({ "agreement.agreementStatus": 2 });
      }

      if (orConditions.length === 1) {
        // only one condition type selected — apply directly, no $or needed
        Object.assign(filter, orConditions[0]);
      } else if (orConditions.length > 1) {
        // mixed selection (e.g. status = [1, 4]) — match either
        filter.$or = orConditions;
      }
    }

    // ── AGREEMENT STATUS FILTER ────────────────────────────────
    // 1 / 2 / 3  -> agreement.status === 1 (Active), 2 (Expiring), 3 (Expired)
    // 4          -> virtual agreementStatus, maps to agreement.agreementStatus === 2 (Draft)
    if (
      agreementStatus !== undefined &&
      agreementStatus !== null &&
      agreementStatus !== ""
    ) {
      const agStatusArray = Array.isArray(agreementStatus)
        ? agreementStatus
        : [agreementStatus];
      const agStatusNums = agStatusArray.map(Number);

      const regularAgStatuses = agStatusNums.filter((s) => s !== 4);
      const agOrConditions = [];

      if (regularAgStatuses.length > 0) {
        if (regularAgStatuses.length === 1) {
          agOrConditions.push({ "agreement.status": regularAgStatuses[0] });
        } else {
          agOrConditions.push({
            "agreement.status": { $in: regularAgStatuses },
          });
        }
      }
      if (agStatusNums.includes(4)) {
        agOrConditions.push({ "agreement.agreementStatus": 2 });
      }

      if (agOrConditions.length === 1) {
        Object.assign(filter, agOrConditions[0]);
      } else if (agOrConditions.length > 1) {
        if (filter.$or) {
          const existingOr = filter.$or;
          delete filter.$or;
          filter.$and = filter.$and || [];
          filter.$and.push({ $or: existingOr }, { $or: agOrConditions });
        } else {
          filter.$or = agOrConditions;
        }
      }
    }

    // Merge search + dropdown filters
    const combinedFilter =
      Object.keys(searchFilter).length > 0
        ? {
            $and: [
              searchFilter,
              ...(Object.keys(filter).length > 0 ? [filter] : []),
            ],
          }
        : filter;

    // ===============================
    // QUERY & PAGINATION
    // ===============================

    // ✅ Global totals for the system (Cannot reduce based on filter)
    const globalCounts = await MediaOnboarding.aggregate([
      {
        $group: {
          _id: null,
          siteCount: { $sum: 1 },
          faceCount: { $sum: { $size: { $ifNull: ["$mediaDetails", []] } } },
        },
      },
    ]);

    const siteCount = globalCounts[0]?.siteCount || 0;
    const totalCount = globalCounts[0]?.faceCount || 0;
    const totalFaces = totalCount;

    // ✅ Filtered count for pagination logic (Based on Sites)
    const filteredCount = await MediaOnboarding.countDocuments(combinedFilter);

    const mediaListData = await MediaOnboarding.find(combinedFilter)
      .sort({ updatedAt: -1 })
      .skip((pageNumbers - 1) * pageSize)
      .limit(pageSize)
      .lean();

    // ✅ Process each media item to provide aggregated summary fields
    mediaListData.forEach((item) => {
      const parentMediaId = String(item._id);
      item.mediaId = parentMediaId;
      if (Array.isArray(item.mediaDetails)) {
        item.siteCode = item.siteCode || item.mediaDetails[0]?.siteCode;
        // ✅ FIXED — Filter mediaDetails to only include Active (status 1) faces
        item.mediaDetails = item.mediaDetails.map((d) => ({
          ...d,
          mediaId: parentMediaId,
          siteCode: item.siteCode,
        }));

        item.mediaName = item.mediaDetails.map((d) => d.mediaName).join(", ");
        item.mediaCode = item.mediaDetails.map((d) => d.mediaCode).join(" / ");
        item.totalSqFt = item.mediaDetails.reduce((sum, d) => sum + (d.totalSqFt || 0), 0);
        item.mediaType = item.mediaDetails[0]?.mediaType;
        item.city = item.mediaDetails[0]?.city;
        item.district = item.mediaDetails[0]?.district; // ✅ NEW
        item.authorityType = item.mediaDetails[0]?.authorityType || ""; // ✅ NEW
        item.state = item.mediaDetails[0]?.state;
        item.location = item.mediaDetails[0]?.location;
        item.siteBillMode = item.mediaDetails[0]?.siteBillMode;
      }
      // ✅ NEW — response only: CMD appraisal holds / releases (POST
      // /admin/appraisal-hold) shown in rentalAmountHistory with their date
      // time and reason. Stored rent history is not changed.
      const appraisalHoldEvents = [];
      (item.rentalDue || []).forEach((e) => {
        const h = e.appraisalHold;
        if (!h || !h.heldAt) return;
        appraisalHoldEvents.push({
          amount: Number(h.rentWithoutAppraisal || 0),
          updatedBy: h.heldBy || "CMD",
          updatedAt: h.heldAt,
          type: "appraisalHold",
          reason: h.remark || "",
          dueMonth: e.dueMonth || "",
          appraisalAmount: Number(h.appraisalAmount || 0),
          rentWithAppraisal: Number(h.rentWithAppraisal || 0),
          holdStatus: Number(h.hold) === 1 ? "On Hold" : "Released",
        });
        if (Number(h.hold) !== 1 && h.releasedAt) {
          appraisalHoldEvents.push({
            amount: Number(h.rentWithAppraisal || 0),
            updatedBy: h.releasedBy || "CMD",
            updatedAt: h.releasedAt,
            type: "appraisalHoldReleased",
            reason: h.releaseReason || "", // ✅ CHANGED — the reason entered on release
            dueMonth: e.dueMonth || "",
            appraisalAmount: Number(h.appraisalAmount || 0),
            rentWithAppraisal: Number(h.rentWithAppraisal || 0),
            holdStatus: "Released",
          });
        }
      });
      // ✅ NEW — CMD TDS holds / releases (POST /admin/tds-hold) per landowner,
      // with the reason entered (response only)
      (item.landOwners || []).forEach((o) => {
        const t = o.tdsHoldDetail;
        if (!t || !t.heldAt) return;
        const siteRent = Number(item.rentalPayment?.totalRentalAmount || 0);
        appraisalHoldEvents.push({
          amount: siteRent,
          updatedBy: t.heldBy || "CMD",
          updatedAt: t.heldAt,
          type: "tdsHold",
          reason: t.remark || "",
          landOwnerId: o._id,
          landOwnerName: o.name || "",
          tdsAmountBeforeHold: Number(t.tdsAmountBeforeHold || 0),
          tdsAmount: 0,
          holdStatus: Number(o.tdsHold) === 1 ? "On Hold" : "Released",
        });
        if (Number(o.tdsHold) !== 1 && t.releasedAt) {
          appraisalHoldEvents.push({
            amount: siteRent,
            updatedBy: t.releasedBy || "CMD",
            updatedAt: t.releasedAt,
            type: "tdsHoldReleased",
            reason: t.releaseReason || "",
            landOwnerId: o._id,
            landOwnerName: o.name || "",
            tdsAmountBeforeHold: Number(t.tdsAmountBeforeHold || 0),
            tdsAmount: Number(o.tdsAmount || 0),
            holdStatus: "Released",
          });
        }
      });
      if (appraisalHoldEvents.length) {
        if (!item.rentalPayment) item.rentalPayment = {};
        item.rentalPayment.rentalAmountHistory = [
          ...(item.rentalPayment.rentalAmountHistory || []),
          ...appraisalHoldEvents,
        ];
      }
      if (item.rentalPayment?.rentalAmountHistory) {
        item.rentalPayment.rentalAmountHistory.sort(
          (a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0)
        );
      }
      // ✅ ADDED — ensure previousBillGenerateDate is present and CONSISTENT for display
      if (
        item.rentalPayment &&
        item.rentalPayment.lastBillPaidDate
      ) {
        const lp = new Date(item.rentalPayment.lastBillPaidDate);
        const freq = Number(item.rentalPayment.paymentFrequency || 1);
        const custom = Number(item.rentalPayment.customPaymentFrequency || 1);
        const map = { 1: 1, 2: 3, 3: 6, 4: 12, 5: 24 };
        const months = freq === 6 ? custom : (map[freq] || 1);

        const expectedPrev = new Date(lp);
        expectedPrev.setMonth(expectedPrev.getMonth() - months);

        // ✅ CLAMP — don't go before billingStartDate
        const anchor = item.rentalPayment.billingStartDate || item.rentalPayment.lastBillPaidDate;
        if (expectedPrev < new Date(anchor)) {
          item.rentalPayment.previousBillGenerateDate = anchor;
        } else {
          item.rentalPayment.previousBillGenerateDate = expectedPrev;
        }
      }
    });

    // ===============================
    // AGGREGATION FOR STATISTICS
    // ===============================

    // Get active face count
    const activeCountAgg = await MediaOnboarding.aggregate([
      { $unwind: "$mediaDetails" },
      { $match: { "mediaDetails.status": 1 } },
      { $count: "count" },
    ]);
    const activeCount = activeCountAgg[0]?.count || 0;

    // ✅ CHANGED — expired agreement SITE count from the real end date
    // (agreement.endDate before now), not the stored agreement.status (only
    // refreshed on save) and not per face.
    const agreementExpiredCount = await MediaOnboarding.countDocuments({
      "agreement.endDate": { $lt: new Date() },
    });

    const draftSitesCount = await MediaOnboarding.countDocuments({
      "agreement.agreementStatus": 2,
    });

    // Get total rental amounts from all documents
    const rentalAggregation = await MediaOnboarding.aggregate([
      {
        $group: {
          _id: null,
          totalRentalAmount: {
            $sum: "$rentalPayment.totalRentalAmount",
          },
          totalNetPayable: {
            $sum: "$rentalPayment.netPayable",
          },
        },
      },
    ]);

    const totalRentalAmount =
      rentalAggregation.length > 0 ? rentalAggregation[0].totalRentalAmount : 0;
    const totalNetPayable =
      rentalAggregation.length > 0 ? rentalAggregation[0].totalNetPayable : 0;

    // ===============================
    // FILTER OPTIONS (always from full collection)
    // ===============================

    const allData = await MediaOnboarding.find(
      {},
      "mediaDetails.city mediaDetails.mediaType mediaDetails.status landOwners.name",
    ).lean();

    const cityFilter = [...new Set(allData.flatMap((item) => (item.mediaDetails || []).map(d => d.city)))].filter(
      Boolean,
    );
    const mediaTypeFilter = [
      ...new Set(allData.flatMap((item) => (item.mediaDetails || []).map(d => d.mediaType))),
    ].filter(Boolean);
const allLandOwnersForNameFilter = await LandOwnerMaster.find({})
  .select("name updatedAt")
  .sort({ updatedAt: -1 })
  .lean();

const landOwnerNameFilter = allLandOwnersForNameFilter.map((item) => ({
  id: item._id,
  name: item.name,
}));
    // ✅ NEW — response only: each site's landOwners[] item gets its master's
    // bankAccounts[] (all accounts of that landowner, for the bank dropdown).
    // One batched read for the current page; stored data is never changed.
    {
      const masterIds = [
        ...new Set(
          mediaListData.flatMap((item) =>
            (item.landOwners || []).map((o) => o.landOwnerMasterId && String(o.landOwnerMasterId)).filter(Boolean),
          ),
        ),
      ].filter((id) => mongoose.Types.ObjectId.isValid(id));
      const masters = masterIds.length
        ? await LandOwnerMaster.find({ _id: { $in: masterIds } }).select("bankAccounts").lean()
        : [];
      const accountsByMaster = new Map(masters.map((m) => [String(m._id), m.bankAccounts || []]));
      mediaListData.forEach((item) =>
        (item.landOwners || []).forEach((o) => {
          o.bankAccounts = o.landOwnerMasterId ? accountsByMaster.get(String(o.landOwnerMasterId)) || [] : [];
        }),
      );
    }
    return successResponse(
      res,
      "Media list fetched successfully",
      {
        pageNumber: pageNumbers,
        count: pageSize,
        totalCount, // Global total Faces (e.g., 422)
        totalSites: siteCount, // Global total Sites (e.g., 420)
        totalFaces, // Alias for totalCount
        filteredCount, // Current filtered Sites count
        totalPages: Math.ceil(filteredCount / pageSize),
        cityFilter,
        mediaTypeFilter,
        landOwnerNameFilter,
        mediaList: mediaListData,
        // New keys added:
        activeCount,
        agreementExpiredCount,
        draftCount: draftSitesCount,
        draftSitesCount,
        totalRentalAmount,
        totalNetPayable,
      },
      200,
    );
  } catch (error) {
    return errorResponse(res, error.message, null, 400);
  }
};
const getMediaById = async (req, res) => {
  try {
    const { mediaId } = req.query; // Using query parameter

    // Validate ID
    if (!mediaId) {
      return errorResponse(res, "Media ID is required", null, 400);
    }

    // Find media by ID
    const mediaData = await MediaOnboarding.findById(mediaId).lean();

    // Check if media exists
    if (!mediaData) {
      return errorResponse(res, "Media not found", null, 404);
    }
const parentMediaId = String(mediaData._id);
mediaData.mediaId = parentMediaId;

    // ✅ Aggregated summary fields
    if (Array.isArray(mediaData.mediaDetails)) {
      mediaData.siteCode = mediaData.siteCode || mediaData.mediaDetails[0]?.siteCode;
      mediaData.mediaDetails = mediaData.mediaDetails.map((d) => ({
        ...d,
        mediaId: parentMediaId,
        siteCode: mediaData.siteCode,
      }));
      mediaData.mediaName = mediaData.mediaDetails.map((d) => d.mediaName).join(", ");
      mediaData.mediaCode = mediaData.mediaDetails.map((d) => d.mediaCode).join(" / ");
      mediaData.totalSqFt = mediaData.mediaDetails.reduce((sum, d) => sum + (d.totalSqFt || 0), 0);
      mediaData.mediaType = mediaData.mediaDetails[0]?.mediaType;
      mediaData.city = mediaData.mediaDetails[0]?.city;
      mediaData.district = mediaData.mediaDetails[0]?.district; // ✅ NEW
      mediaData.authorityType = mediaData.mediaDetails[0]?.authorityType || ""; // ✅ NEW
      mediaData.state = mediaData.mediaDetails[0]?.state;
      mediaData.location = mediaData.mediaDetails[0]?.location;
      mediaData.siteBillMode = mediaData.mediaDetails[0]?.siteBillMode;
    }

    // ✅ Sort rentalAmountHistory by updatedAt DESC
    if (mediaData.rentalPayment?.rentalAmountHistory) {
      mediaData.rentalPayment.rentalAmountHistory.sort(
        (a, b) => b.updatedAt - a.updatedAt
      );
    }

    // ✅ ADDED — ensure previousBillGenerateDate is present and CONSISTENT for display
    if (
      mediaData.rentalPayment &&
      mediaData.rentalPayment.lastBillPaidDate
    ) {
      const lp = new Date(mediaData.rentalPayment.lastBillPaidDate);
      const freq = Number(mediaData.rentalPayment.paymentFrequency || 1);
      const custom = Number(mediaData.rentalPayment.customPaymentFrequency || 1);
      const map = { 1: 1, 2: 3, 3: 6, 4: 12, 5: 24 };
      const months = freq === 6 ? custom : (map[freq] || 1);

      const expectedPrev = new Date(lp);
      expectedPrev.setMonth(expectedPrev.getMonth() - months);

      // ✅ CLAMP — don't go before billingStartDate
      const anchor = mediaData.rentalPayment.billingStartDate || mediaData.rentalPayment.lastBillPaidDate;
      if (expectedPrev < new Date(anchor)) {
        mediaData.rentalPayment.previousBillGenerateDate = anchor;
      } else {
        mediaData.rentalPayment.previousBillGenerateDate = expectedPrev;
      }
    }

    // Return success response with media data
    return successResponse(
      res,
      "Media details fetched successfully",
      {
        media: mediaData,
      },
      200,
    );
  } catch (error) {
    // Handle invalid ObjectId format
    if (error.name === "CastError" && error.kind === "ObjectId") {
      return errorResponse(res, "Invalid media ID format", null, 400);
    }
    return errorResponse(res, error.message, null, 400);
  }
};

// Excel Upload
const COLUMN_MAP = {
  state: "state",
  city: "city",
  district: "district", // ✅ NEW — optional
  "media name": "mediaName",
  "media code": "mediaCode",
  "media type": "mediaType",
  width: "width",
  hight: "height",
  height: "height",
  "site code": "siteCode",
};
const uploadExcel = async (req, res) => {
  try {
    if (!req.file) {
      return res
        .status(400)
        .json({ success: false, message: "No file uploaded." });
    }

    const workbook = XLSX.read(req.file.buffer, { type: "buffer" });
    const sheetName = workbook.SheetNames[0];
    const sheet = workbook.Sheets[sheetName];
    const rows = XLSX.utils.sheet_to_json(sheet, { defval: null });

    if (!rows.length) {
      return res
        .status(400)
        .json({ success: false, message: "Excel sheet is empty." });
    }

    const results = { inserted: 0, skipped: 0, errors: [] };
    const bulkOps = [];
    const today = nowIST();

    // ────────────────────────────────────────────────────────────

    // ── STEP 1: Map + validate every row, then GROUP by Site Code ──
    const groups = new Map(); // siteCode -> { details: [], excelRows: [] }

    for (const [index, row] of rows.entries()) {
      const excelRow = index + 2;
      const mapped = {};

      // ✅ Robust case-insensitive header matching
      Object.keys(row).forEach((excelKey) => {
        const normalizedKey = excelKey.trim().toLowerCase();
        const schemaField = COLUMN_MAP[normalizedKey];
        if (schemaField && row[excelKey] !== undefined && row[excelKey] !== null) {
          mapped[schemaField] = row[excelKey];
        }
      });

      mapped.mediaName = mapped.mediaName || `Media-${excelRow}`;

      const missing = [];
      if (!mapped.mediaCode) missing.push("Media Code");
      if (!mapped.mediaName) missing.push("Media Name");
      if (!mapped.state) missing.push("State");
      if (!mapped.city) missing.push("City");
      if (!mapped.width) missing.push("Width");
      if (!mapped.height) missing.push("Height");
      if (!mapped.mediaType) missing.push("Media Type");

      if (missing.length) {
        results.errors.push({
          row: excelRow,
          reason: `Missing: ${missing.join(", ")}`,
        });
        results.skipped++;
        continue;
      }

      const mediaDetail = {
        _id: new mongoose.Types.ObjectId(), // pipeline updates add no _id; without it the face cannot be selected
        mediaCode: mapped.mediaCode,
        mediaName: mapped.mediaName,
        mediaType: mapped.mediaType,
        state: mapped.state,
        city: mapped.city,
        district: mapped.district ? String(mapped.district).trim() : "", // ✅ NEW — optional
        location: mapped.location || "",
        width: Math.floor(Number(mapped.width) || 0),
        height: Math.floor(Number(mapped.height) || 0),
        status: 2,          // ✅ explicit — pipeline updates skip schema defaults entirely
  siteBillMode: null, 
      };
      mediaDetail.totalSqFt = mediaDetail.width * mediaDetail.height;

      // Rows without a Site Code fall back to their own mediaCode,
      // so they still become a standalone document (1 object in the array).
      const siteCode = mapped.siteCode || mapped.mediaCode;

      if (!groups.has(siteCode)) {
        groups.set(siteCode, { details: [], excelRows: [] });
      }
      groups.get(siteCode).details.push(mediaDetail);
      groups.get(siteCode).excelRows.push(excelRow);
    }

    // ── STEP 2: Guard against duplicate mediaCode WITHIN the same group ──
    for (const [siteCode, group] of groups) {
      const seen = new Set();
      const deduped = [];
      for (let i = 0; i < group.details.length; i++) {
        const code = group.details[i].mediaCode;
        if (seen.has(code)) {
          results.errors.push({
            row: group.excelRows[i],
            reason: `Duplicate Media Code "${code}" within Site Code "${siteCode}"`,
          });
          results.skipped++;
          continue;
        }
        seen.add(code);
        deduped.push(group.details[i]);
      }
      group.details = deduped;
    }

    // ── STEP 3: One bulk op per GROUP — append into mediaDetails, never overwrite ──
    let groupIdx = 0;
    const groupCount = groups.size;
    for (const [siteCode, group] of groups) {
      if (!group.details.length) continue;

      const newDetailCodes = group.details.map((d) => d.mediaCode);
      const firstRow = group.excelRows[0];

      // To preserve Excel order in a DESCENDING list (updatedAt: -1),
      // the first site in Excel (groupIdx 0) gets the largest offset
      // so it has the latest timestamp.
      const timestamp = new Date(today.getTime() + (groupCount - groupIdx));

      bulkOps.push({
        updateOne: {
          filter: {
            $or: [
              { siteCode: siteCode },
              { "mediaDetails.mediaCode": { $in: newDetailCodes } },
            ],
          },
          update: [
            // STAGE 1: compute the merged array, but stash it in a TEMP field
            {
              $set: {
                siteCode: siteCode,
                excelRowNumber: firstRow,
                createdAt: { $ifNull: ["$createdAt", timestamp] },
                _mergedDetails: {
                  $let: {
                    vars: {
                      existing: { $cond: [{ $isArray: "$mediaDetails" }, "$mediaDetails", []] },
                    },
                    in: {
                      $concatArrays: [
                        {
                          $map: {
                            input: "$$existing",
                            as: "e",
                            in: {
                              $let: {
                                vars: {
                                  match: {
                                    $first: {
                                      $filter: {
                                        input: group.details,
                                        as: "d",
                                        cond: { $eq: ["$$d.mediaCode", "$$e.mediaCode"] },
                                      },
                                    },
                                  },
                                },
                                // a face uploaded again keeps its _id (EB lines, licenses and bills point to it)
                                in: { $mergeObjects: [{ $ifNull: ["$$match", "$$e"] }, { _id: { $ifNull: ["$$e._id", "$$match._id"] } }] },
                              },
                            },
                          },
                        },
                        {
                          $filter: {
                            input: group.details,
                            as: "d",
                            cond: {
                              $not: [
                                {
                                  $in: [
                                    "$$d.mediaCode",
                                    { $map: { input: "$$existing", as: "e", in: "$$e.mediaCode" } },
                                  ],
                                },
                              ],
                            },
                          },
                        },
                      ],
                    },
                  },
                },
              },
            },
            // STAGE 2: Apply the merge and update timestamp
            {
              $set: {
                updatedAt: timestamp,
                mediaDetails: "$_mergedDetails",
              },
            },
            // STAGE 3: drop the temp field
            { $unset: "_mergedDetails" },
          ],
          upsert: true,
        },
      });
      groupIdx++;
    }

    if (bulkOps.length) {
  try {
    const bulkResult = await MediaOnboarding.bulkWrite(bulkOps, {
      ordered: false,
      timestamps: false,
    });
    results.inserted = bulkResult.upsertedCount;
    results.skipped += bulkResult.matchedCount;
  } catch (bulkErr) {
    // With ordered:false, Mongo still attempts every op — failures land here
    // instead of aborting the whole batch.
    if (bulkErr.writeErrors) {
      for (const we of bulkErr.writeErrors) {
        results.errors.push({
          reason: `DB error: ${we.errmsg}`,
          op: we.op,
        });
        results.skipped++;
      }
      results.inserted = bulkErr.result?.nUpserted ?? 0;
    } else {
      throw bulkErr; // unrecognized error shape — let outer catch handle it
    }
  }
}

    let totalFaces = 0;
    groups.forEach((g) => {
      totalFaces += g.details.length;
    });

    return res.status(200).json({
      success: true,
      message: `Upload complete. Total Faces: ${totalFaces}, Sites: ${results.inserted + results.skipped}. (Inserted: ${results.inserted}, Updated/Matched: ${results.skipped})`,
      details: { ...results, totalFaces },
    });
  } catch (err) {
    console.error("Excel upload error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};
// const uploadExcel = async (req, res) => {
//   try {
//     if (!req.file) {
//       return res
//         .status(400)
//         .json({ success: false, message: "No file uploaded." });
//     }

//     const workbook = XLSX.read(req.file.buffer, { type: "buffer" });
//     const sheetName = workbook.SheetNames[0];
//     const sheet = workbook.Sheets[sheetName];
//     const rows = XLSX.utils.sheet_to_json(sheet, { defval: null });

//     if (!rows.length) {
//       return res
//         .status(400)
//         .json({ success: false, message: "Excel sheet is empty." });
//     }

//     const results = { inserted: 0, skipped: 0, errors: [] };
//     const bulkOps = [];

//     // ── Generate starting mediaId counter ONCE before the loop ──
//     const today = nowIST();
//     const prefix = `${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, "0")}${String(today.getDate()).padStart(2, "0")}`;

//     const lastMedia = await MediaOnboarding.findOne({
//       mediaId: { $regex: `^${prefix}MED#` },
//     })
//       .sort({ mediaId: -1 })
//       .limit(1);

//     let nextNumber = 1;
//     if (lastMedia) {
//       const match = lastMedia.mediaId.match(/#(\d+)$/);
//       if (match) nextNumber = parseInt(match[1]) + 1;
//     }
//     // ────────────────────────────────────────────────────────────

//     for (const [index, row] of rows.entries()) {
//       const excelRow = index + 2;
//       const mapped = {};

//       // ✅ Robust case-insensitive header matching
//       Object.keys(row).forEach((excelKey) => {
//         const normalizedKey = excelKey.trim().toLowerCase();
//         const schemaField = COLUMN_MAP[normalizedKey];
//         if (schemaField && (row[excelKey] !== undefined && row[excelKey] !== null)) {
//           mapped[schemaField] = row[excelKey];
//         }
//       });

//       mapped.mediaName = mapped.mediaName || `Media-${excelRow}`;

//       const missing = [];
//       if (!mapped.mediaCode) missing.push("Media Code");
//       if (!mapped.mediaName) missing.push("Media Name");
//       if (!mapped.state) missing.push("State");
//       if (!mapped.city) missing.push("City");
//       if (!mapped.width) missing.push("Width");
//       if (!mapped.height) missing.push("Height");
//       if (!mapped.mediaType) missing.push("Media Type");

//       if (missing.length) {
//         results.errors.push({
//           row: excelRow,
//           reason: `Missing: ${missing.join(", ")}`,
//         });
//         results.skipped++;
//         continue;
//       }

//       const mediaDetail = {
//         mediaCode: mapped.mediaCode,
//         mediaName: mapped.mediaName,
//         mediaType: mapped.mediaType,
//         state: mapped.state,
//         city: mapped.city,
//         location: mapped.location || "",
//         width: Math.floor(Number(mapped.width) || 0),
//         height: Math.floor(Number(mapped.height) || 0),
//       };
//       mediaDetail.totalSqFt = mediaDetail.width * mediaDetail.height;

//       const mediaDocData = {
//         mediaId: `${prefix}MED#${nextNumber}`,
//         mediaDetails: [mediaDetail],
//         excelRowNumber: excelRow,
//         createdAt: new Date(today.getTime() + (rows.length - index)),
//         updatedAt: new Date(today.getTime() + (rows.length - index)),
//       };

//       nextNumber++;

//       bulkOps.push({
//         updateOne: {
//           filter: { "mediaDetails.mediaCode": mapped.mediaCode },
//           update: {
//             $set: {
//               ...mediaDocData,
//             },
//           },
//           upsert: true,
//         },
//       });
//     }

//     if (bulkOps.length) {
//       const bulkResult = await MediaOnboarding.bulkWrite(bulkOps, {
//         ordered: false,
//         timestamps: false,
//       });
//       results.inserted = bulkResult.upsertedCount;
//       results.skipped += bulkResult.matchedCount;
//     }

//     return res.status(200).json({
//       success: true,
//       message: `Upload complete. Inserted: ${results.inserted}, Skipped (duplicate/error): ${results.skipped}`,
//       details: results,
//     });
//   } catch (err) {
//     console.error("Excel upload error:", err);
//     return res.status(500).json({ success: false, message: err.message });
//   }
// };
// ─────────────────────────────────────────────────────────────
// AUTO-APPLY DUE APPRAISALS (daily cron + server startup)
// Adds a CURRENT-month appraisal to totalRentalAmount automatically,
// without anyone opening/saving the record (e.g. appraisal on
// 05.10.2026 → applied on 01.10.2026). Reuses the same helpers as the
// update API, and only touches records whose current-month appraisal is
// scheduled but NOT yet added to the rent — so it can never add twice.
// ─────────────────────────────────────────────────────────────
const applyDueAppraisals = async () => {
  const SYSTEM_USER = "System";
  const currentMonth = thisMonthKey();
  const result = { checked: 0, applied: 0, failed: 0, details: [] };

  const candidates = await MediaOnboarding.find({
    "appraisal.applicable": 1,
    "appraisal.history.0": { $exists: true },
  });

  for (const media of candidates) {
    result.checked++;
    try {
      if (Number(media.appraisal?.appraisalHold) === 1) continue;

      const rent = Number(media.rentalPayment?.totalRentalAmount || 0);
      const latestDue = (media.appraisal.history || [])
        .filter(
          (h) => h.appraisalDate && monthKey(h.appraisalDate) <= currentMonth,
        )
        .sort((a, b) => new Date(b.appraisalDate) - new Date(a.appraisalDate))[0];

      // Only a current-month appraisal that is still pending: the rent is
      // exactly the pre-appraisal rent the entry was scheduled on.
      const isPendingCurrentMonthAppraisal =
        latestDue &&
        monthKey(latestDue.appraisalDate) === currentMonth &&
        !latestDue.isAnchorEntry &&
        Number(latestDue.appraisalAmount || 0) > 0 &&
        Number(latestDue.newRent || 0) !== rent &&
        Number(latestDue.previousRent || 0) === rent;

      if (!isPendingCurrentMonthAppraisal) continue;

      const existing = media.toObject();
      const mediaData = media.toObject();

      // Same steps as the update API (Step 3 onwards)
      applyAppraisalRentIfDuent(mediaData, existing, SYSTEM_USER, false);
      mediaData.appraisal.history = autoScheduleFutureAppraisalEntries(
        mediaData.appraisal.history,
        SYSTEM_USER,
      );
      recomputeAppraisalSummary(
        mediaData.appraisal,
        Number(mediaData.rentalPayment.totalRentalAmount),
      );

      if (mediaData.agreement) {
        const pf = mediaData.rentalPayment.paymentFrequency || 1;
        mediaData.agreement.rentalPayment = {
          totalRentalAmount: mediaData.rentalPayment.totalRentalAmount || 0,
          paymentFrequency: pf,
          ...(pf === 6 && mediaData.rentalPayment.customPaymentFrequency
            ? {
                customPaymentFrequency: Number(
                  mediaData.rentalPayment.customPaymentFrequency,
                ),
              }
            : {}),
        };
      }
      handleAgreementHistory(mediaData, existing, SYSTEM_USER);

      media.rentalPayment = mediaData.rentalPayment;
      media.landOwners = mediaData.landOwners;
      media.appraisal = mediaData.appraisal;
      media.agreement = mediaData.agreement;
      media.agreementHistory = mediaData.agreementHistory;
      media.updatedAt = nowIST();
      await media.save({ timestamps: false });
      await generateMissedEntriesForMedia(media, SYSTEM_USER);

      const saved = (await MediaOnboarding.findById(media._id)).toObject({
        virtuals: true,
      });
      for (const savedOwner of saved.landOwners || []) {
        if (savedOwner.landOwnerMasterId) {
          await correctLinkedSiteAmounts(
            savedOwner.landOwnerMasterId,
            saved._id,
            savedOwner,
            null,
          );
        }
      }

      result.applied++;
      result.details.push({
        mediaId: media._id,
        appraisalDate: dateString(latestDue.appraisalDate),
        oldRent: rent,
        newRent: Number(saved.rentalPayment?.totalRentalAmount || 0),
      });
    } catch (err) {
      result.failed++;
      result.details.push({ mediaId: media._id, error: err.message });
    }
  }

  return result;
};

const syncBillingCyclesNow = async (req, res) => {
  try {
    const result = await MediaOnboarding.syncBillingCycles();
    return successResponse(res, "Billing cycles synced", result, 200);
  } catch (error) {
    return errorResponse(res, "Failed to sync billing cycles", { error: error.message }, 500);
  }
};
// ─────────────────────────────────────────────────────────────
// ✅ NEW — DELETE MEDIA (by mediaId)
// Permanently deletes the media and cleans every record that points to it:
//   • LandOwnerMaster.linkedSites (site totals recalculated)
//   • OverDueHistory + CmdNotification of this media
// The links are cleaned first and the media is deleted last.
// ─────────────────────────────────────────────────────────────
const deleteMedia = async (req, res) => {
  try {
    const mediaId = req.body?.mediaId || req.params?.mediaId;
    if (!mediaId || !mongoose.Types.ObjectId.isValid(mediaId)) {
      return errorResponse(res, "A valid mediaId is required", null, 400);
    }

    const media = await MediaOnboarding.findById(mediaId)
      .select("mediaDetails.mediaCode mediaDetails.mediaName landOwners.landOwnerMasterId landOwners.name")
      .lean();
    if (!media) {
      return errorResponse(res, "Media not found with this ID", null, 404);
    }

    // 1) Landowner masters linked to this media (from the media AND from any
    //    master whose linkedSites still point to it)
    const masterIds = new Set(
      (media.landOwners || []).map((o) => o.landOwnerMasterId).filter(Boolean).map(String),
    );
    const mastersWithLink = await LandOwnerMaster.find({ "linkedSites.mediaId": media._id }).select("_id").lean();
    mastersWithLink.forEach((m) => masterIds.add(String(m._id)));
    for (const masterId of masterIds) {
      await removeLinkedSiteFromMaster(masterId, media._id);
    }

    // 2) Records of this media in other collections
    const OverDueHistory = require("../../../models/Admin/MediaOnboardingSchema/OverDueHistorySchema");
    const CmdNotification = require("../../../models/Admin/NotificationSchema/CmdNotificationSchema");
    const overDueResult = await OverDueHistory.deleteMany({ mediaId: media._id });
    const notificationResult = await CmdNotification.deleteMany({ mediaId: media._id });

    // 3) The media itself
    await MediaOnboarding.deleteOne({ _id: media._id });

    return successResponse(res, "Media deleted successfully", {
      mediaId: media._id,
      mediaCode: (media.mediaDetails || []).map((d) => d.mediaCode).join(" / "),
      mediaName: (media.mediaDetails || []).map((d) => d.mediaName).join(", "),
      landOwnersUnlinked: masterIds.size,
      overDueHistoryDeleted: overDueResult.deletedCount || 0,
      notificationsDeleted: notificationResult.deletedCount || 0,
    }, 200);
  } catch (error) {
    return errorResponse(res, error.message, null, 400);
  }
};

const checkMediaCode = async (req, res) => {
  try {
    const mediaCode = req.body.mediaCode !== undefined ? req.body.mediaCode : req.query.mediaCode;
    const mediaId = req.body.mediaId !== undefined ? req.body.mediaId : req.query.mediaId;

    if (!mediaCode || String(mediaCode).trim() === "") {
      return successResponse(res, "Media code is required", { exists: false, available: true });
    }

    const code = String(mediaCode).trim();
    const escapeRegExp = (string) => string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`^${escapeRegExp(code)}$`, "i");

    const query = {
      $or: [
        { mediaCode: regex },
        { "mediaDetails.mediaCode": regex }
      ]
    };

    if (mediaId && mongoose.Types.ObjectId.isValid(mediaId)) {
      query._id = { $ne: new mongoose.Types.ObjectId(mediaId) };
    }

    const existing = await MediaOnboarding.findOne(query).select("_id mediaCode mediaDetails.mediaCode");

    const exists = !!existing;
    return successResponse(res, exists ? "Media code already exists" : "Media code is available", {
      exists,
      available: !exists,
      mediaCode: code,
    });
  } catch (error) {
    return errorResponse(res, error.message, null, 500);
  }
};

module.exports = {
  mediaOnboarding,
  mediaList,
  uploadExcel,
  updateAgreement,
  getMediaById,
  syncBillingCyclesNow,
  applyDueAppraisals,
  deleteMedia, // ✅ NEW
  checkMediaCode, // ✅ NEW
  recomputeAppraisalSummary, // ✅ NEW — used by the appraisal hold release (date shift)
  handleAppraisalLogic, // exported for the appraisal revision tests
  recordAppraisalRevision, // exported for the appraisal revision tests
};
