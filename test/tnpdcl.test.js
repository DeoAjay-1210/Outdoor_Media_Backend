// ✅ NEW — TNPDCL bill fetch: parser, client (fake fetch, no network), enquiry store, summary PDF, controller.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const P = require("../utils/tnpdcl/tnpdclHtml");
const client = require("../utils/tnpdcl/tnpdclClient");
const store = require("../utils/tnpdcl/tnpdclEnquiryStore");
const { billSummaryPdf, buildPdf } = require("../utils/tnpdcl/summaryPdf");
const T = require("../controllers/Admin/EbMasterController/TnpdclBillController");

const FORM = fs.readFileSync(path.join(__dirname, "fixtures/tnpdcl_form.html"), "utf8");
const RESULT = fs.readFileSync(path.join(__dirname, "fixtures/tnpdcl_result.html"), "utf8");
const BASE = "https://www.tnebltd.gov.in/BillStatus/billstatus.xhtml";

// ── parser ──
test("TN1 form page: ViewState, multipart action, field names and CAPTCHA src read from the live layout", () => {
  assert.strictEqual(P.extractViewState(FORM), "VIEWSTATE-TEST-1");
  const f = P.extractForm(FORM);
  assert.strictEqual(f.formId, "id");
  assert.match(f.action, /^\/BillStatus\/billstatus\.xhtml;SESSIONID=TESTSESSION$/);
  assert.match(f.enctype, /multipart\/form-data/);
  assert.deepStrictEqual([f.serviceField, f.mobileField, f.captchaField, f.submitName, f.submitValue], ["serviceno", "mob", "cap", "submit3", "Submit"]);
  assert.match(f.captchaSrc, /^captcha\.jpg;SESSIONID=TESTSESSION\?pfdrid_c=true$/);
});

test("TN2 result page: consumer details, current bill from Dues To Be Paid, verified, same-host PDF link only", () => {
  const r = P.parseBillResponse(RESULT, BASE);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.consumer.name, "ADINN ADVERTISING SERVICES");
  assert.strictEqual(r.consumer.consumerNumber, "0912345");
  assert.strictEqual(r.consumer.serviceNumber, "09-101-123-456");
  assert.strictEqual(r.consumer.meterNumber, "MTR778899");
  assert.strictEqual(r.consumer.region, "CHENNAI SOUTH");
  assert.strictEqual(r.consumer.address, "12, ANNA SALAI, T.NAGAR, CHENNAI");
  assert.strictEqual(r.consumer.serviceStatus, "Live");
  assert.strictEqual(r.consumer.tariffCode, "LT VA");
  assert.strictEqual(r.consumer.sanctionedLoad, "5 KW");
  assert.deepStrictEqual(
    { m: r.currentBill.billMonth, y: r.currentBill.billYear, a: r.currentBill.billAmount, d: r.currentBill.dueDate, src: r.currentBill.amountSource, bd: r.currentBill.billDate },
    { m: "NOV", y: "2026", a: 4250, d: "15-12-2026", src: "duesRow", bd: "01-12-2026" },
  );
  assert.deepStrictEqual(r.verification, { status: "verified", warnings: [] });
  assert.deepStrictEqual(r.pdfLinks, ["https://www.tnebltd.gov.in/BillStatus/printbill.pdf?id=1"]);
});

const withDues = (rowsHtml) =>
  RESULT.replace(/<tbody>[\s\S]*?<\/tbody>/, `<tbody>${rowsHtml}</tbody>`);

test("TN3 total row wins (never summed); arrears noted", () => {
  const r = P.parseBillResponse(
    withDues(`<tr><td>SEP</td><td>2026</td><td>Arrears</td><td>1,000.00</td><td>15-10-2026</td><td>Old</td></tr>
      <tr><td>NOV</td><td>2026</td><td>CC Charges</td><td>4,250.00</td><td>15-12-2026</td><td>Current</td></tr>
      <tr><td>Total</td><td></td><td></td><td>5,400.00</td><td></td><td></td></tr>`),
    BASE,
  );
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.currentBill.billAmount, 5400); // the site's total, not 1000 + 4250
  assert.strictEqual(r.currentBill.amountSource, "duesTotal");
  assert.strictEqual(r.currentBill.billMonth, "NOV");
  assert.strictEqual(r.verification.status, "warning");
  assert.match(r.verification.warnings.join(" "), /includes 2 dues rows/);
});

