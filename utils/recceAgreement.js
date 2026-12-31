// Rental agreement of a recce: standard text (Tamil / English) from the recce details → PDF.
// The wording follows Adinn's printed agreement; the executive can edit every line before saving.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const PDFDocument = require("pdfkit");
const { PutObjectCommand } = require("@aws-sdk/client-s3");
const { nowIST } = require("./updatedAt");
const { CDN_BASE_URL } = require("../middleware/dynamicFileUpload");

const FONT = path.join(__dirname, "../config/fonts/HindMadurai-Regular.ttf"); // has Tamil and English
const FONT_BOLD = path.join(__dirname, "../config/fonts/HindMadurai-SemiBold.ttf");

// ── numbers in words ─────────────────────────────────────────
const TA_ONES = ["", "ஒன்று", "இரண்டு", "மூன்று", "நான்கு", "ஐந்து", "ஆறு", "ஏழு", "எட்டு", "ஒன்பது", "பத்து", "பதினொன்று", "பன்னிரண்டு", "பதிமூன்று", "பதினான்கு", "பதினைந்து", "பதினாறு", "பதினேழு", "பதினெட்டு", "பத்தொன்பது"];
const TA_TENS = ["", "", "இருபது", "முப்பது", "நாற்பது", "ஐம்பது", "அறுபது", "எழுபது", "எண்பது", "தொண்ணூறு"];
const TA_TENS_AND = ["", "", "இருபத்து", "முப்பத்து", "நாற்பத்து", "ஐம்பத்து", "அறுபத்து", "எழுபத்து", "எண்பத்து", "தொண்ணூற்று"];
const TA_HUNDREDS = ["", "நூறு", "இருநூறு", "முந்நூறு", "நானூறு", "ஐந்நூறு", "அறுநூறு", "எழுநூறு", "எண்ணூறு", "தொள்ளாயிரம்"];
const TA_HUNDREDS_AND = ["", "நூற்று", "இருநூற்று", "முந்நூற்று", "நானூற்று", "ஐந்நூற்று", "அறுநூற்று", "எழுநூற்று", "எண்ணூற்று", "தொள்ளாயிரத்து"];

const taBelow100 = (n) => (n < 20 ? TA_ONES[n] : n % 10 ? `${TA_TENS_AND[Math.floor(n / 10)]} ${TA_ONES[n % 10]}` : TA_TENS[n / 10]);
/** 60 → "அறுபதாயிர" (+ ம் / த்து) */
const taThousands = (n) => {
  if (n === 1) return "ஆயிர";
  if (n === 3) return "மூவாயிர";
  const w = taBelow100(n);
  if (n === 11) return "பதினோராயிர";
  if (w.endsWith("ஒன்று")) return w.replace(/ஒன்று$/, "ஓராயிர");
  return w.replace(/ு$/, "ாயிர");
};
const tamilWords = (n) => {
  const out = [];
  let r = Math.round(n);
  if (r >= 1e7) {
    const c = Math.floor(r / 1e7);
    r %= 1e7;
    out.push(c === 1 ? "ஒரு" : tamilWords(c), r ? "கோடியே" : "கோடி");
  }
  if (r >= 1e5) {
    const l = Math.floor(r / 1e5);
    r %= 1e5;
    out.push(l === 1 ? "ஒரு" : taBelow100(l), r ? "லட்சத்து" : "லட்சம்");
  }
  if (r >= 1000) {
    const t = Math.floor(r / 1000);
    r %= 1000;
    out.push(taThousands(t) + (r ? "த்து" : "ம்"));
  }
  if (r >= 100) {
    const h = Math.floor(r / 100);
    r %= 100;
    out.push((r ? TA_HUNDREDS_AND : TA_HUNDREDS)[h]);
  }
  if (r) out.push(taBelow100(r));
  return out.join(" ");
};

const EN_ONES = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
const EN_TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
const englishWords = (n) => {
  const out = [];
  let r = Math.round(n);
  for (const [size, name] of [[1e7, "Crore"], [1e5, "Lakh"], [1000, "Thousand"], [100, "Hundred"]]) {
    if (r >= size) out.push(englishWords(Math.floor(r / size)), name);
    r %= size;
  }
  if (r >= 20) out.push(EN_TENS[Math.floor(r / 10)]);
  if (r) out.push(EN_ONES[r < 20 ? r : r % 10]);
  return out.filter(Boolean).join(" ");
};

const money = (n) => Math.round(Number(n) || 0).toLocaleString("en-IN");

