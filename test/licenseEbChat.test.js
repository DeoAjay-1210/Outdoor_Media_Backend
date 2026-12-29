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
  assert.match(adv, /Paid To: Ramesh\nOther Amount: ₹10,000/);
  // a total saved with an older request is not shown
  assert.doesNotMatch(ebChatText("advance", { line: { ...line, advanceRequest: { ...line.advanceRequest, totalAmount: 50000 } } }), /Total Amount|Balance after/);
  // meter amount; a request added after an approval has no Overall line
  const added = { ...line, earlierBalances: [line.balanceRequest], balanceRequest: { payeeName: "Mani", items: [], meterAmount: 2500, balanceAmount: 2500, status: "Approved" } };
  const addedText = ebChatText("balanceDecision", { line: added, action: 1 });
  assert.match(addedText, /Paid To: Mani\nMeter: ₹2,500\nBalance Amount: ₹2,500/);
  assert.doesNotMatch(addedText, /Overall|Wireman|Distribution/);
  const bal = ebChatText("balance", { line });
  assert.match(bal, /Items:\n  AD - ₹2,000\n  Wireman - ₹3,000\n  Line Shifting - ₹45,000\nLess Other Amount Paid: ₹10,000\nBalance Amount: ₹40,000/);
  const balOk = ebChatText("balanceDecision", { line, action: 1 });
  assert.match(balOk, /Overall: Application Fee ₹1,500 \| Other Amount ₹10,000 \| Balance ₹40,000 \| Grand Total ₹51,500/);
  // ✅ NEW — approved message carries the receiver + distribution (balance items) + totals
  assert.match(balOk, /\(ADINCOIM056\)\nPaid To: Ramesh\nDistribution:\n  AD - ₹2,000\n  Wireman - ₹3,000\n  Line Shifting - ₹45,000\nLess Other Amount Paid: ₹10,000\nBalance Amount: ₹40,000\nOverall:/);
  const balSplit = ebChatText("balanceDecision", { line: { ...line, balanceRequest: { ...line.balanceRequest, payeePercent: 20, payeeAmount: 8000, items: [{ name: "AD", amount: 20000, percent: 50 }] } }, action: 1 });
  assert.match(balSplit, /Paid To: Ramesh - 20%\nDistribution:\n  AD - 50%/); // ✅ CHANGED — % split shows the % only
  // ✅ NEW — fixed ₹ split shows the amount only
  const fx = ebChatText("balanceDecision", { line: { ...line, balanceRequest: { ...line.balanceRequest, payeePercent: 0, payeeAmount: 8000, payeeFixed: true, items: [{ name: "AD", amount: 32000, percent: 0, fixed: true }] } }, action: 1 });
  assert.match(fx, /Paid To: Ramesh - ₹8,000\nDistribution:\n  AD - ₹32,000\n/);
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
  assert.match(re, /\*EB Other Amount - Resubmitted, Waiting for Rental Manager Approval\*[\s\S]*Changed: amount\nResubmit Count: 1\nLast Reject Reason: Wrong amount\nResubmitted By: license/);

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

