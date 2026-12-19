"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { scrubServerErrors, GENERIC_5XX } = require("../src/middleware/security.middleware");

const mkRes = (code) => {
  const r = { statusCode: code, sent: null, json(b) { this.sent = b; return this; } };
  return r;
};

test("a deliberate user-facing 5xx message is shown, without the internal marker", () => {
  const r = mkRes(502);
  scrubServerErrors({ method: "POST", originalUrl: "/api/ai/ask" }, r, () => {});
  r.json({ status: "error", userSafe: true, message: "The AI assistant is busy right now." });
  assert.equal(r.sent.message, "The AI assistant is busy right now.");
  assert.equal("userSafe" in r.sent, false);
});

test("an unmarked 5xx message is still hidden", () => {
  const old = console.error; console.error = () => {};
  try {
    const r = mkRes(500);
    scrubServerErrors({ method: "GET", originalUrl: "/x" }, r, () => {});
    r.json({ status: "error", message: "mongo exploded at 10.0.0.5" });
    assert.equal(r.sent.message, GENERIC_5XX);
  } finally { console.error = old; }
});

// Controller behaviour with the database and Google replaced by fakes.
const loadController = (gemini) => {
  const root = path.resolve(__dirname, "..");
  const usagePath = require.resolve(path.join(root, "src/models/AiUsage"));
  const chatPath = require.resolve(path.join(root, "src/services/geminiChat"));
  const ctrlPath = require.resolve(path.join(root, "src/controllers/ai.controller"));
  const updates = [];
  const fakeUsage = {
    findOneAndUpdate: async () => ({ count: 1 }),
    updateOne: (q, u) => { updates.push({ q, u }); return Promise.resolve(); },
  };
  require.cache[usagePath] = { id: usagePath, filename: usagePath, loaded: true, exports: fakeUsage };
  require.cache[chatPath] = { id: chatPath, filename: chatPath, loaded: true, exports: { chatWithRetry: gemini } };
  delete require.cache[ctrlPath];
  return { ctrl: require(ctrlPath), updates };
};
const call = async (ctrl) => {
  const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await ctrl.ask({ body: { message: "hi" }, user: { id: "u1" } }, res);
  return res;
};

test("when Google keeps failing the student gets a friendly message and the allowance is refunded", async () => {
  process.env.GEMINI_API_KEY = "k";
  const old = console.error; console.error = () => {};
  try {
    const { ctrl, updates } = loadController(async () => ({ ok: false, status: 503, errText: "busy" }));
    const res = await call(ctrl);
    assert.equal(res.code, 502);
    assert.equal(res.body.userSafe, true);
    assert.equal(updates.length, 1);
    assert.deepEqual(updates[0].u, { $inc: { count: -1 } });
  } finally { console.error = old; }
});

test("a good answer is returned and nothing is refunded", async () => {
  process.env.GEMINI_API_KEY = "k";
  const { ctrl, updates } = loadController(async () => ({ ok: true, data: { choices: [{ message: { content: "Photosynthesis is..." } }] } }));
  const res = await call(ctrl);
  assert.equal(res.code, 200);
  assert.equal(res.body.data.reply, "Photosynthesis is...");
  assert.equal(updates.length, 0);
});

test("an empty reply from Google is refunded and reported", async () => {
  process.env.GEMINI_API_KEY = "k";
  const { ctrl, updates } = loadController(async () => ({ ok: true, data: { choices: [] } }));
  const res = await call(ctrl);
  assert.equal(res.code, 502);
  assert.equal(updates.length, 1);
});