// ── dates ("YYYY-MM-DD") ─────────────────────────────────────
const TA_MONTHS = ["ஜனவரி", "பிப்ரவரி", "மார்ச்", "ஏப்ரல்", "மே", "ஜூன்", "ஜூலை", "ஆகஸ்ட்", "செப்டம்பர்", "அக்டோபர்", "நவம்பர்", "டிசம்பர்"];
const EN_MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const parts = (d) => String(d).split("-").map(Number);
const dotted = (d) => String(d).split("-").reverse().join(".");

/** whole months from start to end (both days included); null when it is not a whole number of months */
const monthsBetween = (start, end) => {
  const [y, m, d] = parts(start);
  const next = new Date(`${end}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  const n = (next.getUTCFullYear() - y) * 12 + next.getUTCMonth() + 1 - m;
  return n > 0 && next.getUTCDate() === d ? n : null;
};
const taPeriod = (n) => {
  if (!n) return "";
  const y = Math.floor(n / 12);
  const m = n % 12;
  if (!m) return y === 1 ? "ஒரு வருடத்திற்கு " : `${y} வருடங்களுக்கு `;
  const months = m === 1 ? "ஒரு மாதத்திற்கு " : `${m} மாதங்களுக்கு `;
  return y ? `${y} ${y === 1 ? "வருடம்" : "வருடங்கள்"} ${months}` : months;
};
const enPeriod = (n) => {
  if (!n) return "";
  const unit = (v, w) => (v ? `${v} ${w}${v > 1 ? "s" : ""}` : "");
  return `for a period of ${[unit(Math.floor(n / 12), "year"), unit(n % 12, "month")].filter(Boolean).join(" ")} `;
};

// ── details used by the agreement ────────────────────────────
const interested = (recce) => (recce.landlords || []).filter((l) => l.status === "Interested");

const agreementData = (recce) => {
  const { negotiation: n = {}, agreement: a = {} } = recce;
  return {
    language: a.language || "ta",
    stampSpace: a.stampSpace !== false,
    startDate: a.startDate,
    endDate: a.endDate,
    rent: n.finalRent || 0,
    rentPeriod: n.rentPeriod,
    advance: n.advanceAmount || 0,
    deposit: n.depositAmount || 0,
    escalation: n.escalationPercent || 0,
    landlords: interested(recce).map((l) => ({ name: l.name, address: l.address, percent: l.sharePercent, amount: l.shareAmount })),
    sites: (recce.sites || []).map((s) => ({
      name: s.siteName,
      address: [s.address, s.landmark, s.taluk, s.city].filter(Boolean).join(", "),
      boardType: s.boardType,
      width: s.widthFt,
      height: s.heightFt,
    })),
  };
};
/** changes when anything printed in the agreement changes */
const dataKeyOf = (recce) => crypto.createHash("sha1").update(JSON.stringify(agreementData(recce))).digest("hex");

// ── standard text ────────────────────────────────────────────
const isWall = (d) => d.sites.every((s) => s.boardType.startsWith("Wall"));
const TA_BOARD = { Unipole: "யூனிபோல்", Hoarding: "விளம்பர பலகை", "Wall Hoarding": "சுவர் விளம்பர பலகை", "Wall Graphic": "சுவர் விளம்பரம்", "Digital Hoarding": "டிஜிட்டல் விளம்பர பலகை", "Pole Kiosk": "போல் கியாஸ்க்" };
const TA_RENT = { Monthly: "ஒரு மாதத்திற்கு", Quarterly: "மூன்று மாதங்களுக்கு", "Half-yearly": "ஆறு மாதங்களுக்கு", Yearly: "ஒரு வருடத்திற்கு" };
const EN_RENT = { Monthly: "per month", Quarterly: "for every 3 months", "Half-yearly": "for every 6 months", Yearly: "per year" };

const tamilText = (d) => {
  const [y, m, day] = parts(d.startDate);
  const rs = (n) => `ரூ.${money(n)}/- (ரூபாய் ${tamilWords(n)} மட்டும்)`;
  const one = d.sites.length === 1 ? d.sites[0] : null;
  const wall = isWall(d);
  return {
    title: "விளம்பர பலகை வாடகை ஒப்பந்தப் பத்திரம்",
    dateLine: `${y}-ம் வருடம் ${TA_MONTHS[m - 1]} மாதம் ${day}-ம் தேதி`,
    parties: [
      d.landlords.length === 1
        ? `${d.landlords[0].address} என்ற முகவரியில் உள்ள ${d.landlords[0].name} அவர்கள் 1வது பார்ட்டியாகவும்.`
        : `${d.landlords.map((l, i) => `${i + 1}. ${l.name}, ${l.address}`).join("\n")}\nஆகியோர் 1வது பார்ட்டியாகவும்.`,
      "மதுரை மாவட்டம், மதுரை பைபாஸ் ரோடு, வானமாமலை நகர் முதல் குறுக்குத்தெரு, பிளாட் எண். 29ல் இயங்கும் ஆடின் அட்வர்டைசிங் சர்வீசஸ் லிட் நிறுவனம் 2வது பார்ட்டியாகவும்.",
      "ஆகிய நாம் 2 பார்ட்டியும் சேர்ந்து ஏற்படுத்திக்கொண்ட விளம்பர பலகை வாடகை ஒப்பந்த பத்திரம்.",
    ].join("\n\n"),
    subject: one
      ? `இதில் 1வது பார்ட்டிக்கு சொந்தமான, ${one.address} என்ற விலாசத்தில் இருக்கும் ${wall ? "கட்டிடத்தின் சுவற்றில்" : "இடத்தில்"} ${one.width} அடி அகலம் ${one.height} அடி உயரத்தில் ${TA_BOARD[one.boardType]} செய்வதற்கு 2வது பார்ட்டிக்கு 1வது பார்ட்டி அனுமதி வழங்குவது சம்மந்தமான ஒப்பந்தம்.`
      : `இதில் 1வது பார்ட்டிக்கு சொந்தமான, கீழே விபரம் கொடுக்கப்பட்டுள்ள ${d.sites.length} இடங்களில் விளம்பரம் செய்வதற்கு 2வது பார்ட்டிக்கு 1வது பார்ட்டி அனுமதி வழங்குவது சம்மந்தமான ஒப்பந்தம்.`,
    clauses: [
      `இந்த வாடகை ஒப்பந்தம் ${dotted(d.startDate)} முதல் ${dotted(d.endDate)} முடிய ${taPeriod(monthsBetween(d.startDate, d.endDate))}அமலில் இருக்க வேண்டியது.`,
      `இந்த வாடகை ஒப்பந்தம் ${TA_RENT[d.rentPeriod]} ${rs(d.rent)} வீதம் வாடகை நிர்ணயம் செய்யப்பட்டுள்ளது.`,
      d.escalation > 0 && `மேற்படி வாடகை ஒவ்வொரு வருடமும் ${d.escalation}% வீதம் உயர்த்தி வழங்கப்படும்.`,
      d.advance > 0 && `முன்பணமாக ${rs(d.advance)} 2வது பார்ட்டி 1வது பார்ட்டிக்கு வழங்க ஒத்துக்கொள்கிறது.`,
      d.deposit > 0 && `வைப்புத்தொகையாக ${rs(d.deposit)} 2வது பார்ட்டி 1வது பார்ட்டிக்கு வழங்க ஒத்துக்கொள்கிறது.`,
      d.landlords.length > 1 && "மேற்படி வாடகை 1வது பார்ட்டியில் உள்ள உரிமையாளர்களுக்கு கீழே உள்ள பங்கு அட்டவணைப்படி பிரித்து வழங்கப்படும்.",
      `நம்மில் 1வது பார்ட்டிக்கு சொந்தமான இதனடியில் கண்ட இடத்தில் 2வது பார்ட்டி தன் வசதிக்கேற்ப ${one ? "மேலே" : "கீழே"} குறிப்பிடப்பட்டுள்ள அளவில் பிளக்ஸ் விளம்பரம் மட்டும் செய்து கொள்ள வேண்டியது.`,
      "ஒப்பந்த காலம் முடியும்வரை விளம்பர பலகையில் பிளக்ஸ்-ல் அவ்வப்பொழுது தேவையான மாற்றங்களை செய்ய 2வது பார்ட்டிக்கு உரிமை உண்டு.",
      "மேற்படி ஒப்பந்தகாலத்தில் மேற்படி விளம்பர பலகையை அழிக்கவோ, அல்லது மறைக்கத்தக்கவாறோ வேறு வகையில் மேற்படி விளம்பரத்திற்கு இடையூறு விளைவிக்கவோ 1வது பார்ட்டிக்கு உரிமை இல்லை. அரசாங்கம் சம்மந்தமாக ஏதேனும் பிரச்சனைகள் மற்றும் வரி செலுத்தவேண்டி வந்தால் 2வது பார்ட்டியையே சார்ந்தது.",
      "ஆபாசமான விளம்பரமோ அல்லது கட்சி விளம்பரமோ அல்லது எந்த மதத்தையும் புண்படுத்தும் விளம்பரமோ எழுதுவதில்லை என்றும் 2வது பார்ட்டி ஒத்துக்கொள்கிறது. அரசாங்க விதிகளுக்குட்பட்டு மட்டும் விளம்பரம் செய்ய 2வது பார்ட்டி ஒத்துக்கொள்கிறது.",
      `இந்த ஒப்பந்தம் நிறுத்தும் பட்சத்தில் 2வது பார்ட்டி ${wall ? "சுவரை" : "இடத்தை"} சுத்தம் செய்து ஒப்படைக்க வேண்டும்.`,
      "ஏதேனும் சேதம் மூன்றாம் பார்ட்டிக்கு ஏற்பட்டால் 2வது பார்ட்டி பொறுப்பு.",
    ].filter(Boolean),
    closing: "இந்த ஒப்பந்தப்படிக்கு நாம் இரு பார்ட்டிகளும் மனப்பூர்வமாக சம்மதித்து இந்த விளம்பர ஒப்பந்தம் ஏற்படுத்திக்கொண்டிருக்கிறோம்.",
  };
};

const englishText = (d) => {
  const [y, m, day] = parts(d.startDate);
  const rs = (n) => `Rs.${money(n)}/- (Rupees ${englishWords(n)} only)`;
  const one = d.sites.length === 1 ? d.sites[0] : null;
  const wall = isWall(d);
  return {
    title: "ADVERTISEMENT HOARDING RENTAL AGREEMENT",
    dateLine: `This agreement is made on ${day} ${EN_MONTHS[m - 1]} ${y}`,
    parties: [
      d.landlords.length === 1
        ? `Between ${d.landlords[0].name}, ${d.landlords[0].address}, hereinafter called the 1st Party.`
        : `Between\n${d.landlords.map((l, i) => `${i + 1}. ${l.name}, ${l.address}`).join("\n")}\nhereinafter together called the 1st Party.`,
      "And Adinn Advertising Services Ltd, Plot No. 29, 1st Cross Street, Vanamamalai Nagar, Madurai Bypass Road, Madurai District, hereinafter called the 2nd Party.",
      "Both parties have together entered into this advertisement hoarding rental agreement.",
    ].join("\n\n"),
    subject: one
      ? `The 1st Party permits the 2nd Party to put up a ${one.boardType} of ${one.width} feet width and ${one.height} feet height ${wall ? "on the wall of the building" : "at the place"} owned by the 1st Party at ${one.address}.`
      : `The 1st Party permits the 2nd Party to put up advertisements at the ${d.sites.length} places owned by the 1st Party, as described below.`,
    clauses: [
      `This rental agreement is in force from ${dotted(d.startDate)} to ${dotted(d.endDate)} ${enPeriod(monthsBetween(d.startDate, d.endDate))}`.trim() + ".",
      `The rent is fixed at ${rs(d.rent)} ${EN_RENT[d.rentPeriod]}.`,
      d.escalation > 0 && `The rent will be increased by ${d.escalation}% every year.`,
      d.advance > 0 && `The 2nd Party agrees to pay an advance of ${rs(d.advance)} to the 1st Party.`,
      d.deposit > 0 && `The 2nd Party agrees to pay a deposit of ${rs(d.deposit)} to the 1st Party.`,
      d.landlords.length > 1 && "The rent will be divided among the owners in the 1st Party as per the share table below.",
      `The 2nd Party may put up only flex advertisements, in the size mentioned ${one ? "above" : "below"}, at the place owned by the 1st Party, as convenient to the 2nd Party.`,
      "The 2nd Party has the right to make the required changes to the flex on the hoarding from time to time until the agreement period ends.",
      "During the agreement period the 1st Party has no right to destroy or hide the hoarding, or to disturb the advertisement in any other way. Any issue with the Government, and any tax to be paid, is the responsibility of the 2nd Party.",
      "The 2nd Party agrees not to display obscene advertisements, political party advertisements or advertisements that hurt any religion, and to advertise only as per Government rules.",
      `If this agreement is ended, the 2nd Party must clean the ${wall ? "wall" : "place"} and hand it over.`,
      "The 2nd Party is responsible for any damage caused to a third party.",
    ].filter(Boolean),
    closing: "Both parties wholeheartedly agree to the above and have entered into this advertisement agreement.",
  };
};

const standardText = (d) => (d.language === "en" ? englishText(d) : tamilText(d));

const LABELS = {
  ta: {
    first: "1வது பார்ட்டி", second: "2வது பார்ட்டி", witnesses: "சாட்சிகள்",
    share: "உரிமையாளர்களின் பங்கு விபரம்", shareHead: ["வ.எண்", "பெயர்", "பங்கு (%)", "வாடகை (ரூ.)"], total: "மொத்தம்",
    sites: "விளம்பர பலகை செய்யவேண்டிய இடத்தின் விபரம்", siteHead: ["வ.எண்", "இடம்", "வகை", "அகலம் x உயரம் (அடி)"],
    board: (b) => TA_BOARD[b] || b,
  },
  en: {
    first: "1st Party", second: "2nd Party", witnesses: "Witnesses",
    share: "Share of the owners", shareHead: ["S.No", "Name", "Share (%)", "Rent (Rs.)"], total: "Total",
    sites: "Details of the place of advertisement", siteHead: ["S.No", "Place", "Type", "Width x Height (ft)"],
    board: (b) => b,
  },
};

// ── PDF ──────────────────────────────────────────────────────
const LEFT = 60;
const WIDTH = 595.28 - LEFT * 2;
const BOTTOM = 95; // room for the signatures under every page
const STAMP_TOP = 400; // printed stamp paper: the text starts below the stamp

/** fontkit shapes a whole string in the script of its first letter: shape Tamil and other text apart, else "Road-கொ…" breaks */
const shapeByScript = (font) => {
  const layout = font.layout.bind(font);
  font.layout = (str, ...args) => {
    const runs = str.match(/[\u0B80-\u0BFF\u200C\u200D]+|[^\u0B80-\u0BFF\u200C\u200D]+/g) || [];
    if (runs.length < 2) return layout(str, ...args);
    const all = runs.map((x) => layout(x, ...args));
    return { glyphs: all.flatMap((x) => x.glyphs), positions: all.flatMap((x) => x.positions), advanceWidth: all.reduce((t, x) => t + x.advanceWidth, 0) };
  };
};

const renderAgreementPdf = (d, text) =>
  new Promise((resolve, reject) => {
    const L = LABELS[d.language];
    const doc = new PDFDocument({ size: "A4", margins: { top: 60, left: LEFT, right: LEFT, bottom: BOTTOM }, bufferPages: true, info: { Title: text.title, Author: "Adinn" } });
    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    doc.registerFont("text", FONT);
    doc.registerFont("bold", FONT_BOLD);
    for (const name of ["text", "bold"]) shapeByScript(doc.font(name)._font.font);

    const limit = () => doc.page.height - BOTTOM;
    const need = (h) => { if (doc.y + h > limit()) doc.addPage(); };
    const para = (t, o = {}) => {
      doc.font("text").fontSize(12).text(t, LEFT, doc.y, { width: WIDTH, align: "justify", lineGap: 3, ...o });
      doc.moveDown(0.7);
    };
    const table = (title, head, rows, widths, right, boldLast) => {
      const pad = 6;
      const w = widths.map((x) => x * WIDTH);
      const heightOf = (r, f) => { doc.font(f).fontSize(10.5); return Math.max(...r.map((c, i) => doc.heightOfString(c, { width: w[i] - pad * 2 }))) + pad * 2; };
      const row = (r, f) => {
        const h = heightOf(r, f);
        if (doc.y + h > limit()) doc.addPage();
        const y = doc.y;
        let x = LEFT;
        r.forEach((c, i) => {
          doc.lineWidth(0.6).rect(x, y, w[i], h).stroke("#555555");
          doc.fillColor("black").font(f).fontSize(10.5).text(c, x + pad, y + pad, { width: w[i] - pad * 2, align: right.includes(i) ? "right" : "left" });
          x += w[i];
        });
        doc.y = y + h;
      };
      const total = 24 + heightOf(head, "bold") + rows.reduce((t, r) => t + heightOf(r, "bold"), 0);
      need(total < limit() - 60 ? total : 100); // not split over two pages, unless it is longer than a page
      doc.font("bold").fontSize(12).text(title, LEFT, doc.y, { width: WIDTH, underline: true });
      doc.moveDown(0.4);
      row(head, "bold");
      rows.forEach((r, i) => row(r, boldLast && i === rows.length - 1 ? "bold" : "text"));
      doc.moveDown(1);
    };

    if (d.stampSpace) doc.y = STAMP_TOP;
    doc.font("bold").fontSize(17).text(text.title, LEFT, doc.y, { width: WIDTH, align: "center" });
    doc.moveDown(0.3);
    doc.font("text").fontSize(12.5).text(text.dateLine, { width: WIDTH, align: "center" });
    doc.moveDown(0.8);
    para(text.parties);
    if (d.stampSpace) doc.addPage(); // only the parties are on the stamp paper
    para(text.subject);
    text.clauses.forEach((c, i) => {
      doc.font("text").fontSize(12);
      need(Math.min(doc.heightOfString(c, { width: WIDTH - 28, lineGap: 3 }), 40));
      const y = doc.y;
      doc.text(`${i + 1}.`, LEFT, y, { width: 26 });
      doc.text(c, LEFT + 28, y, { width: WIDTH - 28, align: "justify", lineGap: 3 });
      doc.moveDown(0.5);
    });
    doc.moveDown(0.4);
    if (d.landlords.length > 1) {
      const rows = d.landlords.map((l, i) => [String(i + 1), l.name, String(l.percent), money(l.amount)]);
      table(L.share, L.shareHead, [...rows, ["", L.total, "100", money(d.rent)]], [0.12, 0.46, 0.18, 0.24], [2, 3], true);
    }
    para(text.closing);
    table(L.sites, L.siteHead, d.sites.map((s, i) => [String(i + 1), `${s.name}\n${s.address}`, L.board(s.boardType), `${s.width} x ${s.height}`]), [0.12, 0.46, 0.2, 0.22], []);

    // signatures: every landlord, Adinn, two witnesses
    const signRow = 52;
    need(signRow * d.landlords.length + 20);
    const top = doc.y;
    d.landlords.forEach((l, i) => {
      const y = top + signRow * i + 34;
      doc.font("text").fontSize(11).text(`${d.landlords.length > 1 ? `${i + 1}. ` : ""}${l.name}`, LEFT, y, { width: WIDTH / 2 - 10, lineBreak: false, ellipsis: true });
    });
    doc.y = top + signRow * d.landlords.length + 12;
    need(90);
    doc.font("bold").fontSize(12).text(L.witnesses, LEFT, doc.y);
    doc.font("text");
    for (const n of [1, 2]) doc.text(`${n}.`, LEFT, doc.y + 14);

    const { start, count } = doc.bufferedPageRange();
    for (let i = start; i < start + count; i++) {
      doc.switchToPage(i);
      doc.page.margins.bottom = 0; // writing in the margin must not add a page
      doc.font("text").fontSize(12).fillColor("black");
      doc.text(L.first, LEFT, doc.page.height - 50, { width: WIDTH / 2, lineBreak: false });
      doc.text(L.second, LEFT + WIDTH / 2, doc.page.height - 50, { width: WIDTH / 2, align: "right", lineBreak: false });
      if (count > 1) doc.fontSize(9).text(`${i + 1} / ${count}`, LEFT, doc.page.height - 30, { width: WIDTH, align: "center", lineBreak: false });
    }
    doc.end();
  });

// ── storing the PDF, in the same place as the uploads of dynamicFileUpload ──
const FOLDER = "recceAgreements";

const saveRecceFile = async (buffer, originalName) => {
  const fileName = `${Date.now()}-${originalName}`;
  let filePath;
  if (process.env.STORAGE_TYPE === "space") {
    const Key = `Rental-OOH/${FOLDER}/${fileName}`;
    await require("../config/spaces").send(
      new PutObjectCommand({ Bucket: process.env.DO_SPACES_BUCKET || "adinn-space", Key, Body: buffer, ACL: "public-read", ContentType: "application/pdf", ContentDisposition: "inline" }),
    );
    filePath = `${CDN_BASE_URL}/${Key}`;
  } else {
    const dir = path.join(process.cwd(), process.env.LOCAL_UPLOAD_PATH || "public", FOLDER);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, fileName), buffer);
    filePath = `${process.env.LOCAL_BASE_URL || "http://localhost:5000"}/public/${FOLDER}/${fileName}`;
  }
  return { originalName, fileName, filePath, mimeType: "application/pdf", size: buffer.length, uploadedAt: nowIST() };
};

module.exports = { saveRecceFile, tamilWords, englishWords, monthsBetween, interested, agreementData, dataKeyOf, standardText, renderAgreementPdf };