test("TN4 several rows without total → latest row + warning; same-month mismatch with final bill → warning", () => {
  const r = P.parseBillResponse(
    withDues(`<tr><td>SEP</td><td>2026</td><td>Arrears</td><td>1,000.00</td><td>15-10-2026</td><td>Old</td></tr>
      <tr><td>NOV</td><td>2026</td><td>CC Charges</td><td>4,000.00</td><td>15-12-2026</td><td>Current</td></tr>`),
    BASE,
  );
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.currentBill.billAmount, 4000);
  assert.strictEqual(r.currentBill.amountSource, "duesLatestRow");
  const w = r.verification.warnings.join(" | ");
  assert.match(w, /latest row is shown/);
  assert.match(w, /differs from the final bill amount 4250/);
});

test("TN5 error pages are never a success: captcha message, form again, no dues, missing amount, layout change, expired view", () => {
  const captchaPage = FORM.replace("</form>", '<span class="ui-messages-error-summary">Invalid Captcha</span></form>');
  assert.strictEqual(P.parseBillResponse(captchaPage, BASE).code, "INVALID_CAPTCHA");
  assert.strictEqual(P.parseBillResponse(FORM, BASE).code, "INVALID_CAPTCHA_OR_INPUT");
  // the live website's own messages, shown above the enquiry form
  const said = (...m) => P.parseBillResponse(`<div class="ui-messages ui-widget">${m.map((x) => `<ul><li><span class="ui-messages-error-summary">${x}</span></li></ul>`).join("")}</div>${FORM}`, BASE).code;
  assert.strictEqual(said("Kindly enter the registered mobile number for the given service connection number"), "INVALID_MOBILE");
  assert.strictEqual(said("Kindly Check your Service connection number"), "INVALID_SERVICE_NUMBER");
  assert.strictEqual(said("Kindly Check your Service connection number", "Captcha is invalid"), "INVALID_CAPTCHA");
  const mobilePage = FORM.replace("</form>", "<script>alert('Mobile number not registered for this service');</script></form>");
  assert.strictEqual(P.parseBillResponse(mobilePage, BASE).code, "INVALID_MOBILE");
  const noDues = RESULT.replace(/<div class="panel"><h3>Dues To Be Paid Details[\s\S]*?<\/div>/, "");
  assert.strictEqual(P.parseBillResponse(noDues, BASE).code, "NO_CURRENT_BILL");
  const noAmount = withDues(`<tr><td>NOV</td><td>2026</td><td>CC</td><td>-</td><td>15-12-2026</td><td>x</td></tr>`);
  assert.strictEqual(P.parseBillResponse(noAmount, BASE).code, "MISSING_BILL_AMOUNT");
  assert.strictEqual(P.parseBillResponse("<html><body>Maintenance</body></html>", BASE).code, "UNEXPECTED_HTML");
  assert.strictEqual(P.parseBillResponse("<html>javax.faces.application.ViewExpiredException</html>", BASE).code, "SESSION_EXPIRED");
  // a real bill page that happens to say "not available" stays a success
  const ok = RESULT.replace("<td>Live</td>", "<td>Not available</td>");
  assert.strictEqual(P.parseBillResponse(ok, BASE).ok, true);
});

test("TN6 helpers: month numbers and amounts", () => {
  assert.deepStrictEqual(["NOV", "November", "11", "x"].map(P.monthNumber), [11, 11, 11, 0]);
  assert.deepStrictEqual(["Rs. 1,234.50", "₹99", "-", "120 Cr"].map(P.amountOf), [1234.5, 99, null, -120]);
});

