// ─────────────────────────────────────────────────────────────
// ✅ NEW — "EB Bill Details" summary PDF (no external library).
// Downloaded when TNPDCL gives no original bill PDF; always the attachment of the EB bill approval mail. Every page says it is an
// system-generated summary and NOT an official TNPDCL invoice.
// Standard Helvetica fonts (WinAnsi): non-Latin text is replaced by "?", ₹ by "Rs.".
// ─────────────────────────────────────────────────────────────

const PAGE_W = 595; // A4 points
const PAGE_H = 842;
const MARGIN = 48;

const ascii = (v) =>
  String(v ?? "")
    .replace(/₹/g, "Rs.")
    .replace(/[–—]/g, "-")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[^\x20-\x7E]/g, "?");
const esc = (v) => ascii(v).replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");

/** "2026-12-16" → "16-12-2026" */
const dmy = (iso) => String(iso).split("-").reverse().join("-");

/** wrap text to roughly maxChars per line (Helvetica average width) */
const wrap = (text, maxChars) => {
  const words = ascii(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  for (const w of words) {
    if ((line + " " + w).trim().length > maxChars) {
      if (line) lines.push(line);
      line = w.length > maxChars ? w.slice(0, maxChars) : w;
    } else line = (line + " " + w).trim();
  }
  if (line) lines.push(line);
  return lines.length ? lines : [""];
};

/**
 * blocks: [{ type: "title"|"heading"|"text"|"note"|"row"|"gap", text?, label?, value? }]
 * → Buffer (valid PDF 1.4)
 */
const buildPdf = (blocks, footer) => {
  const pages = [];
  let ops = [];
  let y = PAGE_H - MARGIN;
  const newPage = () => {
    if (ops.length) pages.push(ops);
    ops = [];
    y = PAGE_H - MARGIN;
  };
  const ensure = (h) => {
    if (y - h < MARGIN + 30) newPage();
  };
  const text = (x, size, font, s) => ops.push(`BT /${font} ${size} Tf ${x} ${y} Td (${esc(s)}) Tj ET`);

  for (const b of blocks) {
    if (b.type === "gap") {
      y -= b.size || 8;
      continue;
    }
    if (b.type === "title") {
      ensure(30);
      text(MARGIN, 18, "F2", b.text);
      y -= 26;
      continue;
    }
    if (b.type === "heading") {
      ensure(28);
      y -= 6;
      text(MARGIN, 12, "F2", b.text);
      y -= 6;
      ops.push(`0.8 0.8 0.8 RG 0.6 w ${MARGIN} ${y} m ${PAGE_W - MARGIN} ${y} l S`);
      y -= 14;
      continue;
    }
    if (b.type === "note") {
      const lines = wrap(b.text, 92);
      const h = lines.length * 12 + 12;
      ensure(h);
      ops.push(`1 0.95 0.85 rg ${MARGIN} ${y - h + 8} ${PAGE_W - 2 * MARGIN} ${h} re f 0 0 0 rg`);
      y -= 4;
      for (const l of lines) {
        text(MARGIN + 8, 9.5, "F2", l);
        y -= 12;
      }
      y -= 10;
      continue;
    }
    if (b.type === "row") {
      const lines = wrap(b.value === undefined || b.value === null || b.value === "" ? "-" : b.value, 62);
      ensure(lines.length * 14);
      text(MARGIN, 10, "F1", b.label);
      for (const l of lines) {
        text(MARGIN + 170, 10, b.strong ? "F2" : "F1", l);
        y -= 14;
      }
      continue;
    }
    for (const l of wrap(b.text, 95)) {
      ensure(14);
      text(MARGIN, 10, "F1", l);
      y -= 14;
    }
  }
  pages.push(ops);

  // objects: 1 catalog, 2 pages, 3 F1, 4 F2, then (page, content) pairs
  const objs = [];
  const pageIds = pages.map((_, i) => 5 + i * 2);
  objs[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objs[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  objs[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
  objs[4] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>";
  pages.forEach((pageOps, i) => {
    const foot = `BT /F1 8 Tf ${MARGIN} 28 Td (${esc(`${footer || ""}   Page ${i + 1} of ${pages.length}`)}) Tj ET`;
    const stream = [...pageOps, foot].join("\n");
    const pid = pageIds[i];
    objs[pid] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${pid + 1} 0 R >>`;
    objs[pid + 1] = `<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`;
  });

  let out = "%PDF-1.4\n";
  const offsets = [];
  for (let i = 1; i < objs.length; i += 1) {
    offsets[i] = Buffer.byteLength(out, "latin1");
    out += `${i} 0 obj\n${objs[i]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < objs.length; i += 1) out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
};

const DISCLAIMER =
  "SYSTEM-GENERATED SUMMARY - NOT AN OFFICIAL TNPDCL INVOICE. Details were read from the TNPDCL bill-status website at the time shown below. Verify the amount and due date on the official TNPDCL website before payment.";

const inr = (n) => (n === null || n === undefined || n === "" ? "" : `Rs. ${Number(n).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const istStamp = (d) => {
  if (!d) return "";
  const t = new Date(new Date(d).getTime() + 330 * 60000);
  return `${t.toISOString().slice(0, 16).replace("T", " ")} IST`;
};

/** summary PDF of one stored bill document (plain object) */
const billSummaryPdf = (bill) => {
  const c = bill.consumer || {};
  const w = (bill.verification && bill.verification.warnings) || [];
  const blocks = [
    { type: "title", text: "EB Bill Details" },
    { type: "note", text: DISCLAIMER },
    { type: "heading", text: "Current Bill" },
    { type: "row", label: "Bill Amount (payable)", value: inr(bill.billAmount), strong: true },
    { type: "row", label: "Bill Month / Year", value: [bill.billMonth, bill.billYear].filter(Boolean).join(" ") },
    { type: "row", label: "Bill Date", value: bill.billDate },
    { type: "row", label: "Due Date", value: bill.dueDateText },
    { type: "row", label: "Billing Period", value: bill.billFromDate && bill.billToDate ? `${dmy(bill.billFromDate)} to ${dmy(bill.billToDate)}` : "" },
    { type: "row", label: "Units", value: bill.units ?? "" },
    { type: "row", label: "Account Description", value: bill.accountDescription },
    { type: "row", label: "Description", value: bill.description },
    { type: "heading", text: "Consumer Details" },
    { type: "row", label: "Consumer Name", value: c.name },
    { type: "row", label: "Service Connection No", value: bill.serviceConnectionNumber },
    { type: "row", label: "Consumer Number", value: c.consumerNumber },
    { type: "row", label: "Region / Circle", value: [c.region, c.circle].filter(Boolean).join(" / ") },
    { type: "row", label: "Section / Distribution", value: [c.section, c.distribution].filter(Boolean).join(" / ") },
    { type: "row", label: "Meter Number", value: c.meterNumber },
    { type: "row", label: "Service Status", value: c.serviceStatus },
    { type: "row", label: "Category / Tariff", value: [c.serviceCategory, c.tariffCode].filter(Boolean).join(" / ") },
    { type: "row", label: "Sanctioned Load", value: c.sanctionedLoad },
    { type: "row", label: "Address", value: c.address },
    { type: "heading", text: "Verification" },
    { type: "row", label: "Status", value: bill.verification ? bill.verification.status : "" },
    ...w.map((x) => ({ type: "text", text: `- ${x}` })),
    { type: "row", label: "Fetched At", value: istStamp(bill.fetchedAt) },
    { type: "row", label: "Source", value: "TNPDCL bill-status website (user-assisted enquiry)" },
  ];
  return buildPdf(blocks, "System-generated summary - not an official TNPDCL invoice");
};

/** EB_Bill_Summary_<service no>_<period>.pdf */
const summaryFileName = (bill) => `EB_Bill_Summary_${String(bill.serviceConnectionNumber || "").replace(/\D/g, "")}_${bill.periodKey}.pdf`;

module.exports = { buildPdf, billSummaryPdf, summaryFileName, DISCLAIMER, ascii };
