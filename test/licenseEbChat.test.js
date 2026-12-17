// ✅ NEW — License & EB Google Chat messages: texts (no icons, no phone, no CMD wording for Rental Manager bills),
// routing to RENTAL_EXECUTIVE_URL (EB + License), skip when not set / GOOGLE_CHAT off. No network (axios stubbed).
const test = require("node:test");
const assert = require("node:assert");
const axios = require("axios");
const { postChat } = require("../utils/licenseEbChat");
const { ebChatText, ebSpaceOf } = require("../controllers/Admin/EbMasterController/ebChat");
const { licenseChatText, licenseSpaceOf } = require("../controllers/Admin/MediaOnboardingController/LicenseMaster/licenseChat");

const at = new Date("2026-12-05T16:42:00Z"); // stored IST clock → "05-12-2026 16:42"
const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
const line = {
  mediaName: "Avinashi Road Goldwins towards Airport",
  faces: [{ mediaCode: "ADINCOIM056", mediaName: "Avinashi Road Goldwins towards Airport" }],
  application: {
    applicantName: "Adinn Advertising", applicationReferenceNo: "TNEB/APP/2026/889", supplyType: "Commercial Supply",
    loadApplied: "5 KW", phase: 3, applicationFee: 1500, createdBy: "license", createdAt: at, status: "Approved",
    approvalSteps: [{ role: 7, status: "Approved" }, { role: 3, status: "Approved", by: "cmd", at, remark: "OK" }],
  },
  receipt: { receiptNo: "R-55021", receiptDate: new Date("2026-12-06"), receiptAmount: 1500, uploadedBy: "license", uploadedAt: at },
  advanceRequest: { payeeName: "Ramesh", payeePhone: "9876543210", amount: 10000, requestedBy: "license", requestedAt: at, status: "Pending" },
  balanceRequest: {
    payeeName: "Ramesh", payeePhone: "9876543210", items: [{ name: "AD", amount: 2000 }, { name: "Wireman", amount: 3000 }, { name: "Line Shifting", amount: 45000 }],
    totalAmount: 50000, advancePaid: 10000, balanceAmount: 40000, requestedBy: "license", requestedAt: at, status: "Approved",
    approvalSteps: [{ role: 7, status: "Approved" }, { role: 3, status: "Approved", by: "cmd", at, remark: "" }],
  },
  connection: { serviceConnectionNumber: "04-123-456", meterNumber: "MTR998", accountHolderName: "Adinn Advertising", savedBy: "license", activatedAt: at },
  createdBy: "license", createdAt: at,
};
const bill = (amount, role, extra = {}) => ({
  billFromDate: new Date("2026-12-03"), billToDate: new Date("2027-01-03"), billDays: 32, units: 150, amount, approvalRole: role,
  createdBy: "license", createdAt: at, approvalSteps: [{ role: 7, status: "Approved" }, { role, status: "Pending" }], ...extra,
});

