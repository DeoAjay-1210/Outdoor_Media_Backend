// Recce steps 1–5: site capture → landlords → negotiation → agreement (PDF) → advance → submit. No DB; files go to a temp folder.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
process.env.STORAGE_TYPE = "local";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recce-"));
const cwd = process.cwd();
process.chdir(dir); // uploads are stored under the working folder
process.env.LOCAL_UPLOAD_PATH = "public";
const Recce = require("../models/Admin/RecceSchema/RecceSchema");
const F = require("../controllers/Admin/RecceController/RecceCaptureController");
const A = require("../utils/recceAgreement");
const { processFile } = require("../middleware/dynamicFileUpload").createUploader("recceDocuments");
test.after(() => { process.chdir(cwd); fs.rmSync(dir, { recursive: true, force: true }); });

const EXEC = { userType: 7, userName: "Harish", userId: "6b31ecbf9531f4760c461f25" };
const site = (o) => ({ siteName: "Anna Salai", state: "Tamil Nadu", city: "Chennai", address: "24, Anna Salai", boardType: "Hoarding", light: "Front Light", widthFt: 20, heightFt: 40, areaSqFt: 800, frontViewUrl: "https://cdn/x.jpg", ...o });
let doc;
const newRecce = (sites = [site(), site({ siteName: "RK Nagar", boardType: "Wall Hoarding" })]) => {
  doc = new Recce({ sites, createdUser: EXEC.userId });
  doc.save = async () => { await doc.validate(); return doc; };
};
Recce.findOne = (q) => {
  const hit = String(q._id) === String(doc._id) && (!("createdUser" in q) || String(q.createdUser) === String(doc.createdUser)) ? doc : null;
  return Object.assign(Promise.resolve(hit), { lean: async () => hit && hit.toObject() });
};
const call = async (fn, body, { user = EXEC, files = [] } = {}) => {
  const res = { status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await fn({ body: { recceId: String(doc._id), ...body }, query: { id: String(doc._id) }, user, files, fileOf: processFile, processFile }, res);
  return res;
};
const ok = (r) => { assert.strictEqual(r.code, 200, JSON.stringify(r.body)); return r.body.data; };
const bad = (r, code, rx) => { assert.strictEqual(r.code, code, JSON.stringify(r.body)); assert.match(r.body.message, rx); };

const ramesh = (o) => ({ name: "Ramesh", phone: "9843011223", address: "24, Anna Salai", status: "Interested", ...o });
const priya = (o) => ({ name: "Priya", phone: "9843011224", address: "24, Anna Salai", status: "Interested", ...o });
const deal = (o) => ({ rentPeriod: "Monthly", finalRent: 200000, advanceAmount: 500000, tenureValue: 3, tenureUnit: "Years", escalationPercent: 5, offers: [{ date: "2026-12-28", landlordAsked: 250000, weOffered: 180000 }], ...o });
const terms = (o) => ({ language: "ta", startDate: "2027-01-01", endDate: "2029-12-31", shareMode: "percentage", ...o });
const kyc = (l, o) => ({ _id: String(l._id), sharePercent: 50, aadhaarNumber: "123412341234", panNumber: "abcde1234f", bank: { accountName: l.name, bankName: "SBI", accountNumber: "123456789", ifsc: "sbin0001234" }, ...o });
const kycFiles = () => doc.landlords.flatMap((l) => ["aadhaar", "pan", "bank"].map((k) => ({ fieldname: `${k}_${l._id}`, originalname: `${k}.jpg`, filename: `${k}.jpg`, mimetype: "image/jpeg", size: 9 })));
const toStep4 = async () => {
  newRecce();
  ok(await call(F.saveStep2, { landlords: [ramesh(), priya()] }));
  ok(await call(F.saveStep3, { negotiation: deal() }));
};

test("R1 landlords: only the Site Executive; site capture first; follow-up, not interested, then interested", async () => {
  newRecce();
  bad(await call(F.saveStep2, { landlords: [ramesh()] }, { user: { userType: 2 } }), 403, /Only Site Executive/);
  bad(await call(F.saveStep2, { landlords: [ramesh({ phone: "98" })] }), 400, /10 digits/);
  bad(await call(F.saveStep2, { landlords: [ramesh({ status: "Not Available" })] }), 400, /follow-up date/);
  bad(await call(F.saveStep2, { landlords: [ramesh({ status: "Not Available", followUpDate: "2027-01-05" })] }), 400, /No landlord is interested yet/);

  let d = ok(await call(F.saveStep2, { isDraft: true, landlords: [ramesh({ status: "Not Available", followUpDate: "2027-01-05", newHistory: [{ type: "Meeting", date: "2026-12-28T10:00:00Z", remark: "Not at home" }] })] }));
  assert.deepStrictEqual([d.recce.status, d.recce.isDraft, d.recce.currentStep], ["Follow-up", false, "Landlord"]);
  const saved = d.recce.landlords[0];
  assert.deepStrictEqual([saved.history[0].by, saved.history[0].status], ["Harish", "Not Available"]);

  d = ok(await call(F.saveStep2, { isDraft: true, landlords: [{ ...ramesh({ status: "Not Interested" }), _id: String(saved._id) }] }));
  assert.strictEqual(d.recce.status, "Rejected");
  assert.strictEqual(d.recce.landlords[0].history.length, 1); // the history cannot be lost

  d = ok(await call(F.saveStep2, { landlords: [{ ...ramesh(), _id: String(saved._id) }] }));
  assert.deepStrictEqual([d.recce.status, d.recce.currentStep, String(d.recce.landlords[0]._id)], ["In Progress", "Negotiation", String(saved._id)]);

  newRecce([]);
  bad(await call(F.saveStep2, { landlords: [ramesh()] }), 400, /Site Capture first/);
});

test("R2 negotiation: a saved offer stays as it was said; the final amount is needed to go on", async () => {
  newRecce();
  bad(await call(F.saveStep3, { negotiation: deal() }), 400, /Add a landlord/);
  ok(await call(F.saveStep2, { landlords: [ramesh()] }));
  bad(await call(F.saveStep3, { negotiation: deal({ finalRent: 0 }) }), 400, /final rent/);
  let d = ok(await call(F.saveStep3, { isDraft: true, negotiation: deal({ finalRent: 0 }) }));
  assert.deepStrictEqual([d.recce.status, d.recce.currentStep], ["Draft", "Negotiation"]);
  const first = d.recce.negotiation.offers[0];
  d = ok(await call(F.saveStep3, { negotiation: deal({ offers: [{ _id: String(first._id), landlordAsked: 1 }, { date: "2026-12-29", landlordAsked: 210000, weOffered: 200000 }] }) }));
  assert.deepStrictEqual(d.recce.negotiation.offers.map((o) => [o.landlordAsked, o.by]), [[250000, "Harish"], [210000, "Harish"]]);
  assert.deepStrictEqual([d.recce.currentStep, d.recce.landlords[0].sharePercent, d.recce.landlords[0].shareAmount], ["Agreement", 100, 200000]);
});

test("R3 shares: percentage or amount, the other half is worked out and the last one takes the rounding", async () => {
  await toStep4();
  const [a, b] = doc.landlords;
  let d = ok(await call(F.saveStep4, { isDraft: "true", agreement: JSON.stringify(terms()), landlords: JSON.stringify([kyc(a, { sharePercent: 33.33 }), kyc(b, { sharePercent: 66.67 })]) }));
  assert.deepStrictEqual(d.recce.landlords.map((l) => l.shareAmount), [66660, 133340]);
  d = ok(await call(F.saveStep4, { isDraft: true, agreement: terms({ shareMode: "amount" }), landlords: [kyc(a, { shareAmount: 140000 }), kyc(b, { shareAmount: 60000 })] }));
  assert.deepStrictEqual(d.recce.landlords.map((l) => l.sharePercent), [70, 30]);
  ok(await call(F.saveStep4, { isDraft: true, agreement: terms({ shareMode: "amount" }), landlords: [kyc(a, { shareAmount: 140000 }), kyc(b, { shareAmount: 50000 })] }));
  bad(await call(F.previewAgreement, {}), 400, /add up to the final rent/);
  ok(await call(F.saveStep4, { isDraft: true, agreement: terms(), landlords: [kyc(a), kyc(b, { sharePercent: 40 })] }));
  bad(await call(F.previewAgreement, {}), 400, /add up to 100%/);
});

test("R4 agreement: preview stores nothing; edit, save, change of details → again; another PDF; KYC needed; then advance and submit", async () => {
  await toStep4();
  const step4 = (o, files) => call(F.saveStep4, { agreement: terms(), landlords: doc.landlords.map((l) => kyc(l)), ...o }, { files });
  bad(await step4({}), 400, /upload the Aadhaar card/);
  bad(await call(F.saveStep4, { agreement: terms(), landlords: [kyc(doc.landlords[0], { panNumber: "12" }), kyc(doc.landlords[1])] }, { files: kycFiles() }), 400, /PAN is not valid/);
  bad(await step4({}, kycFiles()), 400, /Generate and save the agreement/);
  ok(await step4({ isDraft: true }, kycFiles()));

  const p = ok(await call(F.previewAgreement, {}));
  assert.strictEqual(Buffer.from(p.pdf, "base64").subarray(0, 5).toString(), "%PDF-");
  assert.strictEqual(doc.agreement.file, null);
  assert.match(p.text.parties, /1\. Ramesh.*\n2\. Priya/);
  assert.match(p.text.clauses.join(), /01\.01\.2027 முதல் 31\.12\.2029 முடிய 3 வருடங்களுக்கு/);
  assert.match(p.text.clauses.join(), /ரூ\.2,00,000\/- \(ரூபாய் இரண்டு லட்சம் மட்டும்\)/);

  const edited = { ...p.text, clauses: [...p.text.clauses, "கூடுதல் நிபந்தனை"] };
  let d = ok(await call(F.saveAgreement, { text: edited, dataKey: p.dataKey }));
  assert.ok(d.agreementCurrent && d.recce.agreement.source === "generated");
  assert.ok(fs.existsSync(path.join(dir, "public", "recceAgreements", d.recce.agreement.file.fileName)));
  assert.strictEqual(ok(await call(F.previewAgreement, {})).text.clauses.at(-1), "கூடுதல் நிபந்தனை"); // the edited text comes back
  assert.notStrictEqual(ok(await call(F.previewAgreement, { fresh: true })).text.clauses.at(-1), "கூடுதல் நிபந்தனை");
  d = ok(await step4({}));
  assert.strictEqual(d.recce.currentStep, "Advance Request");

  // the rent changes after the agreement was saved
  d = ok(await call(F.saveStep3, { negotiation: deal({ finalRent: 210000 }) }));
  assert.deepStrictEqual([d.agreementCurrent, d.recce.currentStep], [false, "Agreement"]);
  bad(await step4({}), 400, /changed after the agreement was saved/);
  bad(await call(F.saveAgreement, { text: edited, dataKey: p.dataKey }), 400, /Generate the agreement again/);

  bad(await call(F.uploadAgreement, {}, { files: [{ fieldname: "agreement", originalname: "a.jpg" }] }), 400, /as a PDF/);
  d = ok(await call(F.uploadAgreement, {}, { files: [{ fieldname: "agreement", originalname: "a.pdf", filename: "a.pdf", mimetype: "application/pdf" }] }));
  assert.ok(d.agreementCurrent && d.recce.agreement.source === "uploaded");
  ok(await step4({}));

  const items = (x, y) => [{ landlordId: String(doc.landlords[0]._id), amount: x }, { landlordId: String(doc.landlords[1]._id), amount: y }];
  bad(await call(F.saveStep5, { items: items(250000, 200000) }), 400, /add up to the total advance/);
  assert.notStrictEqual(doc.status, "Pending Approval");
  d = ok(await call(F.saveStep5, { isDraft: true, items: items(250000, 200000) }));
  assert.strictEqual(d.recce.status, "Draft");
  d = ok(await call(F.saveStep5, { items: items(280000, 220000), remark: "As per agreement" }));
  assert.deepStrictEqual([d.recce.status, d.recce.isDraft, d.locked, d.recce.advance.submittedBy], ["Pending Approval", false, true, "Harish"]);
  bad(await call(F.saveStep3, { negotiation: deal() }), 400, /already submitted/);
});

test("R5 amounts in words and whole-month periods", () => {
  assert.deepStrictEqual([60000, 101500, 3000, 21000, 12500000].map(A.tamilWords), ["அறுபதாயிரம்", "ஒரு லட்சத்து ஆயிரத்து ஐந்நூறு", "மூவாயிரம்", "இருபத்து ஓராயிரம்", "ஒரு கோடியே இருபத்து ஐந்து லட்சம்"]);
  assert.strictEqual(A.englishWords(140500), "One Lakh Forty Thousand Five Hundred");
  assert.deepStrictEqual([A.monthsBetween("2027-01-01", "2027-12-31"), A.monthsBetween("2027-01-15", "2028-01-14"), A.monthsBetween("2027-01-01", "2027-12-30")], [12, 12, null]);
});

test("R6 site capture: photo links are stored, never a path of the phone; half filled only as a draft; later steps are kept; locked after submit", async () => {
  const photo = (fieldname, name) => ({ fieldname, originalname: name, filename: name, mimetype: "image/jpeg", size: 9 });
  const link = /^https?:\/\/.*\/recceDocuments\/front\.jpg$/;
  newRecce([]);
  const sites = [site({ frontViewUrl: "/data/user/0/cache/front.jpg" })];
  bad(await call(F.saveStep1, { sites: JSON.stringify(sites) }), 400, /Front View photo is mandatory for Site 1/);
  let d = ok(await call(F.saveStep1, { sites: JSON.stringify(sites) }, { files: [photo("frontView_0", "front.jpg"), photo("additionalImages_0_0", "a.jpg")] }));
  assert.match(d.recce.sites[0].frontViewUrl, link);
  assert.strictEqual(d.recce.sites[0].additionalImageUrls.length, 1);
  assert.deepStrictEqual([d.recce.status, d.recce.currentStep], ["In Progress", "Landlord"]);

  // saved again without new photos: the links stay, nothing is added twice
  d = ok(await call(F.saveStep1, { sites: JSON.stringify(d.recce.sites) }));
  assert.match(d.recce.sites[0].frontViewUrl, link);
  assert.strictEqual(d.recce.sites[0].additionalImageUrls.length, 1);

  // a draft may be half filled, but the next step does not open
  d = ok(await call(F.saveStep1, { isDraft: "true", sites: JSON.stringify([{ siteName: "Only a name", widthFt: 0, heightFt: 0 }]) }));
  assert.deepStrictEqual([d.recce.status, d.recce.currentStep, d.recce.sites[0].siteName], ["Draft", "Site Capture", "Only a name"]);
  bad(await call(F.saveStep2, { landlords: [ramesh()] }), 400, /State is required for Site 1/);

  // step 1 opened again later: landlords and negotiation stay, the recce goes on where it was
  await toStep4();
  d = ok(await call(F.saveStep1, { sites: JSON.stringify([site({ widthFt: 30 })]) }));
  assert.deepStrictEqual([d.recce.currentStep, d.recce.status, d.recce.landlords.length, d.recce.negotiation.finalRent, d.recce.sites[0].areaSqFt], ["Agreement", "In Progress", 2, 200000, 1200]);
  doc.status = "Pending Approval";
  bad(await call(F.saveStep1, { sites: JSON.stringify([site()]) }), 400, /already submitted/);
});

test("R7 a Site Executive sees and edits only their own recces; the other roles see all", async () => {
  const { getRecceList } = require("../controllers/Admin/RecceController/RecceController");
  const SHIVA = { userType: 7, userName: "Shiva", userId: "6b38b2eeaf91d2cfb489521e" };
  const queries = [];
  const chain = { sort: () => chain, skip: () => chain, limit: () => chain, lean: async () => [] };
  Recce.countDocuments = async (q) => { queries.push(q); return 0; };
  Recce.find = (q) => { queries.push(q); return chain; };
  newRecce();
  for (const tab of ["recce_list", "my_drafts"]) {
    queries.length = 0;
    ok(await call(getRecceList, { tab, search: "a" }, { user: SHIVA }));
    assert.deepStrictEqual(queries.map((q) => q.createdUser), [SHIVA.userId, SHIVA.userId, SHIVA.userId]); // rows, total and draft count
  }
  queries.length = 0;
  ok(await call(getRecceList, {}, { user: { userType: 2, userId: SHIVA.userId } }));
  assert.ok(queries.every((q) => !("createdUser" in q)));

  // another executive's recce: as if it does not exist, and nothing is changed
  const before = JSON.stringify(doc);
  for (const fn of [F.getRecceDetails, F.getFlow, F.saveStep1, F.saveStep2, F.saveStep3, F.saveStep4, F.previewAgreement, F.saveAgreement, F.uploadAgreement, F.saveStep5]) {
    bad(await call(fn, { isDraft: true, sites: JSON.stringify([site({ siteName: "Changed" })]), landlords: [ramesh()] }, { user: SHIVA }), 404, /not found/);
  }
  assert.strictEqual(JSON.stringify(doc), before);
  ok(await call(F.getRecceDetails, {}));
  ok(await call(F.getFlow, {}, { user: { userType: 3, userId: SHIVA.userId } }));
});

test("R8 current / previous month and the custom dates go by the Indian time, whatever the time zone of the server", async (t) => {
  const { getRecceList } = require("../controllers/Admin/RecceController/RecceController");
  let query;
  const chain = { sort: () => chain, skip: () => chain, limit: () => chain, lean: async () => [] };
  Recce.countDocuments = async () => 0;
  Recce.find = (q) => { query = q; return chain; };
  newRecce();
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-31T18:40:00Z") }); // 01 Jan 2027, 12:10 AM in India
  const inMonth = async (datePeriod, saved, dates) => {
    ok(await call(getRecceList, { datePeriod, ...dates }));
    const at = new Date(saved);
    return at >= query.lastUpdated.$gte && at < query.lastUpdated.$lt;
  };
  const LATE = "2026-12-31T18:39:07.092Z", LAST = "2026-12-31T23:59:59.900Z", FIRST = "2027-01-01T00:00:00Z"; // as stored
  for (const [period, want] of [["Current Month", [false, false, true]], ["Previous Month", [true, true, false]]]) {
    assert.deepStrictEqual([await inMonth(period, LATE), await inMonth(period, LAST), await inMonth(period, FIRST)], want, period);
  }
  const custom = (saved, fromDate, toDate) => inMonth("Custom Date Range", saved, { fromDate, toDate });
  assert.deepStrictEqual([await custom(LATE, "2026-12-31", "2026-12-31"), await custom(LAST, "2026-12-01", "2026-12-31"), await custom(FIRST, "2026-12-01", "2026-12-31"), await custom(FIRST, "2026-12-31", "2027-01-01")], [true, true, false, true]);
  for (const dates of [{}, { fromDate: "2027-01-02" }, { fromDate: "2027-01-02", toDate: "2027-01-01" }]) {
    bad(await call(getRecceList, { datePeriod: "Custom Date Range", ...dates }), 400, /from and to date/);
  }
});
