"use strict";

// Public, non-sensitive switches the app reads at start-up. An over-the-air update reaches every
// phone at once and build-time env values can't change after that, so this is the quick way to
// turn a feature off without a new release: set the env var on Render and redeploy.
//
//   FEATURE_ONBOARDING=false        hides the first-run setup card
//   FEATURE_UNIT_ENROLMENT=false    stops enrol/unenrol on the server too
//   FEATURE_CALLS / FEATURE_DOCUMENTS   off by default until those features exist
//
// App update gate (read by the mobile app at launch, no redeploy of code needed):
//   APP_LATEST_VERSION=0.2.0   newest installable version; older apps see a dismissible banner
//   APP_MIN_VERSION=0.1.5      apps older than this must update (full-screen). Use rarely.
//   APP_DOWNLOAD_URL=https://...   where the new APK lives. https only, anything else is ignored.
//   APP_UPDATE_MESSAGE=...     optional short note shown with the prompt (200 characters max)
//
// "Coming soon" screen (app and website), changed without a release:
//   COMING_SOON_JSON='[{"key":"calls","title":"Calls","description":"Voice and video calls in Messages.","icon":"call","eta":"Next term"}]'
//   unset or unreadable = the default list below; [] = hide the screen's cards. At most 12 items, plain text only,
//   and an item with no title is dropped. `eta` is optional free text (for example "Next term"); no dates are invented.

const { MAX_ENROLLED_UNITS } = require("./units.rules");

const flag = (value, fallback) =>
  value === undefined || value === "" ? fallback : !/^(0|false|off|no)$/i.test(String(value).trim());

const cleanVersion = (value) => {
  const s = String(value ?? "").trim();
  return /^\d+(\.\d+){0,2}$/.test(s) ? s : null;
};
// The app opens this link, so only https is accepted; a typo or a different scheme becomes null.
const cleanUrl = (value) => {
  const s = String(value ?? "").trim();
  return /^https:\/\/[^\s]+$/.test(s) ? s : null;
};

const DEFAULT_COMING_SOON = [
  { key: "calls", title: "Calls", description: "Voice and video calls inside Messages.", icon: "call" },
  { key: "voice-notes", title: "Voice notes and files in chat", description: "Send a voice note or a file in a conversation.", icon: "mic" },
  { key: "emergency-alerts", title: "Better emergency alerts", description: "Clearer alerts that reach your trusted contacts and campus staff faster.", icon: "alert-circle" },
  { key: "notification-grouping", title: "Grouped notifications", description: "Likes and comments on the same post shown together.", icon: "notifications" },
  { key: "timetable-photos", title: "Timetable photos", description: "Add a photo of your timetable.", icon: "image" },
  { key: "past-papers", title: "Past papers from lecturers", description: "Lecturers upload past papers for their units.", icon: "document-text" },
  { key: "study-group-scheduling", title: "Study group scheduling", description: "Pick a time that suits everyone in your study group.", icon: "people" },
];
const MAX_COMING_SOON = 12;

// Plain text only: control characters removed, spaces collapsed, length capped.
const plainText = (value, max) =>
  typeof value === "string" ? value.replace(/[\u0000-\u001F\u007F\u2028\u2029]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "";

function cleanComingSoon(list) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const title = plainText(raw.title, 60);
    if (!title) continue;
    const key = String(raw.key ?? "").trim().toLowerCase();
    const safeKey = /^[a-z0-9-]{1,32}$/.test(key) ? key : title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
    if (!safeKey || seen.has(safeKey)) continue;
    seen.add(safeKey);
    const icon = String(raw.icon ?? "").trim().toLowerCase();
    out.push({
      key: safeKey,
      title,
      description: plainText(raw.description, 200),
      icon: /^[a-z0-9-]{1,32}$/.test(icon) ? icon : "sparkles",
      eta: plainText(raw.eta, 30) || null,
    });
    if (out.length >= MAX_COMING_SOON) break;
  }
  return out;
}

function buildComingSoon(env) {
  const raw = env.COMING_SOON_JSON;
  if (raw === undefined || String(raw).trim() === "") return cleanComingSoon(DEFAULT_COMING_SOON);
  try {
    const parsed = JSON.parse(String(raw));
    return Array.isArray(parsed) ? cleanComingSoon(parsed) : cleanComingSoon(DEFAULT_COMING_SOON);
  } catch (error) {
    return cleanComingSoon(DEFAULT_COMING_SOON); // a typo in the setting must not blank the screen
  }
}

function buildApp(env) {
  return {
    latestVersion: cleanVersion(env.APP_LATEST_VERSION),
    minVersion: cleanVersion(env.APP_MIN_VERSION),
    downloadUrl: cleanUrl(env.APP_DOWNLOAD_URL),
    message: String(env.APP_UPDATE_MESSAGE ?? "").trim().slice(0, 200) || null,
  };
}

function buildConfig(env = {}) {
  return {
    version: 1,
    features: {
      onboarding: flag(env.FEATURE_ONBOARDING, true),
      unitEnrolment: flag(env.FEATURE_UNIT_ENROLMENT, true),
      calls: flag(env.FEATURE_CALLS, false),
      documents: flag(env.FEATURE_DOCUMENTS, false),
    },
    limits: { maxUnits: MAX_ENROLLED_UNITS },
    app: buildApp(env),
    comingSoon: buildComingSoon(env),
  };
}

module.exports = { buildConfig, buildComingSoon, cleanComingSoon, DEFAULT_COMING_SOON, flag, cleanVersion, cleanUrl };
