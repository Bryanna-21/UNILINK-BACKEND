"use strict";

// Pure rules for "Report a problem" (no database, unit-tested in tests/feedback.rules.test.js).
// Everything a client sends is checked here; anything not listed is dropped, so a report can never carry extra data.

const crypto = require("crypto");

const CATEGORIES = ["bug", "idea", "other"];
const STATUSES = ["new", "seen", "closed"];
const PLATFORMS = ["android", "ios", "web", "other"];
const MIN_MESSAGE = 10;
const MAX_MESSAGE = 2000;
const MAX_PAGE_SIZE = 50;

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// Plain text: line breaks kept, every other control character removed. No HTML handling on purpose: the text is
// stored exactly as typed and shown as text by every client (React and React Native never run it as markup).
function plain(value) {
  return String(value).replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000B-\u001F\u007F\u2028\u2029]/g, "").trim();
}

function oneLine(value, max) {
  if (typeof value !== "string") return "";
  return plain(value).replace(/\s+/g, " ").slice(0, max);
}

// What the app adds by itself. Unknown keys are dropped, odd values become "".
function parseContext(raw) {
  const c = isPlainObject(raw) ? raw : {};
  const platform = typeof c.platform === "string" ? c.platform.trim().toLowerCase() : "";
  const appVersion = typeof c.appVersion === "string" && /^[0-9A-Za-z.+-]{1,20}$/.test(c.appVersion.trim()) ? c.appVersion.trim() : "";
  const screen = typeof c.screen === "string" && /^[\w\-/\[\]().: ]{1,80}$/.test(c.screen.trim()) ? c.screen.trim() : "";
  return {
    platform: PLATFORMS.includes(platform) ? platform : "",
    appVersion,
    screen,
    userAgent: oneLine(c.userAgent, 200),
  };
}

// -> { ok: true, value: { category, message, context } } or { ok: false, message }
function parseFeedback(body) {
  if (!isPlainObject(body)) return { ok: false, message: "Invalid request." };
  if (typeof body.category !== "string" || !CATEGORIES.includes(body.category.trim().toLowerCase())) {
    return { ok: false, message: "Choose what kind of report this is: a bug, an idea or something else." };
  }
  if (typeof body.message !== "string") return { ok: false, message: "Please describe the problem." };
  const message = plain(body.message);
  if (message.length < MIN_MESSAGE) return { ok: false, message: `Please write at least ${MIN_MESSAGE} characters so we can understand it.` };
  if (message.length > MAX_MESSAGE) return { ok: false, message: `Please keep it under ${MAX_MESSAGE} characters.` };
  return { ok: true, value: { category: body.category.trim().toLowerCase(), message, context: parseContext(body.context) } };
}

// Readable, no look-alike characters (no 0/O or 1/I): FB-7K3M9QXD
const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
function referenceCode(randomBytes = crypto.randomBytes) {
  const bytes = randomBytes(8);
  let out = "FB-";
  for (let i = 0; i < 8; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

function parseStatusUpdate(body) {
  const status = isPlainObject(body) && typeof body.status === "string" ? body.status.trim().toLowerCase() : "";
  return STATUSES.includes(status) ? { ok: true, status } : { ok: false, message: "Status must be new, seen or closed." };
}

// ?status=new|seen|closed|all (default all) &page &limit
function parseListQuery(query) {
  const q = isPlainObject(query) ? query : {};
  const raw = q.status === undefined || q.status === "" ? "all" : q.status;
  const status = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (status !== "all" && !STATUSES.includes(status)) return { ok: false, message: "Status must be new, seen, closed or all." };
  const int = (v, def, min, max) => {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : def;
  };
  return { ok: true, status, page: int(q.page, 1, 1, 100000), limit: int(q.limit, 25, 1, MAX_PAGE_SIZE) };
}

module.exports = { CATEGORIES, STATUSES, PLATFORMS, MIN_MESSAGE, MAX_MESSAGE, MAX_PAGE_SIZE, parseFeedback, parseContext, referenceCode, parseStatusUpdate, parseListQuery };
