const mongoose = require("mongoose");
const Media = require("../../../models/Admin/MediaOnboardingSchema/MediaOnboardingSchema");
const XLSX = require("xlsx-js-style");
const zlib = require("zlib");
const { successResponse, errorResponse } = require("../../../utils/response");
const { getRentForDueDate, mediaAsOfDate } = require("../../../utils/appraisalRent");
const {
  getAllDueCycles,
  resolveExpectedGstForCycle,
} = require("./LedgerNew2Controller");

// Helper function to calculate CRC32 of a Buffer
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let j = 0; j < 8; j++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ -1) >>> 0;
}

/**
 * Injects <pane ySplit="N"/> into sheet1.xml of the generated XLSX ZIP buffer
 * to ensure freeze panes work reliably in MS Excel, Google Sheets, and LibreOffice.
 */
// ✅ NEW — freezeCols (optional, default 0 = rows only, unchanged): also keeps
// the first N columns fixed while scrolling right
function freezeHeaderInXlsxBuffer(buf, freezeRows = 3, freezeCols = 0) {
  try {
    let eocdPos = buf.length - 22;
    while (eocdPos >= 0) {
      if (buf[eocdPos] === 0x50 && buf[eocdPos+1] === 0x4b && buf[eocdPos+2] === 0x05 && buf[eocdPos+3] === 0x06) {
        break;
      }
      eocdPos--;
    }

    if (eocdPos < 0) return buf;

    const cdCount = buf.readUInt16LE(eocdPos + 10);
    const cdOffset = buf.readUInt32LE(eocdPos + 16);

    const entries = [];
    let cdPos = cdOffset;

    for (let i = 0; i < cdCount; i++) {
      if (buf[cdPos] !== 0x50 || buf[cdPos+1] !== 0x4b || buf[cdPos+2] !== 0x01 || buf[cdPos+3] !== 0x02) {
        break;
      }

      const compMethod = buf.readUInt16LE(cdPos + 10);
      const crc = buf.readUInt32LE(cdPos + 16);
      const compSize = buf.readUInt32LE(cdPos + 20);
      const uncompSize = buf.readUInt32LE(cdPos + 24);
      const fnLen = buf.readUInt16LE(cdPos + 28);
      const extraLen = buf.readUInt16LE(cdPos + 30);
      const commentLen = buf.readUInt16LE(cdPos + 32);
      const localOffset = buf.readUInt32LE(cdPos + 42);

      const fn = buf.toString("utf8", cdPos + 46, cdPos + 46 + fnLen);

      const localFnLen = buf.readUInt16LE(localOffset + 26);
      const localExtraLen = buf.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + localFnLen + localExtraLen;
      const rawData = buf.subarray(dataStart, dataStart + compSize);

      entries.push({
        fn,
        compMethod,
        crc,
        compSize,
        uncompSize,
        data: rawData,
        extra: buf.subarray(localOffset + 30 + localFnLen, dataStart),
        cdExtra: buf.subarray(cdPos + 46 + fnLen, cdPos + 46 + fnLen + extraLen),
        cdComment: buf.subarray(cdPos + 46 + fnLen + extraLen, cdPos + 46 + fnLen + extraLen + commentLen),
      });

      cdPos += 46 + fnLen + extraLen + commentLen;
    }

    // ✅ CHANGED — freeze the header on every sheet (Paid + Unpaid), not only sheet1
    const sheetEntries = entries.filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/.test(e.fn));
    if (!sheetEntries.length) return buf;

    for (const sheetEntry of sheetEntries) {
      let xmlStr;
      if (sheetEntry.compMethod === 8) {
        xmlStr = zlib.inflateRawSync(sheetEntry.data).toString("utf8");
      } else {
        xmlStr = sheetEntry.data.toString("utf8");
      }

      const paneXml = freezeCols > 0
        ? `<pane xSplit="${freezeCols}" ySplit="${freezeRows}" topLeftCell="${String.fromCharCode(65 + freezeCols)}${freezeRows + 1}" activePane="bottomRight" state="frozen"/><selection pane="bottomRight"/>`
        : `<pane ySplit="${freezeRows}" topLeftCell="A${freezeRows + 1}" activePane="bottomLeft" state="frozen"/>`;
      let modifiedXml;
      if (xmlStr.includes("</sheetView>")) {
        modifiedXml = xmlStr.replace("</sheetView>", `${paneXml}</sheetView>`);
      } else {
        modifiedXml = xmlStr.replace(/<sheetView([^/>]*)\/>/, `<sheetView$1>${paneXml}</sheetView>`);
      }

      const newXmlBuf = Buffer.from(modifiedXml, "utf8");
      const newCompBuf = zlib.deflateRawSync(newXmlBuf);

      sheetEntry.compMethod = 8;
      sheetEntry.crc = crc32(newXmlBuf);
      sheetEntry.compSize = newCompBuf.length;
      sheetEntry.uncompSize = newXmlBuf.length;
      sheetEntry.data = newCompBuf;
    }

    const localParts = [];
    const cdParts = [];
    let currentOffset = 0;

    for (const entry of entries) {
      const fnBuf = Buffer.from(entry.fn, "utf8");
      const localHeader = Buffer.alloc(30);

      localHeader.writeUInt32LE(0x04034b50, 0);
      localHeader.writeUInt16LE(20, 4);
      localHeader.writeUInt16LE(0, 6);
      localHeader.writeUInt16LE(entry.compMethod, 8);
      localHeader.writeUInt16LE(0, 10);
      localHeader.writeUInt16LE(0, 12);
      localHeader.writeUInt32LE(entry.crc, 14);
      localHeader.writeUInt32LE(entry.compSize, 18);
      localHeader.writeUInt32LE(entry.uncompSize, 22);
      localHeader.writeUInt16LE(fnBuf.length, 26);
      localHeader.writeUInt16LE(entry.extra.length, 28);

      const entryLocalOffset = currentOffset;
      localParts.push(localHeader, fnBuf, entry.extra, entry.data);
      currentOffset += localHeader.length + fnBuf.length + entry.extra.length + entry.data.length;

      const cdHeader = Buffer.alloc(46);
      cdHeader.writeUInt32LE(0x02014b50, 0);
      cdHeader.writeUInt16LE(20, 4);
      cdHeader.writeUInt16LE(20, 6);
      cdHeader.writeUInt16LE(0, 8);
      cdHeader.writeUInt16LE(entry.compMethod, 10);
      cdHeader.writeUInt16LE(0, 12);
      cdHeader.writeUInt16LE(0, 14);
      cdHeader.writeUInt32LE(entry.crc, 16);
      cdHeader.writeUInt32LE(entry.compSize, 20);
      cdHeader.writeUInt32LE(entry.uncompSize, 24);
      cdHeader.writeUInt16LE(fnBuf.length, 28);
      cdHeader.writeUInt16LE(entry.cdExtra.length, 30);
      cdHeader.writeUInt16LE(entry.cdComment.length, 32);
      cdHeader.writeUInt16LE(0, 34);
      cdHeader.writeUInt16LE(0, 36);
      cdHeader.writeUInt32LE(0, 38);
      cdHeader.writeUInt32LE(entryLocalOffset, 42);

      cdParts.push(cdHeader, fnBuf, entry.cdExtra, entry.cdComment);
    }

    const newCdOffset = currentOffset;
    const cdBuf = Buffer.concat(cdParts);
    const newCdSize = cdBuf.length;

    const newEocd = Buffer.alloc(22);
    newEocd.writeUInt32LE(0x06054b50, 0);
    newEocd.writeUInt16LE(0, 4);
    newEocd.writeUInt16LE(0, 6);
    newEocd.writeUInt16LE(entries.length, 8);
    newEocd.writeUInt16LE(entries.length, 10);
    newEocd.writeUInt32LE(newCdSize, 12);
    newEocd.writeUInt32LE(newCdOffset, 16);
    newEocd.writeUInt16LE(0, 20);

    return Buffer.concat([...localParts, cdBuf, newEocd]);
  } catch (err) {
    console.error("❌ Error freezing header rows in XLSX:", err.message);
    return buf;
  }
}