// ── client (fake fetch) ──
const fakeSite = (replies) => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const r = replies.shift();
    if (!r) throw new Error("no reply");
    const headers = new Headers(r.headers || {});
    if (r.cookies) for (const c of r.cookies) headers.append("set-cookie", c);
    return new Response(r.body ?? "", { status: r.status || 200, headers });
  };
  return { calls, fetchImpl };
};
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

test("TN7 client: session cookie + ViewState kept server-side, captcha on same session, multipart submit with user CAPTCHA", async () => {
  const site = fakeSite([
    { body: FORM, headers: { "content-type": "text/html" }, cookies: ["SESSIONID=ABC123; Path=/BillStatus; Secure; HttpOnly"] },
    { body: JPEG, headers: { "content-type": "image/jpeg" } },
    { body: RESULT, headers: { "content-type": "text/html;charset=UTF-8" } },
  ]);
  const s = await client.openSession(site.fetchImpl);
  assert.strictEqual(s.viewState, "VIEWSTATE-TEST-1");
  assert.deepStrictEqual(s.cookies, { SESSIONID: "ABC123" });
  assert.match(s.captchaUrl, /^https:\/\/www\.tnebltd\.gov\.in\/BillStatus\/captcha\.jpg;SESSIONID=TESTSESSION\?pfdrid_c=true$/);
  const cap = await client.fetchCaptcha(s, site.fetchImpl);
  assert.deepStrictEqual(cap, { mime: "image/jpeg", base64: JPEG.toString("base64") });
  assert.strictEqual(site.calls[1].init.headers.Cookie, "SESSIONID=ABC123");
  const out = await client.submitEnquiry(s, { serviceNumber: "09101123456", mobile: "9876543210", captcha: "a1B2c" }, site.fetchImpl);
  const sent = site.calls[2];
  assert.strictEqual(sent.init.method, "POST");
  assert.match(sent.url, /billstatus\.xhtml;SESSIONID=TESTSESSION$/);
  assert.ok(sent.init.body instanceof FormData);
  assert.deepStrictEqual(Object.fromEntries(sent.init.body.entries()), {
    id: "id", serviceno: "09101123456", mob: "9876543210", cap: "a1B2c", submit3: "Submit", "javax.faces.ViewState": "VIEWSTATE-TEST-1",
  });
  assert.strictEqual(sent.init.headers.Cookie, "SESSIONID=ABC123");
  assert.strictEqual(s.viewState, "VIEWSTATE-TEST-2"); // reply's ViewState for a retry
  assert.match(out.html, /Dues To Be Paid/);
});

test("TN8 client: other hosts refused, 500 / non-image / unreachable mapped to codes", async () => {
  assert.throws(() => client.safeUrl("https://evil.example.com/x"), (e) => e.code === "UNEXPECTED_HTML");
  const s500 = fakeSite([{ status: 500, body: "oops" }]);
  await assert.rejects(client.openSession(s500.fetchImpl), (e) => e.code === "TNPDCL_HTTP_500");
  const sDown = { fetchImpl: async () => { throw new TypeError("fetch failed"); } };
  await assert.rejects(client.openSession(sDown.fetchImpl), (e) => e.code === "TNPDCL_UNAVAILABLE");
  const sNoForm = fakeSite([{ body: "<html>changed</html>", headers: { "content-type": "text/html" } }]);
  await assert.rejects(client.openSession(sNoForm.fetchImpl), (e) => e.code === "UNEXPECTED_HTML");
  const sHtmlCap = fakeSite([{ body: FORM, headers: { "content-type": "text/html" } }, { body: "<html/>", headers: { "content-type": "text/html" } }]);
  const s = await client.openSession(sHtmlCap.fetchImpl);
  await assert.rejects(client.fetchCaptcha(s, sHtmlCap.fetchImpl), (e) => e.code === "CAPTCHA_UNAVAILABLE");
});