// ✅ NEW — Rental Manager step webhooks (EB application / advance / balance + License application)
test("CH5 Rental Manager step: request → Manager space; Manager approve → CMD space; reject → EB / License; CMD line shows Manager", async () => {
  const E = require("../controllers/Admin/EbMasterController/ebHelpers");
  const EXEC = { userType: 1, userName: "license" };
  const RM = { userType: 2, userName: "manager" };
  const CMDU = { userType: 3, userName: "cmd" };
  const mk = () => ({ ...line, application: { ...line.application, ...E.newBlock(EXEC, at, 3, E.STAGE_FLOW) } });

  const l1 = mk();
  assert.strictEqual(ebSpaceOf("application", { line: l1 }), "manager");
  assert.match(ebChatText("application", { line: l1 }), /^\*EB Application - Waiting for Rental Manager Approval\*/);
  E.managerDecide(l1.application, 1, "Fine", RM, at);
  assert.strictEqual(ebSpaceOf("applicationManagerDecision", { line: l1, action: 1 }), "cmd");
  const m1 = ebChatText("applicationManagerDecision", { line: l1, action: 1 });
  assert.match(m1, /^\*EB Application - Approved by Rental Manager, Waiting for CMD Approval\*\nSite: /);
  assert.match(m1, /Application Fee: ₹1,500[\s\S]*Remark: Fine\nApproved By: manager[\s\S]*Next: CMD approval$/);
  E.decide(l1.application, 1, "", CMDU, at, E.STAGE_FLOW);
  assert.match(ebChatText("applicationDecision", { line: l1, action: 1 }), /\*EB Application - Approved by CMD\*[\s\S]*Rental Manager Approved By: manager[\s\S]*Approved By: cmd/);

  const l2 = mk();
  E.managerDecide(l2.application, 2, "Blur", RM, at);
  assert.strictEqual(ebSpaceOf("applicationManagerDecision", { line: l2, action: 2 }), "eb");
  assert.match(ebChatText("applicationManagerDecision", { line: l2, action: 2 }), /^\*EB Application - Rejected by Rental Manager\*[\s\S]*Reason: Blur\nRejected By: manager[\s\S]*Next: Edit and resubmit$/);

  const l3 = mk();
  E.decide(l3.application, 2, "No", CMDU, at, E.STAGE_FLOW);
  assert.match(ebChatText("applicationDecision", { line: l3, action: 2 }), /Rental Manager: Skipped \(CMD decided directly\)\nReason: No/);

  // balance detail lines stay one per line
  const bl = { ...line, balanceRequest: { ...line.balanceRequest, ...E.newBlock(EXEC, at, 3, E.STAGE_FLOW) } };
  E.managerDecide(bl.balanceRequest, 1, "", RM, at);
  assert.strictEqual(ebSpaceOf("balanceManagerDecision", { line: bl, action: 1 }), "cmd");
  assert.match(ebChatText("balanceManagerDecision", { line: bl, action: 1 }), /^\*EB Balance - Approved by Rental Manager, Waiting for CMD Approval\*[\s\S]*Items:\n  AD - ₹2,000\n/);

  // License application
  const H = require("../utils/licenseFlowHelpers");
  const app = {
    applicationType: 1, status: "Pending", mediaName: "Vaigai Road", mediaCode: "ADINMDU050", city: "Madurai", applicationNumber: "APP/2026/002", applicationAmount: 5000,
    propertyOwners: [{ name: "Kumar" }], hoardingBoundary: { zone: "South", ward: "12" }, createdBy: "license", createdAt: at, approvalSteps: H.submittedApplicationSteps(EXEC, at),
  };
  assert.strictEqual(licenseSpaceOf("application", { application: app }), "manager");
  assert.match(await licenseChatText("application", { application: app }), /^\*License Application - Waiting for Rental Manager Approval\*\nMedia: Vaigai Road \(ADINMDU050\)\nCity: Madurai\nApplication No: APP\/2026\/002[\s\S]*Hoarding Boundary:\nZone -> South\nWard -> 12\n/);
  H.applyManagerDecision(app, 1, "ok", RM, at);
  assert.strictEqual(licenseSpaceOf("applicationManagerDecision", { application: app, action: 1 }), "cmd");
  assert.match(await licenseChatText("applicationManagerDecision", { application: app, action: 1 }), /^\*License Application - Approved by Rental Manager, Waiting for CMD Approval\*[\s\S]*Rental Manager Remark: ok\nApproved By: manager[\s\S]*Next: CMD approval$/);
  assert.strictEqual(licenseSpaceOf("application", { application: app }), "cmd"); // Manager done → CMD
  H.applyCmdDecision(app, 1, "", CMDU, at, { managerStep: true });
  assert.match(await licenseChatText("applicationDecision", { application: app, action: 1 }), /Rental Manager Approved By: manager[\s\S]*Approved By: cmd/);
  const rej = { ...app, status: "Pending", approvalSteps: H.submittedApplicationSteps(EXEC, at) };
  H.applyManagerDecision(rej, 2, "NOC missing", RM, at);
  assert.strictEqual(licenseSpaceOf("applicationManagerDecision", { application: rej, action: 2 }), "license");
  assert.match(await licenseChatText("applicationManagerDecision", { application: rej, action: 2 }), /^\*License Application - Rejected by Rental Manager\*[\s\S]*Reason: NOC missing\nRejected By: manager/);
});

