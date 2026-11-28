"use strict";
// Registration must not reveal whether an email address has an account. The real app and routes, over real HTTP, with the
// database and the email sender replaced by fakes so every answer can be compared.
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const state = { users: new Map(), created: [], otps: [], mails: [], notices: [], usernameTaken: new Set(), mailFails: false };

// --- fakes, installed before the app loads ---
const otpUtil = require("../src/utils/otp.util");
otpUtil.createOtp = async (userId, purpose) => { state.otps.push({ userId, purpose }); return "123456"; };
otpUtil.verifyOtp = async () => false;
otpUtil.sendOtpEmail = async (to, code, purpose) => {
  if (state.mailFails) throw new Error("mail provider down");
  state.mails.push({ to, purpose });
};
otpUtil.sendNoticeEmail = async (to, subject, body) => {
  if (state.mailFails) throw new Error("mail provider down");
  state.notices.push({ to, subject, body });
};
const User = require("../src/models/User");
User.findOne = async (q) => state.users.get(String(q.email).toLowerCase()) || null;
User.findById = async (id) => [...state.users.values()].find((u) => String(u._id) === String(id)) || null;
User.create = async (doc) => {
  const u = { _id: String(1000 + state.created.length).padStart(24, "0"), isVerified: false, ...doc, email: String(doc.email).toLowerCase() };
  state.created.push(u);
  state.users.set(u.email, u);
  return u;
};
const peopleService = require("../src/services/people.service");
peopleService.resolveSignupUsername = async ({ requested }) =>
  requested && state.usernameTaken.has(requested) ? { ok: false, message: "That username is taken. Please choose another." } : { ok: true, username: requested || "someone" };

const app = require("../src/app");
let server, base;
test.before(async () => { server = http.createServer(app); await new Promise((r) => server.listen(0, "127.0.0.1", r)); base = `http://127.0.0.1:${server.address().port}`; });
test.after(() => new Promise((r) => server.close(r)));

let n = 0;
const nextIp = () => `198.51.100.${(n += 1)}`;
async function post(path, body) {
  const res = await fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": nextIp() }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
  let json = null; try { json = await res.json(); } catch { /* not json */ }
  return { status: res.status, json };
}
const quiet = async (fn) => { const w = console.warn, l = console.log, e = console.error; console.warn = console.log = console.error = () => {}; try { return await fn(); } finally { console.warn = w; console.log = l; console.error = e; } };
const UNI = "64b0000000000000000000a1";
const form = (email, over = {}) => ({ name: "Amina Wanjiru", email, password: "Tr1cky-horse-9", confirmPassword: "Tr1cky-horse-9", universityId: UNI, ...over });
const reset = () => { state.users.clear(); state.created = []; state.otps = []; state.mails = []; state.notices = []; state.usernameTaken.clear(); state.mailFails = false; };
const settle = () => new Promise((r) => setTimeout(r, 40));
const shape = (r) => ({ status: r.status, keys: Object.keys(r.json).sort(), message: r.json.message, idLooksReal: /^[a-f0-9]{24}$/.test(r.json.userId) });

test("a new address, a verified address and an unverified address all get the same answer", async () => {
  reset();
  state.users.set("taken@x.test", { _id: "a".repeat(24), name: "Brian Otieno", email: "taken@x.test", isVerified: true });
  state.users.set("pending@x.test", { _id: "b".repeat(24), name: "Cate Njeri", email: "pending@x.test", isVerified: false });
  const fresh = await quiet(() => post("/api/auth/register", form("fresh@x.test")));
  const verified = await quiet(() => post("/api/auth/register", form("taken@x.test")));
  const pending = await quiet(() => post("/api/auth/register", form("pending@x.test")));
  assert.equal(fresh.status, 201);
  assert.deepEqual(shape(verified), shape(fresh));
  assert.deepEqual(shape(pending), shape(fresh));
  assert.equal(fresh.json.email, "fresh@x.test");
  assert.equal(verified.json.email, "taken@x.test");
  assert.doesNotMatch(JSON.stringify([verified.json, pending.json]), /already|exists|registered|verified/i);
});

test("the id given for an address that already has an account is made up, never the real one", async () => {
  reset();
  state.users.set("taken@x.test", { _id: "a".repeat(24), name: "Brian", email: "taken@x.test", isVerified: true });
  state.users.set("pending@x.test", { _id: "b".repeat(24), name: "Cate", email: "pending@x.test", isVerified: false });
  const a = await quiet(() => post("/api/auth/register", form("taken@x.test")));
  const b = await quiet(() => post("/api/auth/register", form("pending@x.test")));
  assert.notEqual(a.json.userId, "a".repeat(24));
  assert.notEqual(b.json.userId, "b".repeat(24));
  const c = await quiet(() => post("/api/auth/register", form("taken@x.test", { name: "Again Person" })));
  assert.notEqual(c.json.userId, a.json.userId, "a different made-up id each time");
});