// ── store ──
test("TN9 enquiry store: owner only, expires after TTL; rate limit window", () => {
  store.reset();
  let now = 1000;
  store.clock.now = () => now;
  const id = store.create("u1", { cookies: {} });
  assert.ok(store.get(id, "u1").enquiry);
  assert.strictEqual(store.get(id, "u2").error, "NOT_FOUND");
  now += store.TTL_MS + 1;
  assert.strictEqual(store.get(id, "u1").error, "SESSION_EXPIRED");
  assert.deepStrictEqual([1, 2, 3].map(() => store.allow("k", 2, 1000)), [true, true, false]);
  now += 1001;
  assert.strictEqual(store.allow("k", 2, 1000), true);
  store.clock.now = () => Date.now();
  store.reset();
});

// ── PDF ──
test("TN10 summary PDF: valid structure, labelled as a system summary, no company name (not an official TNPDCL invoice)", () => {
  const pdf = billSummaryPdf({
    serviceConnectionNumber: "09101123456", billAmount: 4250, billMonth: "NOV", billYear: "2026", dueDateText: "15-12-2026",
    consumer: { name: "ADINN (தமிழ்)" }, verification: { status: "warning", warnings: ["Check arrears"] }, fetchedAt: new Date("2026-12-24T05:00:00Z"),
  });
  const s = pdf.toString("latin1");
  assert.ok(s.startsWith("%PDF-1.4"));
  assert.ok(s.trimEnd().endsWith("%%EOF"));
  const xref = Number(/startxref\n(\d+)/.exec(s)[1]);
  assert.strictEqual(s.slice(xref, xref + 4), "xref");
  assert.match(s, /NOT AN OFFICIAL TNPDCL INVOICE/);
  assert.match(s, /Rs\. 4,250\.00/);
  assert.match(s, /Check arrears/);
  assert.doesNotMatch(s, /[^\x00-\xff]/); // Tamil replaced, latin1 only
  assert.ok(buildPdf(Array.from({ length: 120 }, (_, i) => ({ type: "text", text: `line ${i}` })), "f").toString("latin1").includes("/Count 3"));
});

// ── controller ──
const mockRes = () => {
  const res = { statusCode: 0, body: null, headers: {} };
  res.status = (c) => ((res.statusCode = c), res);
  res.json = (b) => ((res.body = b), res);
  res.send = (b) => ((res.body = b), res);
  res.setHeader = (k, v) => (res.headers[k] = v);
  return res;
};
const call = async (fn, req) => {
  const res = mockRes();
  await fn({ body: {}, query: {}, params: {}, ...req }, res);
  return res;
};
const user = { userId: "64b000000000000000000001", userName: "Ravi", userType: 1 };

const withStubs = (overrides = {}) => {
  const saved = { client: T.deps.client, models: T.deps.models };
  const upserts = [];
  T.deps.models = {
    EbMaster: { findOne: () => ({ select: () => ({ lean: async () => ({ _id: "64b0000000000000000000aa", mediaId: null, mediaName: "Site One" }) }) }) },
    EbTnpdclConnection: { findOneAndUpdate: async (q, u) => (upserts.push(["conn", q, u]), { _id: "64b0000000000000000000cc" }) },
    EbTnpdclBill: {
      findOneAndUpdate: (q, u) => ({ lean: async () => (upserts.push(["bill", q, u]), { _id: "64b0000000000000000000bb", connectionId: q.connectionId, periodKey: q.periodKey, fetchCount: 1, ...u.$set }) }),
    },
  };
  T.deps.client = {
    ...client,
    openSession: async () => ({ cookies: { SESSIONID: "X" }, viewState: "VS" }),
    fetchCaptcha: async () => ({ mime: "image/jpeg", base64: "AAA" }),
    submitEnquiry: async () => ({ html: RESULT, url: BASE }),
    fetchPdf: async () => null,
    ...overrides,
  };
  return { upserts, restore: () => Object.assign(T.deps, saved) };
};

