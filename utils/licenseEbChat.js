// ─────────────────────────────────────────────────────────────
// ✅ NEW — Google Chat messages of the License & EB flows.
// Webhook URLs (.env): RENTAL_EXECUTIVE_URL (EB + License steps → Rental Executive space),
// CMD_URL (CMD space) and RENTAL_MANAGER_URL (Rental Manager space) — same keys as the rental chat.
// Requests waiting for approval go to the approver space (CMD / Rental Manager);
// approve / reject and the other steps go to the Rental Executive space.
// GOOGLE_CHAT=off stops these too (same master switch as the rental chat).
// A space whose URL is not set is skipped. Fire-and-forget: never throws, never
// awaited by the API, so a chat failure never affects the request.
// The webhook URL is never logged.
// ─────────────────────────────────────────────────────────────
const axios = require("axios");
const { fmtDate, fmtDateTime } = require("./licenseFlowHelpers");

const CHAT_URL_KEYS = { eb: "RENTAL_EXECUTIVE_URL", license: "RENTAL_EXECUTIVE_URL", /* ✅ CHANGED — EB + License steps → Rental Executive space */ cmd: "CMD_URL", manager: "RENTAL_MANAGER_URL" };

const isGoogleChatOn = () => !["off", "false", "0", "no"].includes(String(process.env.GOOGLE_CHAT || "on").trim().toLowerCase());
const chatUrlOf = (space) => (isGoogleChatOn() ? String(process.env[CHAT_URL_KEYS[space]] || "").trim() : "");

/** post one message; buildText: string or (async) function → string. Resolves { sent, skipped? } */
async function postChat(space, buildText) {
  const url = chatUrlOf(space);
  if (!url) return { sent: false, skipped: true };
  try {
    const text = typeof buildText === "function" ? await buildText() : buildText;
    if (!text) return { sent: false, skipped: true };
    await axios.post(url, { text }, { headers: { "Content-Type": "application/json; charset=UTF-8" }, timeout: 10000 });
    return { sent: true };
  } catch (err) {
    console.error(`❌ ${space} chat error:`, err?.response?.status || err?.code || "send failed");
    return { sent: false };
  }
}

/** fire-and-forget */
const notifyChat = (space, buildText) => {
  postChat(space, buildText).catch(() => null);
};

// ── text helpers ─────────────────────────────────────────────
const inr = (n) => `₹${Math.round(Number(n) || 0).toLocaleString("en-IN")}`;
const val = (v) => (String(v ?? "").trim() === "" ? "-" : String(v).trim());
/** "Label: name (DD-MM-YYYY HH:mm)" */
const byLine = (label, who, at) => `${label}: ${val(who)}${at ? ` (${fmtDateTime(at)})` : ""}`;
/** join lines, dropping null / undefined / false / "" */
const lines = (...l) => l.flat().filter((x) => x !== null && x !== undefined && x !== false && x !== "").join("\n");
const plain = (d) => (d && d.toObject ? d.toObject() : d ? JSON.parse(JSON.stringify(d)) : null);

module.exports = { postChat, notifyChat, chatUrlOf, CHAT_URL_KEYS, inr, val, byLine, lines, plain, fmtDate, fmtDateTime };
