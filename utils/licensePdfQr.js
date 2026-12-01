// ✅ NEW — QR code (PNG data URL) of a license PDF link, for POST /admin/license-master-list.
// Scanning the QR opens the PDF (licensePDF.filePath = public CDN URL).
// Same link → same image, so results are cached in memory (bounded).
const QRCode = require("qrcode");

const QR_OPTIONS = { errorCorrectionLevel: "M", margin: 1, width: 240 };
const MAX_CACHE = 1000;
const cache = new Map();

/** "data:image/png;base64,…" for a http(s) link; null when there is no valid link or generation fails */
async function pdfQrDataUrl(url) {
  const link = String(url || "").trim();
  if (!/^https?:\/\//i.test(link)) return null;
  if (cache.has(link)) return cache.get(link);
  try {
    const dataUrl = await QRCode.toDataURL(link, QR_OPTIONS);
    if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
    cache.set(link, dataUrl);
    return dataUrl;
  } catch (err) {
    console.error("license PDF QR error:", err?.message || err);
    return null;
  }
}

/** adds licensePDFQr to a list row (and its licenseHistory entries); null when no PDF */
async function addLicensePdfQr(row) {
  row.licensePDFQr = await pdfQrDataUrl(row?.licensePDF?.filePath);
  if (Array.isArray(row.licenseHistory)) {
    for (const h of row.licenseHistory) h.licensePDFQr = await pdfQrDataUrl(h?.licensePDF?.filePath);
  }
  return row;
}

module.exports = { pdfQrDataUrl, addLicensePdfQr, QR_OPTIONS };
