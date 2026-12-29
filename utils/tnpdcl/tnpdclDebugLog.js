// Local troubleshooting only (TNPDCL_DEBUG_LOG=true): when a TNPDCL reply (or its due date) cannot be read, its layout is
// written to logs/tnpdcl-debug.log. Only the known label words below are kept; every other word and
// digit is masked, so no consumer name, address, number or amount is logged.
const fs = require("fs");
const path = require("path");
const P = require("./tnpdclHtml");

const LABEL_WORDS = new Set(
  ("a account address adjustment alert amount arrears assessment available balance be bill bills captcha category cc charges check circle code collection connection consumer consumption could current customer cycle date demand description details distribution do due dues entry error exception expired expires final for found from history idle in invalid is javax faces kindly last list load login meter mobile month months name net no not number of on online out paid pay payable payment pending please reading receipt records region registered restored sanctioned sc section server service session status tariff temporary the time timed timeout to total try type units valid view viewexpiredexception your year").split(" "),
);
const mask = (text) => String(text || "").replace(/[\p{L}\p{M}]+|\p{N}+/gu, (w) => (LABEL_WORDS.has(w.toLowerCase()) ? w : /^\p{N}/u.test(w) ? "#".repeat(w.length) : "x"));

const enabled = () => String(process.env.TNPDCL_DEBUG_LOG || "").toLowerCase() === "true";

/** masked outline of a reply: visible text tokens + the places that mention an expiry */
const outlineOf = (html) => {
  const page = String(html || "");
  const visible = page.replace(/<!--[\s\S]*?-->|<script\b[\s\S]*?<\/script>|<style\b[\s\S]*?<\/style>/gi, " ");
  return {
    length: page.length,
    // table rows cell by cell, to see how the headers line up with the values
    dues: P.rowsOf(P.sectionOf(visible, /dues\s*to\s*be\s*paid/i)).slice(0, 25).map((r) => r.map(mask)),
    consumption: P.rowsOf(P.sectionOf(visible, /consumption\s*charges/i)).slice(0, 8).map((r) => r.map(mask)),
    text: P.tokensOf(visible).slice(0, 400).map(mask),
    expiry: [...page.matchAll(/expired|timed?\s*out/gi)].slice(0, 6).map((m) => mask(page.slice(Math.max(0, m.index - 100), m.index + 60).replace(/\s+/g, " "))),
  };
};

/** never throws: a logging problem must not break the enquiry */
const logUnreadReply = (code, html) => {
  if (!enabled()) return;
  try {
    const dir = path.join(process.cwd(), "logs");
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, "tnpdcl-debug.log"), `${JSON.stringify({ at: new Date().toISOString(), code, ...outlineOf(html) }, null, 1)}\n`);
  } catch (e) {
    console.error("[tnpdcl] debug log failed:", e.code || e.name);
  }
};

module.exports = { logUnreadReply, outlineOf };
