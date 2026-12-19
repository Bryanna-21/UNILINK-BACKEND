"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { chatWithRetry } = require("../src/services/geminiChat");

const reply = (status, payload) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => payload,
  text: async () => JSON.stringify(payload),
});
const run = (responses, extra = {}) => {
  const calls = [];
  const sleeps = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  const sleep = async (ms) => { sleeps.push(ms); };
  return chatWithRetry({ key: "k", body: { m: 1 }, fetchImpl, sleep, ...extra }).then((result) => ({ result, calls, sleeps }));
};

test("succeeds on the first try without sleeping", async () => {
  const { result, calls, sleeps } = await run([reply(200, { choices: [{ message: { content: "hi" } }] })]);
  assert.equal(result.ok, true);
  assert.equal(result.data.choices[0].message.content, "hi");
  assert.equal(calls.length, 1);
  assert.deepEqual(sleeps, []);
  assert.equal(calls[0].opts.headers.Authorization, "Bearer k");
});

test("a 'high demand' 503 is retried and then succeeds", async () => {
  const { result, calls, sleeps } = await run([reply(503, { error: "busy" }), reply(200, { choices: [{ message: { content: "ok" } }] })]);
  assert.equal(result.ok, true);
  assert.equal(calls.length, 2);
  assert.deepEqual(sleeps, [700]);
});

test("gives up after three attempts and reports the last status", async () => {
  const { result, calls, sleeps } = await run([reply(503, "a"), reply(503, "b"), reply(503, "c")]);
  assert.equal(result.ok, false);
  assert.equal(result.status, 503);
  assert.equal(calls.length, 3);
  assert.deepEqual(sleeps, [700, 1600]);
});

test("an invalid key (400) is not retried", async () => {
  const { result, calls, sleeps } = await run([reply(400, { error: "bad key" })]);
  assert.equal(result.ok, false);
  assert.equal(result.status, 400);
  assert.equal(calls.length, 1);
  assert.deepEqual(sleeps, []);
});

test("a network failure is retried too", async () => {
  const { result, calls } = await run([new Error("socket hang up"), reply(200, { choices: [] })]);
  assert.equal(result.ok, true);
  assert.equal(calls.length, 2);
});

test("a network failure on every attempt returns status 0 and the reason", async () => {
  const { result } = await run([new Error("a"), new Error("b"), new Error("c")]);
  assert.equal(result.ok, false);
  assert.equal(result.status, 0);
  assert.equal(result.errText, "c");
});

test("a 200 with an unreadable body is ok but has no data (the caller reports it)", async () => {
  const res = { ok: true, status: 200, json: async () => { throw new Error("bad json"); }, text: async () => "" };
  const { result } = await run([res]);
  assert.equal(result.ok, true);
  assert.equal(result.data, null);
});