test("TN11 controller: feature flag off → 503; wrong role → 403; history still readable when off", async () => {
  store.reset();
  delete process.env.TNPDCL_BILL_FETCH_ENABLED;
  const off = await call(T.startSession, { user });
  assert.deepStrictEqual([off.statusCode, off.body.error.code], [503, "FEATURE_DISABLED"]);
  process.env.TNPDCL_BILL_FETCH_ENABLED = "true";
  const role = await call(T.startSession, { user: { ...user, userType: 4 } });
  assert.deepStrictEqual([role.statusCode, role.body.error.code], [403, "FORBIDDEN"]);
  delete process.env.TNPDCL_BILL_FETCH_ENABLED;
  const s = withStubs();
  T.deps.models.EbTnpdclBill.find = () => ({ sort: () => ({ limit: () => ({ lean: async () => [] }) }) });
  const list = await call(T.listBills, { user });
  assert.deepStrictEqual([list.statusCode, list.body.data.enabled], [200, false]);
  s.restore();
});

test("TN12 controller: session → fetch-bill stores the bill (unique per period), no cookies / mobile in the reply", async () => {
  store.reset();
  process.env.TNPDCL_BILL_FETCH_ENABLED = "true";
  process.env.TNPDCL_MOBILE_KEY = "test-key-for-unit-tests";
  const s = withStubs();
  const start = await call(T.startSession, { user });
  assert.strictEqual(start.statusCode, 200);
  assert.deepStrictEqual(Object.keys(start.body.data).sort(), ["captcha", "enquiryId", "expiresInSeconds"]);
  const { enquiryId } = start.body.data;
  const bad = await call(T.fetchBill, { user, body: { enquiryId, serviceConnectionNumber: "09-101", registeredMobileNumber: "9876543210", captcha: "abc12" } });
  assert.deepStrictEqual([bad.statusCode, bad.body.error.code], [400, "INVALID_SERVICE_NUMBER"]);
  const r = await call(T.fetchBill, { user, body: { enquiryId, serviceConnectionNumber: "09101123456", registeredMobileNumber: "+91 98765 43210", captcha: "abc12" } });
  assert.strictEqual(r.statusCode, 200, JSON.stringify(r.body));
  const d = r.body.data;
  assert.strictEqual(d.currentBill.billAmount, 4250);
  assert.strictEqual(d.consumer.name, "ADINN ADVERTISING SERVICES");
  assert.strictEqual(d.verification.status, "verified");
  assert.strictEqual(d.pdf.kind, "none");
  const reply = JSON.stringify(r.body);
  assert.doesNotMatch(reply, /9876543210|SESSIONID|VS"|ViewState/);
  const [, connQ, connU] = s.upserts.find((x) => x[0] === "conn");
  assert.strictEqual(connQ.serviceConnectionNumber, "09101123456");
  assert.strictEqual(connU.$set.mobileLast4, "3210");
  assert.notStrictEqual(connU.$set.mobileEnc, "9876543210");
  assert.strictEqual(T.decryptMobile(connU.$set.mobileEnc), "9876543210");
  const [, billQ, billU] = s.upserts.find((x) => x[0] === "bill");
  assert.strictEqual(billQ.periodKey, "2026-11");
  assert.deepStrictEqual(billU.$inc, { fetchCount: 1 });
  assert.strictEqual(billU.$set.dueDate.toISOString().slice(0, 10), "2026-12-15");
  // enquiry is single-use
  const again = await call(T.fetchBill, { user, body: { enquiryId, serviceConnectionNumber: "09101123456", registeredMobileNumber: "9876543210", captcha: "abc12" } });
  assert.deepStrictEqual([again.statusCode, again.body.error.code], [410, "SESSION_EXPIRED"]);
  s.restore();
  delete process.env.TNPDCL_MOBILE_KEY;
  delete process.env.TNPDCL_BILL_FETCH_ENABLED;
});

test("TN13 controller: wrong CAPTCHA → 400 with a fresh CAPTCHA on the same enquiry; layout change → 502, nothing saved", async () => {
  store.reset();
  process.env.TNPDCL_BILL_FETCH_ENABLED = "true";
  const captchaPage = FORM.replace("</form>", '<span class="ui-messages-error-summary">Invalid Captcha</span></form>');
  let html = captchaPage;
  const s = withStubs({ submitEnquiry: async () => ({ html, url: BASE }), fetchCaptcha: async () => ({ mime: "image/jpeg", base64: "NEW" }) });
  const { enquiryId } = (await call(T.startSession, { user })).body.data;
  const body = { enquiryId, serviceConnectionNumber: "09101123456", registeredMobileNumber: "9876543210", captcha: "wrong" };
  const r = await call(T.fetchBill, { user, body });
  assert.deepStrictEqual([r.statusCode, r.body.error.code, r.body.error.enquiryId, r.body.error.captcha.base64], [400, "INVALID_CAPTCHA", enquiryId, "NEW"]);
  html = "<html><body>Under maintenance</body></html>";
  const r2 = await call(T.fetchBill, { user, body });
  assert.deepStrictEqual([r2.statusCode, r2.body.error.code], [502, "UNEXPECTED_HTML"]);
  assert.strictEqual(s.upserts.length, 0);
  s.restore();
  delete process.env.TNPDCL_BILL_FETCH_ENABLED;
});

test("TN14 validation helpers and due-date formats", () => {
  assert.strictEqual(T.serviceNoOf(" 09-101-123-456 "), "09101123456");
  assert.strictEqual(T.serviceNoOf("09-101"), "");
  assert.strictEqual(T.serviceNoOf("09101123456"), "09101123456");
  assert.strictEqual(T.serviceNoOf("abc"), "");
  assert.strictEqual(T.mobileOf("+91 98765 43210"), "9876543210");
  assert.strictEqual(T.mobileOf("12345"), "");
  assert.strictEqual(T.captchaOf("ab#1"), "");
  assert.deepStrictEqual(["15-12-2026", "15/12/2026", "15-DEC-2026", "2026-12-15"].map((x) => T.parseDay(x).toISOString().slice(0, 10)), Array(4).fill("2026-12-15"));
  assert.strictEqual(T.periodKeyOf({ billMonth: "NOV", billYear: "2026" }), "2026-11");
});

test("CAPTCHA without a Content-Type (as the live website sends it): JPEG accepted, HTML refused", async () => {
  const captchaClient = require("../utils/tnpdcl/tnpdclClient");
  const session = { cookies: {}, captchaUrl: "https://www.tnebltd.gov.in/BillStatus/captcha.jpg" };
  const reply = (buf) => async () => new Response(buf, { status: 200 });
  const ok = await captchaClient.fetchCaptcha(session, reply(Buffer.from("ffd8ffe000104a46", "hex")));
  assert.strictEqual(ok.mime, "image/jpeg");
  await assert.rejects(captchaClient.fetchCaptcha(session, reply(Buffer.from("<html></html>"))), { code: "CAPTCHA_UNAVAILABLE" });
});

test("a result page whose scripts / hidden dialog mention an expired session is still a bill; without data it is an error", () => {
  const html = require("fs").readFileSync(require("path").join(__dirname, "fixtures/tnpdcl_result.html"), "utf8");
  const base = "https://www.tnebltd.gov.in/BillStatus/billstatus.xhtml";
  const noise = "<script>function idle(){alert('Session expired');}</script><div class=\"ui-message\">Your view expired</div>";
  const parser = require("../utils/tnpdcl/tnpdclHtml");
  const parsed = parser.parseBillResponse(html.replace("</body>", noise + "</body>"), base);
  assert.strictEqual(parsed.ok, true, parsed.code);
  assert.strictEqual(parsed.currentBill.billAmount, 4250);
  assert.strictEqual(parser.parseBillResponse("<html><body>" + noise + "</body></html>", base).code, "SESSION_EXPIRED");
});

test("debug outline keeps labels and masks consumer data", () => {
  const html = require("fs").readFileSync(require("path").join(__dirname, "fixtures/tnpdcl_result.html"), "utf8");
  const text = JSON.stringify(require("../utils/tnpdcl/tnpdclDebugLog").outlineOf(html));
  assert.match(text, /Consumer Name/);
  assert.match(text, /Bill Month/);
  assert.doesNotMatch(text, /ADINN|ANNA|SALAI|MTR|0912345|4,250/);
});

test("due date: a month number is never shown as the due date; a shifted row's only date is used", () => {
  const parser = require("../utils/tnpdcl/tnpdclHtml");
  const page = (row) => "<h3>Dues To Be Paid Details</h3><table><tr><th>Due Date</th><th>Bill Month</th><th>Bill Year</th><th>Amount</th></tr><tr>" + row.map((c) => "<td>" + c + "</td>").join("") + "</tr></table>";
  assert.strictEqual(parser.parseDues(page(["12", "12", "2026", "296"])).rows[0].dueDate, "");
  assert.strictEqual(parser.parseDues(page(["12", "12", "2026", "296", "05/01/2027"])).rows[0].dueDate, "05/01/2027");
  assert.strictEqual(parser.parseDues(page(["05-JAN-2027", "12", "2026", "296"])).rows[0].dueDate, "05-JAN-2027");
  const parsed = parser.parseBillResponse(page(["12", "12", "2026", "296"]), "https://www.tnebltd.gov.in/");
  assert.strictEqual(parsed.verification.status, "warning");
});

test("live dues table: title mentions 'due date', Due Date**, Acct.Description, Total row with PAY ONLINE", () => {
  const parser = require("../utils/tnpdcl/tnpdclHtml");
  const title = "Dues To Be Paid Details<br>(If Dues are not paid with in due date, service is liable for Disconnection)";
  const head = "<th>Bill Month</th><th>Bill Year</th><th>Acct.Description</th><th>Amount</th><th>Due Date**</th><th>Description</th>";
  const body =
    "<tr><td>12</td><td>2026</td><td>23100-Cc Charges</td><td>296</td><td>05-01-2027</td><td>CC CHARGES</td></tr>" +
    "<tr><td></td><td></td><td>Total:</td><td>296</td><td colspan=2><a href='#'>PAY ONLINE</a></td></tr>" +
    "<tr><td colspan=6>Belated Payment Surcharge: Surcharge @ 1.5% per month</td></tr>";
  const layouts = {
    titleRow: "<table><tr><td colspan=6>" + title + "</td></tr><tr>" + head + "</tr>" + body + "</table>",
    nested: "<table><tr><td>" + title + "<table><tr>" + head + "</tr>" + body + "</table></td></tr></table>",
    thead: "<table><thead><tr><th colspan=6>" + title + "</th></tr><tr>" + head + "</tr></thead>" + body + "</table>",
  };
  for (const [name, html] of Object.entries(layouts)) {
    const r = parser.parseBillResponse(html, "https://www.tnebltd.gov.in/");
    assert.strictEqual(r.ok, true, name + " " + r.code);
    assert.strictEqual(r.currentBill.dueDate, "05-01-2027", name);
    assert.strictEqual(r.currentBill.billMonth, "12", name);
    assert.strictEqual(r.currentBill.accountDescription, "23100-Cc Charges", name);
    assert.deepStrictEqual([r.currentBill.billAmount, r.currentBill.amountSource, r.dues.rows.length], [296, "duesTotal", 1], name);
    assert.deepStrictEqual(r.verification.warnings, [], name);
  }
});

test("live consumption table: bill date, billing period and units of the bill with the same due date", () => {
  const parser = require("../utils/tnpdcl/tnpdclHtml");
  const row = (cells) => "<tr>" + cells.map((c) => "<td>" + c + "</td>").join("") + "</tr>";
  const dues = "<h3>Dues To Be Paid Details</h3><table>" + row(["Bill Month", "Bill Year", "Acct.Description", "Amount", "Due Date**", "Description"]) + row(["12", "2026", "Cc", "296", "05-01-2027", "CC CHARGES"]) + "</table>";
  const sub = ["Date", "Entry Date", "Status", "Reading", "KVAH", "Recorded Demand", "Power Factor", "in Units", "CC Charges", "E. Tax", "FC", "Excess Demand", "PF Pen", "Other Charges", "14=9+..+13", "Advance Amount Paid", "Adjustment", "Amount To Be paid", "Due Date", "Amount Paid", "Receipt No", "Date"];
  const data = (date, units, due, receiptDate) => [date, date, "Normal", "12345", "", ".5", "", units, "296.0", "0", "0", "0", "0", "0", "296", "0", "0", "296", due, "0", "", receiptDate];
  const table = (rows) => "<p>(Current Consumption Charges) note</p>" + dues + "<h3>Consumption Charges and Collection Details</h3><table>" + row(["Assessment", "Consumption Reading", "Consumption"]) + row(sub) + row(sub.map((_, i) => String(i + 1))) + rows.map(row).join("") + "</table>";
  const read = (rows) => parser.parseBillResponse(table(rows), "https://www.tnebltd.gov.in/").currentBill;

  const b = read([data("16/12/2026", "210", "05/01/2027", ""), data("15/10/2026", "180", "04/11/2026", "01/11/2026")]);
  assert.deepStrictEqual([b.billDate, b.billFromDate, b.billToDate, b.units, b.dueDate], ["16-12-2026", "2026-10-16", "2026-12-16", 210, "05-01-2027"]);
  const first = read([data("16/12/2026", "210", "05/01/2027", "")]); // no earlier assessment: no invented period
  assert.deepStrictEqual([first.billDate, first.billFromDate, first.billToDate], ["16-12-2026", "", ""]);
  const other = read([data("15/10/2026", "180", "04/11/2026", "")]); // another bill's row is never used
  assert.deepStrictEqual([other.billDate, other.billToDate, other.units], ["", "", null]);
});

test("summary PDF shows bill date, billing period and units", () => {
  const pdf = require("../utils/tnpdcl/summaryPdf").billSummaryPdf({ billAmount: 296, billDate: "16-12-2026", billFromDate: "2026-10-16", billToDate: "2026-12-16", units: 210, dueDateText: "05-01-2027", consumer: {}, duesRows: [] }).toString("latin1");
  for (const x of ["16-10-2026 to 16-12-2026", "(210)", "05-01-2027"]) assert.ok(pdf.includes(x), x);
});

test("TN wrong mobile / SC No with a correct code: the reply names the wrong number, not the code", async () => {
  process.env.TNPDCL_BILL_FETCH_ENABLED = "true";
  const reply = async (said) => {
    store.reset();
    const s = withStubs({ submitEnquiry: async () => ({ html: `<div class="ui-messages ui-widget"><span>${said}</span></div>${FORM}`, url: BASE }) });
    try {
      const { enquiryId } = (await call(T.startSession, { user })).body.data;
      const r = await call(T.fetchBill, { user, body: { enquiryId, serviceConnectionNumber: "09101123456", registeredMobileNumber: "9876543210", captcha: "abc12" } });
      return [r.statusCode, r.body.error.code, r.body.message];
    } finally {
      s.restore();
    }
  };
  const mobile = await reply("Kindly enter the registered mobile number for the given service connection number");
  assert.deepStrictEqual(mobile.slice(0, 2), [400, "INVALID_MOBILE"]);
  assert.match(mobile[2], /^Wrong mobile number/);
  const sc = await reply("Kindly Check your Service connection number");
  assert.deepStrictEqual(sc.slice(0, 2), [400, "INVALID_SERVICE_NUMBER"]);
  assert.match(sc[2], /^Wrong service connection number/);
  delete process.env.TNPDCL_BILL_FETCH_ENABLED;
});