test("an existing account is never changed, and no code is created for it", async () => {
  reset();
  state.users.set("taken@x.test", { _id: "a".repeat(24), name: "Brian", email: "taken@x.test", isVerified: true, password: "OLD-HASH" });
  await quiet(() => post("/api/auth/register", form("taken@x.test", { password: "Another-pass-77", confirmPassword: "Another-pass-77" })));
  await settle();
  assert.equal(state.created.length, 0);
  assert.equal(state.otps.length, 0);
  assert.equal(state.users.get("taken@x.test").password, "OLD-HASH");
  assert.equal(state.mails.length, 0, "no verification code is emailed for it");
});

test("the owner is told by email instead, once an hour, and the text says what to do", async () => {
  reset();
  state.users.set("owner@x.test", { _id: "a".repeat(24), name: "Brian Otieno", email: "owner@x.test", isVerified: true });
  state.users.set("half@x.test", { _id: "b".repeat(24), name: "Cate Njeri", email: "half@x.test", isVerified: false });
  await quiet(() => post("/api/auth/register", form("owner@x.test")));
  await quiet(() => post("/api/auth/register", form("owner@x.test")));
  await quiet(() => post("/api/auth/register", form("half@x.test")));
  await settle();
  const toOwner = state.notices.filter((m) => m.to === "owner@x.test");
  assert.equal(toOwner.length, 1, "the form cannot be used to flood one inbox");
  assert.match(toOwner[0].body, /already have an account/);
  assert.match(toOwner[0].body, /Forgot password/);
  assert.match(toOwner[0].body, /If it was not you, you can ignore/);
  const toHalf = state.notices.filter((m) => m.to === "half@x.test");
  assert.equal(toHalf.length, 1);
  assert.match(toHalf[0].body, /did not finish verifying/);
});

test("a new account still gets its code, and the answer does not wait for the email", async () => {
  reset();
  const r = await quiet(() => post("/api/auth/register", form("new@x.test")));
  await settle();
  assert.equal(r.status, 201);
  assert.equal(state.created.length, 1);
  assert.deepEqual(state.otps, [{ userId: state.created[0]._id, purpose: "verify_signup" }]);
  assert.deepEqual(state.mails, [{ to: "new@x.test", purpose: "verify_signup" }]);
  assert.equal(r.json.userId, state.created[0]._id);
});

test("a taken username is refused the same way for every address, so it cannot test for an address", async () => {
  reset();
  state.usernameTaken.add("amina");
  state.users.set("taken@x.test", { _id: "a".repeat(24), name: "Brian", email: "taken@x.test", isVerified: true });
  const onExisting = await quiet(() => post("/api/auth/register", form("taken@x.test", { username: "amina" })));
  const onFresh = await quiet(() => post("/api/auth/register", form("fresh@x.test", { username: "amina" })));
  assert.equal(onExisting.status, 400);
  assert.deepEqual(onExisting, onFresh);
});

test("a broken email provider changes nothing about either answer", async () => {
  reset();
  state.mailFails = true;
  state.users.set("taken@x.test", { _id: "a".repeat(24), name: "Brian", email: "taken@x.test", isVerified: true });
  const existing = await quiet(() => post("/api/auth/register", form("taken@x.test")));
  const fresh = await quiet(() => post("/api/auth/register", form("fresh@x.test")));
  await settle();
  assert.equal(existing.status, 201);
  assert.equal(fresh.status, 201);
  assert.deepEqual(shape(existing), shape(fresh));
});

test("an id that leads nowhere looks exactly like a wrong code at verify-otp", async () => {
  reset();
  state.users.set("half@x.test", { _id: "b".repeat(24), name: "Cate", email: "half@x.test", isVerified: false });
  const real = await quiet(() => post("/api/auth/verify-otp", { userId: "b".repeat(24), code: "111111" }));
  const madeUp = await quiet(() => post("/api/auth/verify-otp", { userId: "c".repeat(24), code: "111111" }));
  assert.equal(madeUp.status, 400);
  assert.deepEqual(madeUp, real);
});

test("resend-otp gives one answer for a real pending account, a verified one and an id that leads nowhere", async () => {
  reset();
  state.users.set("half@x.test", { _id: "b".repeat(24), name: "Cate", email: "half@x.test", isVerified: false });
  state.users.set("done@x.test", { _id: "a".repeat(24), name: "Brian", email: "done@x.test", isVerified: true });
  const pending = await quiet(() => post("/api/auth/resend-otp", { userId: "b".repeat(24) }));
  const verified = await quiet(() => post("/api/auth/resend-otp", { userId: "a".repeat(24) }));
  const nowhere = await quiet(() => post("/api/auth/resend-otp", { userId: "d".repeat(24) }));
  await settle();
  assert.equal(pending.status, 200);
  assert.deepEqual(verified, pending);
  assert.deepEqual(nowhere, pending);
  assert.equal(state.otps.filter((o) => o.userId === "b".repeat(24)).length, 1, "only the real pending account got a code");
  assert.equal(state.otps.length, 1);
});