test("CH1 EB messages: no For line, no icons, no phone, Rental Manager bill has no CMD", () => {
  const app = ebChatText("application", { line });
  assert.match(app, /^\*EB Application - Waiting for CMD Approval\*\nSite: Avinashi Road Goldwins towards Airport \(ADINCOIM056\)/);
  assert.match(app, /Application Fee: ₹1,500/);
  assert.match(app, /Submitted By: license \(05-12-2026 16:42\)/);

  const ok = ebChatText("applicationDecision", { line, action: 1 });
  assert.match(ok, /\*EB Application - Approved by CMD\*/);
  assert.match(ok, /Remark: OK\nApproved By: cmd \(05-12-2026 16:51\)|Approved By: cmd/);
  assert.match(ok, /Next: Upload receipt/);

  const adv = ebChatText("advance", { line });
  assert.match(adv, /Paid To: Ramesh\nAdvance Amount: ₹10,000/);
  // ✅ NEW — with the total EB amount: Total + Balance after Advance
  const advT = ebChatText("advance", { line: { ...line, advanceRequest: { ...line.advanceRequest, totalAmount: 50000 } } });
  assert.match(advT, /Paid To: Ramesh\nTotal Amount: ₹50,000\nAdvance Amount: ₹10,000\nBalance after Advance: ₹40,000/);
  const bal = ebChatText("balance", { line });
  assert.match(bal, /Items:\n  AD - ₹2,000\n  Wireman - ₹3,000\n  Line Shifting - ₹45,000\nTotal Amount: ₹50,000\nLess Advance Paid: ₹10,000\nBalance Amount: ₹40,000/);
  const balOk = ebChatText("balanceDecision", { line, action: 1 });
  assert.match(balOk, /Overall: Application Fee ₹1,500 \| Advance ₹10,000 \| Balance ₹40,000 \| Grand Total ₹51,500/);
  // ✅ NEW — approved message carries the receiver + distribution (balance items) + totals
  assert.match(balOk, /\(ADINCOIM056\)\nPaid To: Ramesh\nDistribution:\n  AD - ₹2,000\n  Wireman - ₹3,000\n  Line Shifting - ₹45,000\nTotal Amount: ₹50,000\nLess Advance Paid: ₹10,000\nBalance Amount: ₹40,000\nOverall:/);
  const balSplit = ebChatText("balanceDecision", { line: { ...line, balanceRequest: { ...line.balanceRequest, payeePercent: 20, payeeAmount: 8000, items: [{ name: "AD", amount: 20000, percent: 50 }] } }, action: 1 });
  assert.match(balSplit, /Paid To: Ramesh - ₹8,000 \(20%\)\nDistribution:\n  AD - ₹20,000 \(50%\)/);
  const balNo = ebChatText("balanceDecision", { line, action: 2 });
  assert.ok(!/Distribution:|Paid To:/.test(balNo), "rejected message unchanged");
  assert.match(ebChatText("active", { line }), /\*EB Line Active\*[\s\S]*Service Connection No: 04-123-456/);

  const rm = ebChatText("bill", { line, bill: bill(2500, 2) });
  assert.match(rm, /^\*EB Bill - Waiting for Rental Manager Approval\*/);
  assert.match(rm, /Bill Period: 03-12-2026 to 03-01-2027 \(32 days\)/);
  assert.ok(!/cmd/i.test(rm.replace(/license/g, "")), "no CMD wording in a Rental Manager bill message");
  const cmd = ebChatText("bill", { line, bill: bill(6200, 3) });
  assert.match(cmd, /^\*EB Bill - Waiting for CMD Approval\*/);
  const rej = ebChatText("billDecision", { line, bill: bill(2500, 2, { status: "Rejected", approvalSteps: [{ role: 7 }, { role: 2, status: "Rejected", by: "manager", at, remark: "Photo blur" }] }), action: 2 });
  assert.match(rej, /\*EB Bill - Rejected by Rental Manager\*[\s\S]*Reason: Photo blur\nRejected By: manager/);
  assert.ok(!/cmd/i.test(rej.replace(/license/gi, "")));

  const re = ebChatText("advance", { line: { ...line, advanceRequest: { ...line.advanceRequest, resubmitCount: 1, lastRejectReason: "Wrong amount", updatedBy: "license", updatedAt: at } }, resubmitted: true, changedFields: ["amount"] });
  assert.match(re, /\*EB Advance - Resubmitted, Waiting for CMD Approval\*[\s\S]*Changed: amount\nResubmit Count: 1\nLast Reject Reason: Wrong amount\nResubmitted By: license/);

  assert.ok(!/^For:/m.test(app + ok + rm + cmd + rej), "no For line");
  const all = ["application", "advance", "balance", "active", "existing"].map((e) => ebChatText(e, { line })).join("\n") + rm + cmd;
  assert.ok(!all.includes("9876543210"), "no phone numbers");
  assert.ok(!EMOJI.test(all), "no icons");
});

