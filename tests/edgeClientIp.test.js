"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { edgeClientIp } = require("../src/middleware/edgeClientIp.middleware");

const run = (env, headers, ip = "10.0.0.1") => {
  const req = { headers, ip };
  let called = false;
  edgeClientIp(env)(req, {}, () => { called = true; });
  assert.equal(called, true, "the request always continues");
  return req.ip;
};

test("with the right secret the real caller address is used", () => {
  assert.equal(run({ EDGE_PROXY_SECRET: "s3cret" }, { "x-unilink-edge-secret": "s3cret", "x-unilink-client-ip": "41.90.1.2" }), "41.90.1.2");
  assert.equal(run({ EDGE_PROXY_SECRET: "s3cret" }, { "x-unilink-edge-secret": "s3cret", "x-unilink-client-ip": "2001:db8::1" }), "2001:db8::1");
});

test("a wrong or missing secret is ignored, so the header cannot dodge a rate limit", () => {
  const env = { EDGE_PROXY_SECRET: "s3cret" };
  assert.equal(run(env, { "x-unilink-edge-secret": "nope", "x-unilink-client-ip": "41.90.1.2" }), "10.0.0.1");
  assert.equal(run(env, { "x-unilink-client-ip": "41.90.1.2" }), "10.0.0.1");
  assert.equal(run(env, { "x-unilink-edge-secret": "s3cre", "x-unilink-client-ip": "41.90.1.2" }), "10.0.0.1");
});

test("with no secret configured the middleware does nothing", () => {
  assert.equal(run({}, { "x-unilink-edge-secret": "", "x-unilink-client-ip": "41.90.1.2" }), "10.0.0.1");
  assert.equal(run({}, { "x-unilink-client-ip": "41.90.1.2" }), "10.0.0.1");
});

test("a claimed address that is not an address is ignored", () => {
  const env = { EDGE_PROXY_SECRET: "s3cret" };
  for (const bad of ["", "not-an-ip", "1.2.3", "41.90.1.2, 6.6.6.6", "<script>"]) {
    assert.equal(run(env, { "x-unilink-edge-secret": "s3cret", "x-unilink-client-ip": bad }), "10.0.0.1", bad);
  }
});

test("requests that carry the right secret are marked as coming through the edge", () => {
  const env = { EDGE_PROXY_SECRET: "s3cret" };
  const mk = (headers) => { const req = { headers, ip: "10.0.0.1" }; edgeClientIp(env)(req, {}, () => {}); return req; };
  assert.equal(mk({ "x-unilink-edge-secret": "s3cret", "x-unilink-client-ip": "41.90.1.2" }).viaEdge, true);
  assert.equal(mk({ "x-unilink-edge-secret": "wrong", "x-unilink-client-ip": "41.90.1.2" }).viaEdge, undefined);
  assert.equal(mk({}).viaEdge, undefined);
});
