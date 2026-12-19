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

// Controller behaviour with the database and the AI providers replaced by fakes.
const loadController = ({ providers = ["gemini"], ask }) => {
  const root = path.resolve(__dirname, "..");
  const usagePath = require.resolve(path.join(root, "src/models/AiUsage"));
  const provPath = require.resolve(path.join(root, "src/services/aiProviders"));
  const ctrlPath = require.resolve(path.join(root, "src/controllers/ai.controller"));
  const state = { updates: [], increments: 0 };
  const fakeUsage = {
    findOneAndUpdate: async () => { state.increments += 1; return { count: 1 }; },
    updateOne: (q, u) => { state.updates.push({ q, u }); return Promise.resolve(); },
  };
  require.cache[usagePath] = { id: usagePath, filename: usagePath, loaded: true, exports: fakeUsage };
  require.cache[provPath] = { id: provPath, filename: provPath, loaded: true, exports: { askAi: ask, configuredProviders: () => providers } };
  delete require.cache[ctrlPath];
  return { ctrl: require(ctrlPath), state };
};
const call = async (ctrl) => {
  const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await ctrl.ask({ body: { message: "hi" }, user: { id: "u1" } }, res);
  return res;
};
const quiet = async (fn) => {
  const e = console.error, l = console.log; console.error = () => {}; console.log = () => {};
  try { return await fn(); } finally { console.error = e; console.log = l; }
};

test("when every provider fails the student gets a friendly message and the allowance is refunded", async () => {
  await quiet(async () => {
    const { ctrl, state } = loadController({ ask: async () => ({ ok: false, status: 503, failures: [{ provider: "gemini", status: 503, errText: "busy" }] }) });
    const res = await call(ctrl);
    assert.equal(res.code, 502);
    assert.equal(res.body.userSafe, true);
    assert.equal(state.updates.length, 1);
    assert.deepEqual(state.updates[0].u, { $inc: { count: -1 } });
  });
});

test("a good answer is returned and nothing is refunded", async () => {
  await quiet(async () => {
    const { ctrl, state } = loadController({ ask: async () => ({ ok: true, reply: "Photosynthesis is...", provider: "gemini", failures: [] }) });
    const res = await call(ctrl);
    assert.equal(res.code, 200);
    assert.equal(res.body.data.reply, "Photosynthesis is...");
    assert.equal(state.updates.length, 0);
  });
});

test("an answer from the backup provider counts as a normal answer", async () => {
  await quiet(async () => {
    const { ctrl, state } = loadController({ providers: ["gemini", "openai"], ask: async () => ({ ok: true, reply: "from backup", provider: "openai", failures: [{ provider: "gemini", status: 503, errText: "busy" }] }) });
    const res = await call(ctrl);
    assert.equal(res.code, 200);
    assert.equal(res.body.data.reply, "from backup");
    assert.equal(state.updates.length, 0, "no refund: the student got an answer");
  });
});

test("with no provider key set the student is told it is not configured, and no allowance is used", async () => {
  await quiet(async () => {
    const { ctrl, state } = loadController({ providers: [], ask: async () => { throw new Error("must not be called"); } });
    const res = await call(ctrl);
    assert.equal(res.code, 503);
    assert.equal(state.increments, 0);
  });
});