test("CH2 License messages: application / decision / amount (renewal with current license) / issued", async () => {
  const application = {
    mediaName: "Vaigai Road", mediaCode: "ADINMDU050", city: "Madurai", applicationNumber: "APP/2026/001", applicationAmount: 5000, noOfYears: 3,
    propertyOwners: [{ name: "Kumar" }, { name: "Selvi" }], createdBy: "license", createdAt: at,
    approvalSteps: [{ role: 7 }, { role: 3, status: "Rejected", by: "cmd", at, remark: "NOC missing" }], rejectReason: "NOC missing",
  };
  const a1 = await licenseChatText("application", { application });
  assert.match(a1, /^\*License Application - Waiting for CMD Approval\*\nMedia: Vaigai Road \(ADINMDU050\)\nCity: Madurai\nApplication No: APP\/2026\/001\nApplication Amount: ₹5,000\nProperty Owners: Kumar, Selvi/);
  assert.match(await licenseChatText("applicationDecision", { application, action: 2 }), /\*License Application - Rejected by CMD\*[\s\S]*Reason: NOC missing[\s\S]*Next: Edit and resubmit/);

  const request = {
    requestType: "Renewal", mediaName: "Vaigai Road", mediaCode: "ADINMDU050", licenseId: "665f00000000000000000001",
    financialYearAmounts: [{ year: "2026-2027", amount: 20000 }, { year: "2027-2028", amount: 20000 }],
    licenseAmount: 40000, otherAmount: 10000, flagAmountEnabled: 1, flagAmount: 5000, totalAmount: 55000, requestedBy: "license", requestedAt: at,
  };
  const amt = await licenseChatText("amount", { request, currentLicense: { licenseNumber: "LIC/MDU/2025/045", licenseValidTill: new Date("2027-03-31"), licenseStatus: 2 } });
  assert.match(amt, /^\*License Renewal Amount - Waiting for CMD Approval\*/);
  assert.match(amt, /Current License No: LIC\/MDU\/2025\/045\nCurrent Valid Till: 31-03-2027 \(Expiring Soon\)\nYears: 2026-2027 ₹20,000 \| 2027-2028 ₹20,000\nLicense Amount: ₹40,000\nOther Amount: ₹10,000\nFlag Amount: ₹5,000\nTotal Amount: ₹55,000/);

  const issued = await licenseChatText("issued", {
    license: { mediaName: "Vaigai Road", mediaCode: "ADINMDU050", licenseNumber: "LIC/MDU/2026/123", paymentType: "DD", licenseValidTill: new Date("2029-03-31"), totalAmount: 55000, issuedBy: "license", issuedAt: at, renewalCount: 1, licenseHistory: [{ licenseNumber: "LIC/MDU/2025/045" }] },
  });
  assert.match(issued, /^\*License Renewed\*\nMedia: Vaigai Road \(ADINMDU050\)\nLicense No: LIC\/MDU\/2026\/123\nPrevious License No: LIC\/MDU\/2025\/045\nPayment Type: DD\nValid Till: 31-03-2029/);
  assert.ok(!EMOJI.test(a1 + amt + issued));
});

test("CH3 routing: EB + License → RENTAL_EXECUTIVE_URL; skipped when not set / GOOGLE_CHAT off", async () => {
  const keys = ["RENTAL_EXECUTIVE_URL", "GOOGLE_CHAT"];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const origPost = axios.post;
  const posts = [];
  axios.post = async (url, body) => { posts.push([url, body.text]); return { data: {} }; };
  try {
    delete process.env.GOOGLE_CHAT;
    process.env.RENTAL_EXECUTIVE_URL = "https://chat.example/rexec";
    assert.deepStrictEqual(await postChat("eb", "hello eb"), { sent: true });
    assert.deepStrictEqual(await postChat("license", async () => "hello license"), { sent: true });
    assert.deepStrictEqual(posts, [["https://chat.example/rexec", "hello eb"], ["https://chat.example/rexec", "hello license"]]);

    delete process.env.RENTAL_EXECUTIVE_URL;
    assert.deepStrictEqual(await postChat("eb", "x"), { sent: false, skipped: true });
    process.env.GOOGLE_CHAT = "off";
    assert.deepStrictEqual(await postChat("license", "x"), { sent: false, skipped: true });
    assert.strictEqual(posts.length, 2);

    // a failing webhook never throws
    delete process.env.GOOGLE_CHAT;
    process.env.RENTAL_EXECUTIVE_URL = "https://chat.example/rexec";
    axios.post = async () => { throw Object.assign(new Error("boom"), { response: { status: 500 } }); };
    assert.deepStrictEqual(await postChat("license", "x"), { sent: false });
  } finally {
    axios.post = origPost;
    keys.forEach((k) => (prev[k] === undefined ? delete process.env[k] : (process.env[k] = prev[k])));
  }
});

test("CH4 spaces: requests → CMD / Rental Manager space, approve / reject and other steps → EB / License space", () => {
  for (const e of ["application", "advance", "balance"]) assert.strictEqual(ebSpaceOf(e, {}), "cmd", e);
  assert.strictEqual(ebSpaceOf("bill", { bill: { approvalRole: 3 } }), "cmd");
  assert.strictEqual(ebSpaceOf("bill", { bill: { approvalRole: 2 } }), "manager");
  for (const e of ["applicationDecision", "advanceDecision", "balanceDecision", "active", "existing", "billDecision"]) assert.strictEqual(ebSpaceOf(e, {}), "eb", e);
  for (const e of ["application", "amount"]) assert.strictEqual(licenseSpaceOf(e), "cmd", e);
  for (const e of ["applicationDecision", "renewalSaved", "existing", "amountDecision", "issued"]) assert.strictEqual(licenseSpaceOf(e), "license", e);
});