test("CH6 License amount / other amounts: request → Manager space; Manager approve → CMD space (details); reject → License; CMD line shows Manager", async () => {
  const H = require("../utils/licenseFlowHelpers");
  const EXEC = { userType: 1, userName: "license" };
  const RM = { userType: 2, userName: "manager" };
  const CMDU = { userType: 3, userName: "cmd" };
  const amt = () => ({
    requestType: "First", status: "Pending", mediaName: "Vaigai Road", mediaCode: "ADINMDU050", licenseAmount: 20000, otherAmount: 3000, totalAmount: 23000,
    financialYearAmounts: [{ year: "2026-27", amount: 20000 }], requestedBy: "license", requestedAt: at, approvalSteps: H.submittedSteps(EXEC, at),
  });
  const a1 = amt();
  assert.strictEqual(licenseSpaceOf("amount", { request: a1 }), "manager");
  assert.match(await licenseChatText("amount", { request: a1 }), /^\*License Amount - Waiting for Rental Manager Approval\*\nMedia: Vaigai Road \(ADINMDU050\)\nRequest Type: First License\nYears: 2026-27 ₹20,000\n/);
  H.applyManagerDecision(a1, 1, "ok", RM, at);
  assert.strictEqual(licenseSpaceOf("amountManagerDecision", { request: a1, action: 1 }), "cmd");
  assert.match(await licenseChatText("amountManagerDecision", { request: a1, action: 1 }), /^\*License Amount - Approved by Rental Manager, Waiting for CMD Approval\*[\s\S]*Total Amount: ₹23,000\nRequested By: license[\s\S]*Rental Manager Remark: ok\nApproved By: manager[\s\S]*Next: CMD approval$/);
  assert.strictEqual(licenseSpaceOf("amount", { request: a1 }), "cmd");
  H.applyCmdDecision(a1, 1, "", CMDU, at);
  assert.match(await licenseChatText("amountDecision", { request: a1, action: 1 }), /Rental Manager Approved By: manager[\s\S]*Approved By: cmd/);
  const a2 = amt();
  H.applyManagerDecision(a2, 2, "Wrong year", RM, at);
  assert.strictEqual(licenseSpaceOf("amountManagerDecision", { request: a2, action: 2 }), "license");
  assert.match(await licenseChatText("amountManagerDecision", { request: a2, action: 2 }), /^\*License Amount - Rejected by Rental Manager\*[\s\S]*Total Amount: ₹23,000\nReason: Wrong year\nRejected By: manager/);

  const oa = { status: "Pending", mediaName: "Vaigai Road", mediaCode: "ADINMDU050", persons: [{ name: "Ravi", amount: 1000 }], totalAmount: 1000, requestedBy: "license", requestedAt: at, approvalSteps: H.submittedSteps(EXEC, at) };
  assert.strictEqual(licenseSpaceOf("otherAmount", { request: oa }), "manager");
  assert.match(await licenseChatText("otherAmount", { request: oa }), /^\*License Other Amounts - Waiting for Rental Manager Approval\*/);
  H.applyManagerDecision(oa, 1, "", RM, at);
  assert.strictEqual(licenseSpaceOf("otherAmountManagerDecision", { request: oa, action: 1 }), "cmd");
  assert.match(await licenseChatText("otherAmountManagerDecision", { request: oa, action: 1 }), /^\*License Other Amounts - Approved by Rental Manager, Waiting for CMD Approval\*[\s\S]*Persons: Ravi ₹1,000\nTotal Other Amount: ₹1,000[\s\S]*Approved By: manager/);
  const ob = { ...oa, status: "Pending", approvalSteps: H.submittedSteps(EXEC, at) };
  H.applyCmdDecision(ob, 2, "No", CMDU, at);
  assert.match(await licenseChatText("otherAmountDecision", { request: ob, action: 2 }), /Rental Manager: Skipped \(CMD decided directly\)/);
});
