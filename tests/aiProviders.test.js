"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { askAi, configuredProviders, OPENAI_ENDPOINT } = require("../src/services/aiProviders");
const { ENDPOINT: GEMINI_ENDPOINT } = require("../src/services/geminiChat");

const good = (text) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: text } }] }), text: async () => "" });
const bad = (status, text = "err") => ({ ok: false, status, json: async () => ({}), text: async () => text });

// A fake network: answers by address, records every call and every pause.
const rig = (answers) => {
  const calls = [];
  const sleeps = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts, body: JSON.parse(opts.body) });
    const queue = answers[url];
    const next = queue && queue.length ? queue.shift() : bad(500, "nothing queued");
    if (next instanceof Error) throw next;
    return next;
  };
  const sleep = async (ms) => { sleeps.push(ms); };
  return { calls, sleeps, fetchImpl, sleep };
};
const MSGS = [{ role: "user", content: "hi" }];
const BOTH = { GEMINI_API_KEY: "g-key", OPENAI_API_KEY: "o-key" };

test("a provider is used only when its key is set; Gemini first by default", () => {
  assert.deepEqual(configuredProviders({}), []);
  assert.deepEqual(configuredProviders({ GEMINI_API_KEY: "x" }), ["gemini"]);
  assert.deepEqual(configuredProviders({ OPENAI_API_KEY: "x" }), ["openai"]);
  assert.deepEqual(configuredProviders(BOTH), ["gemini", "openai"]);
  assert.deepEqual(configuredProviders({ ...BOTH, AI_PRIMARY: "openai" }), ["openai", "gemini"]);
  assert.deepEqual(configuredProviders({ ...BOTH, AI_PRIMARY: " OpenAI " }), ["openai", "gemini"]);
  assert.deepEqual(configuredProviders({ GEMINI_API_KEY: "  ", OPENAI_API_KEY: "\n" }), []);
});

test("nothing configured: a clear 'not configured' result and no network call", async () => {
  const r = rig({});
  const out = await askAi({ messages: MSGS, env: {}, ...r });
  assert.equal(out.ok, false);
  assert.equal(out.notConfigured, true);
  assert.equal(r.calls.length, 0);
});

test("a healthy primary answers and the backup is never called", async () => {
  const r = rig({ [GEMINI_ENDPOINT]: [good("from gemini")] });
  const out = await askAi({ messages: MSGS, env: BOTH, ...r });
  assert.deepEqual([out.ok, out.reply, out.provider], [true, "from gemini", "gemini"]);
  assert.equal(r.calls.length, 1);
  assert.equal(r.calls[0].opts.headers.Authorization, "Bearer g-key");
});

test("when Google is busy we move to OpenAI at once, with no waiting", async () => {
  const r = rig({ [GEMINI_ENDPOINT]: [bad(503, "high demand")], [OPENAI_ENDPOINT]: [good("from openai")] });
  const out = await askAi({ messages: MSGS, env: BOTH, ...r });
  assert.deepEqual([out.ok, out.reply, out.provider], [true, "from openai", "openai"]);
  assert.deepEqual(r.sleeps, [], "no retry pauses when a backup is ready");
  assert.deepEqual(out.failures.map((f) => [f.provider, f.status]), [["gemini", 503]]);
  assert.equal(r.calls[1].opts.headers.Authorization, "Bearer o-key");
});

test("the OpenAI request uses the current parameter names only", async () => {
  const r = rig({ [OPENAI_ENDPOINT]: [good("ok")] });
  await askAi({ messages: MSGS, env: { OPENAI_API_KEY: "o-key" }, ...r });
  const body = r.calls[0].body;
  assert.equal(body.model, "chat-latest");
  assert.equal(body.max_completion_tokens, 2048);
  assert.equal("max_tokens" in body, false);
  assert.equal("temperature" in body, false);
  assert.deepEqual(body.messages, MSGS);
});

test("OPENAI_MODEL changes the model without a code change", async () => {
  const r = rig({ [OPENAI_ENDPOINT]: [good("ok")] });
  await askAi({ messages: MSGS, env: { OPENAI_API_KEY: "o", OPENAI_MODEL: "  some-model  " }, ...r });
  assert.equal(r.calls[0].body.model, "some-model");
});

test("AI_PRIMARY=openai asks OpenAI first and Google second", async () => {
  const r = rig({ [OPENAI_ENDPOINT]: [bad(429)], [GEMINI_ENDPOINT]: [good("gemini backup")] });
  const out = await askAi({ messages: MSGS, env: { ...BOTH, AI_PRIMARY: "openai" }, ...r });
  assert.deepEqual([out.provider, out.reply], ["gemini", "gemini backup"]);
  assert.equal(r.calls[0].url, OPENAI_ENDPOINT);
});

test("with only one provider, short-lived failures are retried with pauses", async () => {
  const r = rig({ [GEMINI_ENDPOINT]: [bad(503), bad(503), good("third time")] });
  const out = await askAi({ messages: MSGS, env: { GEMINI_API_KEY: "g" }, ...r });
  assert.equal(out.ok, true);
  assert.deepEqual(r.sleeps, [700, 1600]);
});

test("a bad key on the primary does not stop the backup", async () => {
  const r = rig({ [GEMINI_ENDPOINT]: [bad(400, "Please pass a valid API key")], [OPENAI_ENDPOINT]: [good("saved by backup")] });
  const out = await askAi({ messages: MSGS, env: BOTH, ...r });
  assert.deepEqual([out.ok, out.provider], [true, "openai"]);
});

test("an empty reply from the primary falls through to the backup", async () => {
  const r = rig({ [GEMINI_ENDPOINT]: [{ ok: true, status: 200, json: async () => ({ choices: [] }), text: async () => "" }], [OPENAI_ENDPOINT]: [good("filled in")] });
  const out = await askAi({ messages: MSGS, env: BOTH, ...r });
  assert.deepEqual([out.ok, out.reply], [true, "filled in"]);
  assert.deepEqual(out.failures.map((f) => f.errText), ["empty reply"]);
});

test("when every provider fails the result says so, lists each failure and never contains a key", async () => {
  const r = rig({ [GEMINI_ENDPOINT]: [bad(503, "busy")], [OPENAI_ENDPOINT]: [bad(401, "bad key"), bad(401, "bad key"), bad(401, "bad key")] });
  const out = await askAi({ messages: MSGS, env: BOTH, ...r });
  assert.equal(out.ok, false);
  assert.equal(out.status, 401);
  assert.deepEqual(out.failures.map((f) => f.provider), ["gemini", "openai"]);
  assert.doesNotMatch(JSON.stringify(out), /g-key|o-key/);
});

test("keys are trimmed before use", async () => {
  const r = rig({ [GEMINI_ENDPOINT]: [good("ok")] });
  await askAi({ messages: MSGS, env: { GEMINI_API_KEY: "  g-key \r\n" }, ...r });
  assert.equal(r.calls[0].opts.headers.Authorization, "Bearer g-key");
});
