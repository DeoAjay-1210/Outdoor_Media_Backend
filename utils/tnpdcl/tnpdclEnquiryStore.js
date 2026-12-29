// ─────────────────────────────────────────────────────────────
// ✅ NEW — short-lived TNPDCL enquiry sessions (in memory, server-side only).
// An enquiry holds the website cookies + ViewState; it belongs to one user and expires
// after TTL. Nothing of it is ever sent to the app except the enquiryId.
// Also: a small in-memory rate limiter (per user + overall).
// ─────────────────────────────────────────────────────────────
const crypto = require("crypto");

const TTL_MS = 5 * 60 * 1000; // the website's CAPTCHA / ViewState do not live long
const MAX_ENQUIRIES = 200;

const enquiries = new Map();
const clock = { now: () => Date.now() };

const sweep = () => {
  const now = clock.now();
  for (const [id, e] of enquiries) if (e.expiresAt <= now) enquiries.delete(id);
};

/** new enquiry for a user → id */
const create = (userId, session) => {
  sweep();
  if (enquiries.size >= MAX_ENQUIRIES) {
    const oldest = [...enquiries.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
    if (oldest) enquiries.delete(oldest[0]);
  }
  const id = crypto.randomUUID();
  const now = clock.now();
  enquiries.set(id, { id, userId: String(userId || ""), session, createdAt: now, expiresAt: now + TTL_MS });
  return id;
};

/** the user's live enquiry, or { error: "SESSION_EXPIRED" | "NOT_FOUND" } */
const get = (id, userId) => {
  const e = enquiries.get(String(id || ""));
  if (!e) return { error: "SESSION_EXPIRED" };
  if (e.expiresAt <= clock.now()) {
    enquiries.delete(e.id);
    return { error: "SESSION_EXPIRED" };
  }
  if (e.userId !== String(userId || "")) return { error: "NOT_FOUND" };
  return { enquiry: e };
};

/** keep a live enquiry going (new CAPTCHA) */
const touch = (e) => {
  e.expiresAt = clock.now() + TTL_MS;
};
const remove = (id) => enquiries.delete(String(id || ""));

// ── rate limit: sliding window per key ──
const hits = new Map();
/** true when the call is allowed (and counted) */
const allow = (key, limit, windowMs) => {
  const now = clock.now();
  const list = (hits.get(key) || []).filter((t) => t > now - windowMs);
  if (list.length >= limit) {
    hits.set(key, list);
    return false;
  }
  list.push(now);
  hits.set(key, list);
  return true;
};

const reset = () => {
  enquiries.clear();
  hits.clear();
};

module.exports = { create, get, touch, remove, allow, reset, clock, TTL_MS };