// ✅ NEW — Paid Date cell of the Paid sheet: unique payment dates, oldest first,
// "21 Sep 2026, 05 Oct 2026" (dates are held in IST → read the UTC parts)
const PAID_DATE_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const formatPaidDates = (entries) => {
  const times = [...new Set(
    (entries || [])
      .map((e) => new Date(e?.date || e?.paidAt || "").getTime())
      .filter((t) => !Number.isNaN(t)),
  )].sort((a, b) => a - b);
  const labels = [...new Set(times.map((t) => {
    const d = new Date(t);
    return `${String(d.getUTCDate()).padStart(2, "0")} ${PAID_DATE_MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  }))];
  return labels.join(", ") || "-";
};

/**
 * Normalize month strings (e.g. "Aug 2026" or "August 2026") to "August 2026"
 */
const normalizeMonth = (m) => {
  if (!m) return "";
  const parts = String(m).trim().split(/\s+/);
  if (parts.length < 2) return m;
  const monthNames = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December"
  ];
  const shortMonths = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  let monthPart = parts[0];
  const yearPart = parts[1];

  let idx = monthNames.findIndex(mn => mn.toLowerCase() === monthPart.toLowerCase());
  if (idx === -1) {
    idx = shortMonths.findIndex(sm => sm.toLowerCase() === monthPart.toLowerCase().substring(0, 3));
  }

  if (idx !== -1) {
    return `${monthNames[idx]} ${yearPart}`;
  }
  return m;
};

/**
 * Generate a list of months between fromMonth (MM-YYYY) and toMonth (MM-YYYY)
 */
function generateMonthList(fromStr, toStr) {
  const [fromM, fromY] = fromStr.split("-").map(Number);
  const [toM, toY] = toStr.split("-").map(Number);

  const start = new Date(Date.UTC(fromY, fromM - 1, 1));
  const end = new Date(Date.UTC(toY, toM - 1, 1));

  const result = [];
  const current = new Date(start);

  while (current <= end) {
    const monthName = current.toLocaleString("en-US", { month: "long", timeZone: "UTC" });
    const year = current.getUTCFullYear();
    result.push({
      label: `${monthName} ${year}`,
      date: new Date(current)
    });
    current.setUTCMonth(current.getUTCMonth() + 1);
  }
  return result;
}

/**
 * Unpaid (pending) amounts of one site for one month, entry based:
 *   unpaid = amount due for this month's billing cycle − amount actually paid
 * (paid = the Ledger / GST amounts of the Paid sheet for the same site + month).
 * So when only the rent was paid, the rent shows as Paid and the GST as Unpaid.
 * Returns null when nothing is pending that month.
 */
function getUnpaidForMonth(media, monthDate, targetMonthNormalized, paidLedger, paidGst, isGstApplicable) {
  const requestedMonthYear = {
    year: monthDate.getUTCFullYear(),
    month: monthDate.getUTCMonth() + 1,
  };

  let unpaidRent = 0;
  let unpaidGst = 0;

  // Billing cycle due in this month (the last cycle up to this month must fall IN it)
  const cycles = getAllDueCycles(media, requestedMonthYear);
  const lastCycle = cycles[cycles.length - 1];
  const hasCycleThisMonth =
    lastCycle &&
    lastCycle.getUTCFullYear() === requestedMonthYear.year &&
    lastCycle.getUTCMonth() === requestedMonthYear.month - 1;

  if (hasCycleThisMonth) {
    // Due for this cycle — appraisal-aware rent, and GST only when GST is applicable
    const dueRent = Number(getRentForDueDate(media, lastCycle) || 0);
    const dueGst = isGstApplicable
      ? Number(resolveExpectedGstForCycle(mediaAsOfDate(media, lastCycle)) || 0)
      : 0;

    unpaidRent = Math.max(0, dueRent - Number(paidLedger || 0));
    unpaidGst = Math.max(0, dueGst - Number(paidGst || 0));
    // ignore rounding differences from the paid split
    if (unpaidRent < 10) unpaidRent = 0;
    if (unpaidGst < 10) unpaidGst = 0;
  }

  // Pre-onboarding outstanding rows for this month that are not paid yet
  (media.rentalPayment?.rentalOutstandingHistory || [])
    .filter((h) => !h.isPaid && normalizeMonth(h.dueMonth) === targetMonthNormalized)
    .forEach((h) => { unpaidRent += Number(h.baseRentOutstandingAmount || 0); });
  const cycleUnpaidGst = unpaidGst;
  let outstandingGst = 0; // GST entered as "Outstanding GST" (gstOutstandingHistory)
  (media.rentalPayment?.gstOutstandingHistory || [])
    .filter((g) => !g.isPaid && normalizeMonth(g.dueMonth) === targetMonthNormalized)
    .forEach((g) => { outstandingGst += Number(g.gstOutStandingAmount || 0); });
  unpaidGst += outstandingGst;

  unpaidRent = Math.round(unpaidRent);
  unpaidGst = Math.round(unpaidGst);
  if (unpaidRent <= 0 && unpaidGst <= 0) return null;

  // Only the Outstanding GST is pending this month (no rent, no normal cycle GST)
  const outstandingGstOnly = outstandingGst > 0 && unpaidRent === 0 && cycleUnpaidGst === 0;

  return { unpaidRent, unpaidGst, outstandingGstOnly };
}

const downloadRentalOOHExcel = async (req, res) => {
  try {
    const { fromMonth, toMonth } = req.query;

    if (!fromMonth || !toMonth) {
      return errorResponse(res, "fromMonth and toMonth are required (format: MM-YYYY)");
    }

    // ✅ NEW — optional single-city filter (?city=Chennai), case / space insensitive
    const cityRaw = Array.isArray(req.query.city) ? req.query.city[0] : req.query.city;
    const cityName = cityRaw ? String(cityRaw).trim() : "";
    const cityKey = cityName.toLowerCase();
    const faceMatchesCity = (face) =>
      !cityKey || String(face?.city || "").trim().toLowerCase() === cityKey;

    const monthList = generateMonthList(fromMonth, toMonth);
    const monthLabels = monthList.map(m => m.label);
    const targetMonthNormalizedList = monthLabels.map(normalizeMonth);

    // Fetch all media documents
    const mediaDocs = await Media.find({
      "mediaDetails.status": 1, // Only active media
      ...(cityKey
        ? { "mediaDetails.city": new RegExp(`^\\s*${cityName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i") }
        : {}),
    }).lean();

    // Column layout — same for the Paid and Unpaid sheets
    // ✅ CHANGED — + Rent Remark / GST Remark as the last columns (LAST_COL 13 → 15; Total Amount = COL_TOTAL)
    const LAST_COL = 15;
    const COL_TOTAL = 13;
    const COL_RENT_REMARK = 14;
    const COL_GST_REMARK = 15;
    const NO_REMARK = "-";
    const joinRemarks = (list) => [...new Set(list.map((r) => String(r || "").trim()).filter(Boolean))].join(" | ") || NO_REMARK;
    const COL_OWNERS = 7;
    const COL_GST_APPLY = 9;
    const COL_TDS_APPLY = 10;
    const COL_FIRST_AMOUNT = 11; // Total Rental, GST, Total
    const COL_RENTAL = 11, COL_GST = 12;
    const blankRow = (first) => [first, ...Array(LAST_COL).fill("")];

    const startMonth = monthLabels[0];
    const endMonth = monthLabels[monthLabels.length - 1];
    const periodText = (monthLabels.length > 1 ? `${startMonth} to ${endMonth}` : startMonth) +
      (cityName ? ` | City: ${cityName}` : "");

    // One entry per month: { label, rows } — Paid rows go to the "Paid" sheet,
    // Unpaid rows to the "Unpaid" sheet.
    const paidMonths = [];
    const unpaidMonths = [];

    const joinUnique = (arr) => [...new Set(arr.filter(Boolean))].join(", ");

    // Process each month
    for (let i = 0; i < monthList.length; i++) {
      const monthLabel = monthLabels[i];
      const targetMonthNormalized = targetMonthNormalizedList[i];

      let monthDataRows = [];
      let unpaidDataRows = [];

      for (const media of mediaDocs) {
        const mediaDetails = media.mediaDetails || [];
        const owners = media.landOwners || [];

        const dueToMediaMap = new Map();
        (media.rentalDue || []).forEach(d => {
          if (d.mediaDetailId) dueToMediaMap.set(String(d._id), String(d.mediaDetailId));
        });
        (media.rentalDueHistory || []).forEach(yearBucket => {
          (yearBucket.months || []).forEach(monthBucket => {
            (monthBucket.entries || []).forEach(d => {
              if (d.mediaDetailId) dueToMediaMap.set(String(d.rentalDueId || d._id), String(d.mediaDetailId));
            });
          });
        });

        const allLedgerEntries = [
          ...(media.ledger || []).map(e => ({ ...e, withGst: e.withGst !== undefined ? e.withGst : 2, status: 1, remarkSource: "rent" })), // ✅ CHANGED — + remarkSource
          ...(media.withGst1Ledger || []).map(e => ({ ...e, withGst: e.withGst !== undefined ? e.withGst : 1, status: 1, remarkSource: "gst" })),
          ...(media.rentalPayment?.rentalOutstandingHistory || [])
            .filter(h => h.isPaid)
            .map(h => ({ ...h, amount: h.baseRentOutstandingAmount, month: h.dueMonth, isOutstanding: true, status: 1, withGst: 1, remarkSource: "rent" }))
        ];

        if (media.ledgerHistory) {
          media.ledgerHistory.forEach(yb => {
            yb.months?.forEach(mb => {
              if (mb.entries) {
                mb.entries.forEach(e => {
                  const historyWithGst = e.withGst !== undefined ? e.withGst : (e.isUtrEntry ? 1 : 2);
                  allLedgerEntries.push({ ...e, withGst: historyWithGst, isHistory: true, status: 1, remarkSource: "history" }); // ✅ CHANGED — + remarkSource
                });
              }
            });
          });
        }

        const monthLedgerEntries = allLedgerEntries.filter(e => normalizeMonth(e.month || e.dueMonth) === targetMonthNormalized);
        const uniqueLedgers = new Map();
        monthLedgerEntries.forEach(e => {
          const key = `${e.rentalDueId || e._id || "no-due"}-${e.landOwnerId || e.ownerId || "no-owner"}-${targetMonthNormalized}-${e.amount}-${e.paymentMode || "unknown"}`;
          if (!uniqueLedgers.has(key)) uniqueLedgers.set(key, e);
        });

        const monthGstEntries = [
          ...(media.gstBalanceHistory || []).filter(
            (g) =>
              g.isPaid === true ||
              g.isPaid === "true" ||
              Number(g.paidAmount) > 0 ||
              (g.utrNumber && String(g.utrNumber).trim() !== "" && g.date),
          ),
          ...(media.rentalPayment?.gstOutstandingHistory || [])
            .filter(
              (g) =>
                g.isPaid === true ||
                g.isPaid === "true" ||
                Number(g.paidAmount) > 0 ||
                (g.utrNumber && String(g.utrNumber).trim() !== "" && g.date),
            )
            .map((g) => ({ ...g, gstAmount: g.gstOutStandingAmount })),
        ].filter((g) => normalizeMonth(g.dueMonth) === targetMonthNormalized);

        // ✅ NEW — ledger-save remarks of this site + month, split Rent / GST:
        //   rent → ledger, rent outstanding, rent history rows; direct GST
        //          (withGst 2 ledger) → also the GST remark (GST paid with the rent)
        //   GST  → GST ledger, GST balance / outstanding, GST history rows
        // faceId → only that face's bills (+ site-wide ones)
        const hasRemark = (e) => e && e.remark && String(e.remark).trim() !== "";
        const gstRemarkRows = [
          ...monthGstEntries.filter(hasRemark),
          ...monthLedgerEntries.filter((e) => hasRemark(e) && (e.remarkSource === "gst" || (e.remarkSource === "history" && e.isUtrEntry === true))),
        ];
        const gstRemarkKeys = new Set(gstRemarkRows.map((e) => `${String(e.rentalDueId || "")}|${String(e.remark).trim()}`));
        const rentRemarkRows = monthLedgerEntries.filter(
          (e) =>
            hasRemark(e) &&
            (e.remarkSource === "rent" ||
              // history row: not a GST row (same bill + remark as a GST entry → GST)
              (e.remarkSource === "history" && e.isUtrEntry !== true &&
                !gstRemarkKeys.has(`${String(e.rentalDueId || "")}|${String(e.remark).trim()}`))),
        );
        const directGstRows = monthLedgerEntries.filter((e) => hasRemark(e) && e.remarkSource === "rent" && Number(e.withGst) === 2);
        const forFace = (rows, faceId) =>
          rows.filter((e) => {
            if (!faceId) return true;
            const mapped = e.rentalDueId ? dueToMediaMap.get(String(e.rentalDueId)) : null;
            return !mapped || mapped === String(faceId);
          });
        const setRemarks = (row, faceId = null) => {
          row[COL_RENT_REMARK] = joinRemarks(forFace(rentRemarkRows, faceId).map((e) => e.remark));
          row[COL_GST_REMARK] = joinRemarks([...forFace(gstRemarkRows, faceId), ...forFace(directGstRows, faceId)].map((e) => e.remark));
          return row;
        };
        // ✅ NEW — Paid Date of this site + month (ledger, GST, outstanding, history payments)
        const paidDatesOf = (faceId = null) =>
          formatPaidDates([...forFace(monthLedgerEntries, faceId), ...forFace(monthGstEntries, faceId)]);

        const fallbackOwnerId = (owners && owners[0])
          ? String(owners[0]._id || owners[0].landOwnerMasterId || "no-owner")
          : "no-owner";

        const resolveOwnerId = (obj) => {
          if (!obj) return fallbackOwnerId;
          const id = obj.landOwnerId || obj.ownerId;
          return id ? String(id) : fallbackOwnerId;
        };

        const uniqueGst = new Map();
        Array.from(uniqueLedgers.values())
          .filter((e) => e.isUtrEntry === true)
          .forEach((g) => {
            const oIdStr = resolveOwnerId(g);
            const key = `${oIdStr}-${targetMonthNormalized}`;
            const amt = Number(g.amount || 0);
            const current = uniqueGst.get(key)?.amount || 0;
            uniqueGst.set(key, { amount: Math.max(current, amt) });
          });

        monthGstEntries.forEach((g) => {
          const oIdStr = resolveOwnerId(g);
          const key = `${oIdStr}-${targetMonthNormalized}`;
          const amt = Number(g.gstAmount || g.paidAmount || 0);
          const current = uniqueGst.get(key)?.amount || 0;
          uniqueGst.set(key, { amount: Math.max(current, amt) });
        });

        const ledgerByFace = new Map();
        const gstByFace = new Map();
        const namesByFace = new Map();
        let siteWideLedger = 0, siteWideGst = 0;
        const siteWideNames = new Set();
        const gstProcessedForOwnerMonth = new Set();

        const siteGstPct = media.rentalPayment?.gstPercentage !== undefined ? Number(media.rentalPayment.gstPercentage) : 18;
        const isSiteGstApplicable = Number(media.rentalPayment?.gstApplicable) === 1;

        Array.from(uniqueLedgers.values())
          .filter((e) => !e.isUtrEntry)
          .forEach((e) => {
            const mId = dueToMediaMap.get(String(e.rentalDueId));
            const eWithGst = e.withGst !== undefined ? Number(e.withGst) : 2;

            const oIdStr = resolveOwnerId(e);

            const primaryGstKey = `${oIdStr}-${targetMonthNormalized}`;
            const gstOwnerKey = `${oIdStr}-${targetMonthNormalized}`;
            const alreadyProcessedGst = gstProcessedForOwnerMonth.has(gstOwnerKey);

            let ledgerAmt = Number(e.amount) || 0;
            let gstAmt = 0;

            const owner = owners.find(
              (o) =>
                String(o._id) === oIdStr ||
                String(o.landOwnerMasterId) === oIdStr,
            );

            const isGstApplicableForThisRow =
              Number(media.rentalPayment?.gstApplicable) === 1 ||
              Number(owner?.gstApplicable) === 1 ||
              Number(media.rentalPayment?.gstPercentage) > 0 ||
              (owner && Number(owner.gstPercentage) > 0) ||
              Number(media.rentalPayment?.gstAmount) > 0;

            // Find if an actual GST entry exists for this owner/month
            let existingGst = uniqueGst.get(primaryGstKey);
            if (!existingGst) {
              // Fallback: search for any entry for this owner/month
              for (const [key, val] of uniqueGst.entries()) {
                if (key.endsWith(`-${targetMonthNormalized}`)) {
                  existingGst = val;
                  uniqueGst.delete(key);
                  break;
                }
              }
            } else {
              uniqueGst.delete(primaryGstKey);
            }

            if (existingGst) {
              // If an explicit GST entry was made, use its actual amount
              gstAmt = Math.round(Number(existingGst.amount) || 0);
              if (eWithGst === 2) {
                if (ledgerAmt > gstAmt) ledgerAmt = ledgerAmt - gstAmt;
              } else {
                ledgerAmt = Math.round(ledgerAmt);
              }
              gstProcessedForOwnerMonth.add(gstOwnerKey);
            } else if (isGstApplicableForThisRow && !alreadyProcessedGst) {
              let baseShare = owner
                ? Number(owner.shareAmount || 0)
                : Number(media.rentalPayment?.totalRentalAmount || 0) /
                  (owners.length || 1);
              let gstShare = owner
                ? Number(owner.gstAmount || 0)
                : Number(media.rentalPayment?.gstAmount || 0) /
                  (owners.length || 1);

              if (gstShare === 0 && siteGstPct > 0) {
                gstShare = baseShare * (siteGstPct / 100);
              }

              if (eWithGst === 1) {
                // withGst === 1 (Hold GST / Base Rent mode):
                // ledgerAmt is the Base Rent (e.g. 50,000). GST is on hold, so gstAmt is 0 unless an explicit GST payment exists.
                ledgerAmt = Math.round(ledgerAmt);
                gstAmt = 0;
              } else {
                // withGst === 2 (Direct GST mode):
                // ledgerAmt includes GST, so separate baseShare and gstShare
                const totalWithGst = baseShare + gstShare;

                if (totalWithGst > 0 && Math.abs(ledgerAmt - totalWithGst) < 10) {
                  ledgerAmt = Math.round(baseShare);
                  gstAmt = Math.round(gstShare);
                } else if (baseShare > 0 && Math.abs(ledgerAmt - baseShare) < 10) {
                  // ✅ FIXED — entry is the rent share only: GST was NOT paid with it,
                  // so it goes to the Unpaid sheet instead of being counted as paid.
                  ledgerAmt = Math.round(baseShare);
                  gstAmt = 0;
                } else if (gstShare > 0) {
                  gstAmt = Math.round(gstShare);
                  ledgerAmt = Math.round(ledgerAmt > gstAmt ? ledgerAmt - gstAmt : ledgerAmt);
                } else if (siteGstPct > 0) {
                  const base = ledgerAmt / (1 + siteGstPct / 100);
                  gstAmt = Math.round(ledgerAmt - base);
                  ledgerAmt = Math.round(base);
                }
              }
              gstProcessedForOwnerMonth.add(gstOwnerKey);
            } else {
              // GST not applicable for this owner/row
              gstAmt = 0;
              ledgerAmt = Math.round(ledgerAmt);
            }

          if (mId && mId !== "SITE") {
            ledgerByFace.set(mId, (ledgerByFace.get(mId) || 0) + ledgerAmt);
            gstByFace.set(mId, (gstByFace.get(mId) || 0) + gstAmt);
            if (!namesByFace.has(mId)) namesByFace.set(mId, new Set());
            if (e.landOwnerName) namesByFace.get(mId).add(e.landOwnerName);
          } else {
            siteWideLedger += ledgerAmt;
            siteWideGst += gstAmt;
            if (e.landOwnerName) siteWideNames.add(e.landOwnerName);
          }
        });

        // Restore handling for standalone GST entries (e.g. GST-only payments) where GST was NOT consumed by the ledger loop
        uniqueGst.forEach((g, k) => {
          const oIdFromKey = k.split("-")[0];
          const gstOwnerKey = `${oIdFromKey}-${targetMonthNormalized}`;
          if (gstProcessedForOwnerMonth.has(gstOwnerKey)) return;

          const rId = k.split("-")[0];
          const mId = dueToMediaMap.get(String(rId));
          if (mId && mId !== "SITE") gstByFace.set(mId, (gstByFace.get(mId) || 0) + (g.amount || 0));
          else siteWideGst += (g.amount || 0);

          gstProcessedForOwnerMonth.add(gstOwnerKey);
        });

        const totalLedger = Array.from(ledgerByFace.values()).reduce((a,b) => a+b, 0) + siteWideLedger;
        const totalGst = Array.from(gstByFace.values()).reduce((a,b) => a+b, 0) + siteWideGst;

        const isGstApplicableSite =
          Number(media.rentalPayment?.gstApplicable) === 1 ||
          (media.landOwners || []).some(
            (o) =>
              Number(o.gstApplicable) === 1 ||
              Number(o.gstPercentage) > 0 ||
              Number(o.gstAmount) > 0,
          ) ||
          Number(media.rentalPayment?.gstPercentage) > 0 ||
          Number(media.rentalPayment?.gstAmount) > 0 ||
          Number(media.gstApplicableFlag) === 1 ||
          Number(media.gstApplicableFlag) === 2;

        const gstApplyText = isGstApplicableSite ? "Yes" : "No";
        // ✅ NEW — TDS is per landowner; the site is "Yes" when any owner has TDS
        const tdsApplyText = owners.some((o) => Number(o.tdsApplicable) === 1) ? "Yes" : "No";

        // ✅ NEW — shared row data (State/City/Total Rental) for Paid + Unpaid rows
        const isCombined = Number(media.siteBillMode) === 1 ||
                          (mediaDetails.length > 0 && Number(mediaDetails[0].siteBillMode) === 1) ||
                          (media.mediaName && (media.mediaName.includes(",") || media.mediaName.includes("+")));
        const siteRent = Math.round(getRentForDueDate(media, monthList[i].date));
        const faceCount = mediaDetails.length || 1;

        // ✅ NEW — city filter: only the faces of the selected city are shown;
        // a combined site with faces in other cities gets that share of its amount
        const cityFaces = mediaDetails.filter(faceMatchesCity);
        if (cityKey && cityFaces.length === 0) continue;
        const shownFaces = cityKey ? cityFaces : mediaDetails;
        const cityShare = cityKey ? cityFaces.length / faceCount : 1;

        const rawCode = shownFaces.length > 0
          ? shownFaces.map(m => m.mediaCode).filter(Boolean).join(", ")
          : (media.mediaCode || "");
        const combinedCode = String(rawCode).split(" / ").join(", ").split(" + ").join(", ");

        const rawName = shownFaces.length > 0
          ? shownFaces.map(m => m.mediaName).filter(Boolean).join(", ")
          : (media.mediaName || "");
        const combinedName = String(rawName).split(" + ").join(", ").split(" / ").join(", ");

        const rawType = shownFaces.length > 0
          ? shownFaces.map(m => m.mediaType).filter(Boolean).join(", ")
          : (media.mediaType || "");
        const combinedMediaType = String(rawType).split(" / ").join(", ").split(" + ").join(", ");

        const combinedState = joinUnique(shownFaces.map(m => m.state)) || media.state || "";
        const combinedCity = joinUnique(shownFaces.map(m => m.city)) || media.city || "";
        const combinedDistrict = joinUnique(shownFaces.map(m => m.district)); // ✅ NEW
        const allOwnerNames = owners.map(o => o.name).filter(Boolean).join(", ");

        // Entry based: what is due this month minus what the paid entries already cover
        const hasPaidEntries = totalLedger > 0 || totalGst > 0;
        const unpaid = getUnpaidForMonth(
          media, monthList[i].date, targetMonthNormalized,
          hasPaidEntries ? totalLedger : 0, hasPaidEntries ? totalGst : 0, isGstApplicableSite,
        );

        // ✅ Paid status of this site + month, used to colour the amounts:
        // green = paid (ledger entry made), red = not paid
        const status = {
          rentPaid: !unpaid || unpaid.unpaidRent === 0,
          gstPaid: !unpaid || unpaid.unpaidGst === 0,
          gstApplicable: gstApplyText === "Yes",
          outstandingGstOnly: !!unpaid?.outstandingGstOnly,
        };

        // [serial, code, name, type, state, city, district, owners, ownerNames, gstApply, tdsApply, totalRental, gst, total]
        const buildRow = (code, name, type, state, city, district, ownerNames, rental, gst) => {
          const row = [
            0, code, name, type, state, city, district || "-", owners.length, ownerNames, gstApplyText, tdsApplyText,
            rental, gst, rental + gst,
            NO_REMARK, NO_REMARK, // ✅ NEW — Rent Remark, GST Remark (set by the caller)
          ];
          row.status = status; // not a cell — read by buildSheet for the colours
          return row;
        };

        // ── PAID rows (existing logic, unchanged amounts) ──
        if (hasPaidEntries) {
           if (isCombined) {
             const allNames = new Set([...siteWideNames]);
             Array.from(namesByFace.values()).forEach(s => s.forEach(n => allNames.add(n)));
             let combinedOwnerNames = Array.from(allNames).filter(Boolean).join(", ");
             if (!combinedOwnerNames) {
               combinedOwnerNames = allOwnerNames;
             }

             const paidRow = buildRow(
                combinedCode, combinedName, combinedMediaType, combinedState, combinedCity, combinedDistrict, combinedOwnerNames,
                Math.round(siteRent * cityShare), Math.round(totalGst * cityShare)
             );
             setRemarks(paidRow); // ✅ NEW
             paidRow.paidDate = paidDatesOf(); // ✅ NEW — Paid sheet only
             monthDataRows.push(paidRow);
           } else {
             mediaDetails.forEach(mDetail => {
               if (!faceMatchesCity(mDetail)) return; // ✅ NEW — city filter
               const mId = String(mDetail._id);
               const dGst = gstByFace.get(mId) || (siteWideGst / mediaDetails.length);
               let dNames = Array.from(namesByFace.get(mId) || siteWideNames).filter(Boolean).join(", ");
               if (!dNames) {
                 dNames = allOwnerNames;
               }

               const paidRow = buildRow(
                  mDetail.mediaCode, mDetail.mediaName, mDetail.mediaType, mDetail.state || "", mDetail.city || "", mDetail.district || "", dNames,
                  siteRent / faceCount, dGst
               );
               setRemarks(paidRow, mId); // ✅ NEW
               paidRow.paidDate = paidDatesOf(mId); // ✅ NEW — Paid sheet only
               monthDataRows.push(paidRow);
             });
           }
        }

        // ── ✅ NEW — UNPAID rows (pending rent / GST for this month) ──
        if (unpaid) {
          const { unpaidGst } = unpaid;
          // ✅ CHANGED — GST already paid → the paid GST is shown (green, not
          // added to the totals), same as the rent; was shown as 0
          const gstPaidShown = status.gstApplicable && status.gstPaid && totalGst > 0;

          if (isCombined) {
            const unpaidRow = buildRow(
              combinedCode, combinedName, combinedMediaType, combinedState, combinedCity, combinedDistrict, allOwnerNames,
              Math.round(siteRent * cityShare), Math.round((gstPaidShown ? totalGst : unpaidGst) * cityShare)
            );
            setRemarks(unpaidRow); // ✅ NEW — remark of the paid part (if any)
            unpaidDataRows.push(unpaidRow);
          } else {
            mediaDetails.forEach(mDetail => {
              if (!faceMatchesCity(mDetail)) return; // ✅ NEW — city filter
              const unpaidRow = buildRow(
                mDetail.mediaCode, mDetail.mediaName, mDetail.mediaType, mDetail.state || "", mDetail.city || "", mDetail.district || "", allOwnerNames,
                siteRent / faceCount,
                gstPaidShown ? gstByFace.get(String(mDetail._id)) || (siteWideGst / mediaDetails.length) : unpaidGst / faceCount
              );
              setRemarks(unpaidRow, mDetail._id); // ✅ NEW — remark of the paid part (if any)
              unpaidDataRows.push(unpaidRow);
            });
          }
        }

        // ── ✅ NEW — rent revision arrears / advance bills of this month
        // (media.arrearsDue[], paid through their own bill, not in the ledger
        // entries above): own row "<media name> (<bill label>)" — paid part on
        // the Paid sheet (green), pending part on the Unpaid sheet (red).
        // Landowners column 0 so the month total does not count the site twice.
        (media.arrearsDue || [])
          .filter((b) => b && (b.type === "arrears" || b.type === "advance") && normalizeMonth(b.dueMonth) === targetMonthNormalized)
          .forEach((b) => {
            const face = b.mediaDetailId ? mediaDetails.find((d) => String(d._id) === String(b.mediaDetailId)) : null;
            if (face && !faceMatchesCity(face)) return;
            const share = face ? 1 : cityShare;
            // ✅ CHANGED — arrears → "New Bill", advance → "Advance Amount"
            const label = b.type === "advance" ? "Advance Amount" : "New Bill";
            const rent = Number(b.netPayable || 0);
            const gst = Number(b.gstAmount || 0);
            const rentPaidAmt = Math.min(rent, Number(b.rentPaid || 0));
            const gstPaidAmt = Math.min(gst, Number(b.gstPaid || 0));
            const billRow = (rental, gstAmt, rowStatus) => {
              const r = face
                ? buildRow(face.mediaCode, `${face.mediaName} (${label})`, face.mediaType, face.state || "", face.city || "", face.district || "", allOwnerNames, Math.round(rental), Math.round(gstAmt))
                : buildRow(combinedCode, `${combinedName} (${label})`, combinedMediaType, combinedState, combinedCity, combinedDistrict, allOwnerNames, Math.round(rental * share), Math.round(gstAmt * share));
              r[COL_OWNERS] = 0;
              r.status = rowStatus;
              // ✅ NEW — remarks of this bill's payments: rent payments → Rent
              // Remark (+ GST Remark when GST was paid with the rent), GST payments → GST Remark
              const pays = b.payments || [];
              r[COL_RENT_REMARK] = joinRemarks(pays.filter((p) => p.type !== "gst").map((p) => p.remark));
              r[COL_GST_REMARK] = joinRemarks(pays.filter((p) => p.type === "gst" || Number(p.gstAmount || 0) > 0).map((p) => p.remark));
              r.paidDate = formatPaidDates(pays); // ✅ NEW — Paid sheet only
              return r;
            };
            const rentPending = rent - rentPaidAmt;
            const gstPending = gst - gstPaidAmt;
            // ✅ CHANGED — Paid sheet: the full bill (rent / GST), green = paid,
            // red = not paid — same as the site row (was the paid part only)
            if (rentPaidAmt > 0 || gstPaidAmt > 0) {
              monthDataRows.push(billRow(rent, gst, {
                rentPaid: rentPending <= 0, gstPaid: gstPending <= 0, gstApplicable: gst > 0, outstandingGstOnly: false,
              }));
            }
            if (rentPending > 0 || gstPending > 0) {
              // paid part shown green (not added to the totals), pending part red
              unpaidDataRows.push(billRow(rentPending > 0 ? rentPending : rentPaidAmt, gstPending > 0 ? gstPending : gstPaidAmt, {
                rentPaid: rentPending <= 0, gstPaid: gstPending <= 0, gstApplicable: gst > 0, outstandingGstOnly: false,
              }));
            }
          });
      }

      if (monthDataRows.length > 0) paidMonths.push({ label: monthLabel, rows: monthDataRows });
      if (unpaidDataRows.length > 0) unpaidMonths.push({ label: monthLabel, rows: unpaidDataRows });
    }

    const periodLabel = monthLabels.length > 1 ? `${startMonth} - ${endMonth}` : startMonth;

    const colHeaders = [
      "Month", "Media Code", "Media Name", "Media Type", "State", "City", "District / Town",
      "Total Landowners", "Landowner Name", "GST Applicable", "TDS Applicable",
      "Total Rental Amount (₹)", "GST Amount (₹)", "Total Amount (₹)",
      "Rent Remark", "GST Remark", // ✅ NEW
    ];
    const NOTE_TEXT = "Note: The TDS Amount is included in the Total Rental Amount. Green amounts are paid (ledger entry made); red amounts are not paid.";
    const noteRowIdx = 2;
    const headerRowIdx = 3;
    const FREEZE_ROWS = 4; // title, period, note, column headers
    const FREEZE_COLS = 1; // ✅ NEW — column A (month / #)

    const styleHeader = { fill: { fgColor: { rgb: "002D62" } }, font: { color: { rgb: "FFFFFF" }, bold: true }, alignment: { horizontal: "center", vertical: "center", wrapText: true }, border: { top: { style: "thin" }, bottom: { style: "thin" } } };
    const styleMonthHeader = { fill: { fgColor: { rgb: "E9F0FD" } }, font: { color: { rgb: "002D62" }, bold: true }, alignment: { vertical: "center", wrapText: true }, border: { bottom: { style: "thin", color: { rgb: "D1D4D7" } } } };
    const styleTotalRow = (isEven) => ({ fill: { fgColor: { rgb: isEven ? "003399" : "38761D" } }, font: { color: { rgb: "FFFFFF" }, bold: true }, alignment: { horizontal: "center", vertical: "center", wrapText: true } });
    const styleGrandTotal = { fill: { fgColor: { rgb: "002D62" } }, font: { color: { rgb: "FFFFFF" }, bold: true }, alignment: { horizontal: "center", vertical: "center", wrapText: true } };
    const styleData = { border: { bottom: { style: "thin", color: { rgb: "D1D4D7" } } } };
    const styleNote = { font: { bold: true, italic: true, color: { rgb: "C00000" } }, alignment: { horizontal: "left", vertical: "center", wrapText: true } };
    const PAID_COLOR = "38761D";
    const UNPAID_COLOR = "C00000";
    const numFormat = "₹ #,##,##0";

    // Builds one sheet (same layout/design as before) for the Paid or Unpaid rows
    // unpaidOnly: on the Unpaid sheet, green (already paid) amounts are shown but
    // NOT added to Total Amount or to the month / grand totals.
    const buildSheet = (title, months, unpaidOnly = false) => {
      const aoa = [];
      const merges = [];
      // ✅ NEW — Paid sheet only: + "Paid Date" as the last column
      const withPaidDate = !unpaidOnly;
      const sheetLastCol = withPaidDate ? LAST_COL + 1 : LAST_COL;
      const COL_PAID_DATE = LAST_COL + 1;

      aoa.push(blankRow(title));
      merges.push({ s: { r: 0, c: 0 }, e: { r: 0, c: sheetLastCol } });
      aoa.push(blankRow(`Report Period: ${periodText}`));
      merges.push({ s: { r: 1, c: 0 }, e: { r: 1, c: sheetLastCol } });
      // ✅ Note at the top of the sheet
      aoa.push(blankRow(NOTE_TEXT));
      merges.push({ s: { r: noteRowIdx, c: 0 }, e: { r: noteRowIdx, c: sheetLastCol } });
      aoa.push(withPaidDate ? [...colHeaders, "Paid Date"] : colHeaders);

      let grandOwnerTotal = 0, grandRentalTotal = 0, grandGstTotal = 0;

      months.forEach(({ label, rows }) => {
        const monthHeaderIdx = aoa.length;
        aoa.push(blankRow(`🗓️ ${label.toUpperCase()}`));
        merges.push({ s: { r: monthHeaderIdx, c: 0 }, e: { r: monthHeaderIdx, c: sheetLastCol } });

        let monthOwnerTotal = 0, monthRentalTotal = 0, monthGstTotal = 0;
        rows.forEach((row, idx) => {
          row[0] = idx + 1;
          monthOwnerTotal += row[COL_OWNERS];
          let rental = row[COL_RENTAL];
          let gst = row[COL_GST];
          if (unpaidOnly && row.status) {
            if (row.status.rentPaid) rental = 0;
            if (row.status.gstApplicable && row.status.gstPaid) gst = 0;
            row[COL_TOTAL] = rental + gst; // Total Amount = red (unpaid) amounts only
            // Only Outstanding GST pending → no rent amount, GST Amount shows the outstanding GST
            if (row.status.outstandingGstOnly) row[COL_RENTAL] = "-";
          } else if (!unpaidOnly && row.status) {
            // ✅ NEW — Paid sheet: red (not paid) amounts are shown but NOT added
            // to Total Amount or to the month / grand totals
            if (!row.status.rentPaid) rental = 0;
            if (row.status.gstApplicable && !row.status.gstPaid) gst = 0;
            row[COL_TOTAL] = rental + gst; // Total Amount = green (paid) amounts only
          }
          monthRentalTotal += rental;
          monthGstTotal += gst;
          if (withPaidDate) row[COL_PAID_DATE] = row.paidDate || "-"; // ✅ NEW
        });
        aoa.push(...rows);

        const totalRowIdx = aoa.length;
        aoa.push([`🏷️ ${label.toUpperCase()} TOTAL`, "", "", "", "", "", "", monthOwnerTotal, "", "", "", monthRentalTotal, monthGstTotal, monthRentalTotal + monthGstTotal, "", "" /* ✅ NEW — Rent / GST Remark */, ...(withPaidDate ? [""] : [])]);
        merges.push({ s: { r: totalRowIdx, c: 0 }, e: { r: totalRowIdx, c: 6 } });
        aoa.push([]);

        grandOwnerTotal += monthOwnerTotal;
        grandRentalTotal += monthRentalTotal;
        grandGstTotal += monthGstTotal;
      });

      const grandTotalIdx = aoa.length;
      aoa.push([`📊 GRAND TOTAL (${periodLabel})`, "", "", "", "", "", "", "" /* ✅ CHANGED — no landowner total (summed across months) */, "", "", "", grandRentalTotal, grandGstTotal, grandRentalTotal + grandGstTotal, "", "" /* ✅ NEW — Rent / GST Remark */, ...(withPaidDate ? [""] : [])]);
      merges.push({ s: { r: grandTotalIdx, c: 0 }, e: { r: grandTotalIdx, c: 6 } });

      const ws = XLSX.utils.aoa_to_sheet(aoa);

      ws["A1"].s = { fill: { fgColor: { rgb: "FFFFFF" } }, font: { size: 18, bold: true, color: { rgb: "002D62" } }, alignment: { horizontal: "center", vertical: "center", wrapText: true } };
      ws["A2"].s = { fill: { fgColor: { rgb: "002D62" } }, font: { color: { rgb: "FFFFFF" }, bold: true }, alignment: { horizontal: "center", vertical: "center", wrapText: true } };
      ws[XLSX.utils.encode_cell({ r: noteRowIdx, c: 0 })].s = styleNote;

      let monthCounter = 0;
      for (let r = 0; r < aoa.length; r++) {
        for (let c = 0; c <= sheetLastCol; c++) {
          const addr = XLSX.utils.encode_cell({ r, c });
          if (!ws[addr]) continue;

          if (r === headerRowIdx) ws[addr].s = styleHeader;
          else if (aoa[r][0] && String(aoa[r][0]).startsWith("🗓️")) ws[addr].s = styleMonthHeader;
          else if (aoa[r][0] && String(aoa[r][0]).startsWith("🏷️")) {
            ws[addr].s = styleTotalRow(monthCounter % 2 === 0);
            if (c >= COL_FIRST_AMOUNT && c <= COL_TOTAL) ws[addr].z = numFormat; // ✅ CHANGED — not on Remark
            if (c === sheetLastCol) monthCounter++;
          } else if (aoa[r][0] && String(aoa[r][0]).startsWith("📊")) {
            ws[addr].s = styleGrandTotal;
            if (c >= COL_FIRST_AMOUNT && c <= COL_TOTAL) ws[addr].z = numFormat; // ✅ CHANGED — not on Remark
          } else if (r > headerRowIdx && aoa[r].length > 0) {
            ws[addr].s = {
              ...styleData,
              alignment: {
                vertical: "center",
                wrapText: true,
                horizontal: (c === 0 || (withPaidDate && c === COL_PAID_DATE) || c === COL_OWNERS || c === COL_GST_APPLY || c === COL_TDS_APPLY || (c >= COL_FIRST_AMOUNT && c <= COL_TOTAL)) ? "center" : "left"
              }
            };
            // ✅ Green = paid, red = not paid (Total Rental by rent, GST by GST)
            const status = aoa[r].status;
            if (status && c === COL_RENTAL && aoa[r][c] !== "-") {
              ws[addr].s.font = { bold: true, color: { rgb: status.rentPaid ? PAID_COLOR : UNPAID_COLOR } };
            } else if (status && c === COL_GST && (status.gstApplicable || status.outstandingGstOnly)) {
              ws[addr].s.font = { bold: true, color: { rgb: status.gstPaid ? PAID_COLOR : UNPAID_COLOR } };
            }
            if (c >= COL_FIRST_AMOUNT && c <= COL_TOTAL) ws[addr].z = numFormat; // ✅ CHANGED — not on Remark
          }
        }
      }

      ws["!merges"] = merges;
      // ✅ CHANGED — column A (month) also frozen → stays on the left while scrolling right
      ws["!freeze"] = {
        xSplit: String(FREEZE_COLS),
        ySplit: String(FREEZE_ROWS),
        topLeftCell: `B${FREEZE_ROWS + 1}`,
        activePane: "bottomRight",
        state: "frozen"
      };
      ws["!views"] = [
        {
          state: "frozen",
          xSplit: FREEZE_COLS,
          ySplit: FREEZE_ROWS,
          topLeftCell: `B${FREEZE_ROWS + 1}`,
          activePane: "bottomRight"
        }
      ];
      ws["!cols"] = [
        { wch: 22 }, // A: Month # ✅ CHANGED — 15 → 22, month label fits in the frozen column
        { wch: 20 }, // B: Media Code
        { wch: 40 }, // C: Media Name
        { wch: 20 }, // D: Media Type
        { wch: 18 }, // E: State
        { wch: 18 }, // F: City
        { wch: 18 }, // G: District
        { wch: 20 }, // H: Total Landowners
        { wch: 35 }, // I: Landowner Name
        { wch: 18 }, // J: GST Applicable
        { wch: 18 }, // K: TDS Applicable
        { wch: 22 }, // L: Total Rental Amount
        { wch: 20 }, // M: GST Amount
        { wch: 20 }, // N: Total Amount
        { wch: 40 }, // O: Rent Remark ✅ NEW
        { wch: 40 }, // P: GST Remark ✅ NEW
        ...(withPaidDate ? [{ wch: 30 }] : []), // Q: Paid Date ✅ NEW (Paid sheet only)
      ];
      ws["!rows"] = [{ hpt: 35 }, { hpt: 25 }, { hpt: 22 }, { hpt: 35 }];
      return ws;
    };

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, buildSheet("LEDGER SUMMARY REPORT - PAID", paidMonths), "Paid");
    XLSX.utils.book_append_sheet(wb, buildSheet("LEDGER SUMMARY REPORT - UNPAID", unpaidMonths, true), "Unpaid");
    const rawBuffer = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
    const buffer = freezeHeaderInXlsxBuffer(rawBuffer, FREEZE_ROWS, FREEZE_COLS); // ✅ CHANGED — + column A

    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    const fileCity = cityName ? `_${cityName.replace(/[^a-zA-Z0-9-]+/g, "_")}` : "";
    res.setHeader("Content-Disposition", `attachment; filename=Rental_OOH_Report_${fromMonth}_to_${toMonth}${fileCity}.xlsx`);
    res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
    return res.send(buffer);

  } catch (error) {
    console.error("Excel generation error:", error);
    return errorResponse(res, "Failed to generate Excel report");
  }
};

module.exports = {
  downloadRentalOOHExcel,
  freezeHeaderInXlsxBuffer, // ✅ NEW — reused by ApprovedSitesExcelController
};
