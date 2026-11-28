"use strict";
// The real app and routes over real HTTP: an administrator's password alone must never give a token.
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret-with-enough-different-characters-123456";
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const bcryptjs = require("bcryptjs");

const state = { users: new Map(), otps: [], mails: [], mailFails: false, validCode: "424242" };
const otpUtil = require("../src/utils/otp.util");
otpUtil.createOtp = async (userId, purpose) => { state.otps.push({ userId, purpose }); return state.validCode; };
otpUtil.verifyOtp = async (userId, purpose, code) => purpose === "login_2fa" && code === state.validCode && state.otps.some((o) => o.userId === userId && o.purpose === purpose);
otpUtil.sendOtpEmail = async (to, code, purpose) => { if (state.mailFails) throw new Error("mail down"); state.mails.push({ to, purpose }); };
const User = require("../src/models/User");
User.findOne = async (q) => state.users.get(String(q.email).toLowerCase()) || null;
User.findById = async (id) => [...state.users.values()].find((u) => String(u._id) === String(id)) || null;

const app = require("../src/app");
let server, base;
test.before(async () => { server = http.createServer(app); await new Promise((r) => server.listen(0, "127.0.0.1", r)); base = `http://127.0.0.1:${server.address().port}`; });
test.after(() => new Promise((r) => server.close(r)));

const PASSWORD = "Tr1cky-horse-9";
const HASH = bcryptjs.hashSync(PASSWORD, 4);
let n = 0;
async function post(path, body) {
  const res = await fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": `192.0.2.${(n += 1)}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
  let json = null; try { json = await res.json(); } catch { /* not json */ }
  return { status: res.status, json };
}
const quiet = async (fn) => { const w = console.warn, l = console.log, e = console.error; console.warn = console.log = console.error = () => {}; try { return await fn(); } finally { console.warn = w; console.log = l; console.error = e; } };
function person(role, over = {}) {
  const id = { student: "a", lecturer: "b", admin: "c", superadmin: "d" }[role].repeat(24);
  const u = { _id: id, name: `${role} person`, email: `${role}@x.test`, password: HASH, role, isVerified: true, tokenVersion: 0, ...over };
  state.users.set(u.email, u);
  return u;
}
const reset = () => { state.users.clear(); state.otps = []; state.mails = []; state.mailFails = false; delete process.env.STAFF_2FA; delete process.env.STAFF_2FA_ROLES; };
const login = (role) => quiet(() => post("/api/auth/login", { email: `${role}@x.test`, password: PASSWORD }));

test("an administrator's correct password gives a code request, never a token", async () => {
  reset(); person("admin");
  const r = await login("admin");
  assert.equal(r.status, 200);
  assert.equal(r.json.requiresTwoFactor, true);
  assert.equal(r.json.token, undefined);
  assert.equal(r.json.user, undefined);
  assert.equal(r.json.userId, "c".repeat(24));
  assert.deepEqual(state.mails, [{ to: "admin@x.test", purpose: "login_2fa" }]);
});

test("the same for a superadmin; students and lecturers still sign in with the password alone", async () => {
  reset(); person("superadmin"); person("student"); person("lecturer");
  assert.equal((await login("superadmin")).json.requiresTwoFactor, true);
  for (const role of ["student", "lecturer"]) {
    const r = await login(role);
    assert.equal(r.status, 200);
    assert.ok(r.json.token, role);
    assert.equal(r.json.requiresTwoFactor, undefined, role);
  }
});

test("a wrong password is refused as before, before any code is sent", async () => {
  reset(); person("admin");
  const r = await quiet(() => post("/api/auth/login", { email: "admin@x.test", password: "wrong-password-1" }));
  assert.equal(r.status, 400);
  assert.equal(r.json.message, "Invalid email or password");
  assert.equal(state.mails.length, 0);
});

test("the right code completes the sign-in; a wrong one does not", async () => {
  reset(); person("admin");
  const first = await login("admin");
  const wrong = await quiet(() => post("/api/auth/verify-login-otp", { userId: first.json.userId, code: "000000" }));
  assert.equal(wrong.status, 400);
  assert.equal(wrong.json.message, "Invalid or expired code");
  assert.equal(wrong.json.token, undefined);
  const ok = await quiet(() => post("/api/auth/verify-login-otp", { userId: first.json.userId, code: state.validCode }));
  assert.equal(ok.status, 200);
  assert.ok(ok.json.token);
  assert.equal(ok.json.user.role, "admin");
});

test("if the code cannot be emailed, the administrator is told to retry and gets no token", async () => {
  reset(); person("admin"); state.mailFails = true;
  const r = await login("admin");
  assert.equal(r.status, 502);
  assert.equal(r.json.token, undefined);
});

test("STAFF_2FA=off lets administrators in with the password alone, so a mail outage cannot lock everyone out", async () => {
  reset(); person("admin"); process.env.STAFF_2FA = "off";
  const r = await login("admin");
  assert.equal(r.status, 200);
  assert.ok(r.json.token);
  assert.equal(state.mails.length, 0);
});

test("STAFF_2FA_ROLES can add lecturers; a student who switched it on needs it too", async () => {
  reset(); person("lecturer"); person("student", { twoFactorEnabled: true }); process.env.STAFF_2FA_ROLES = "admin,superadmin,lecturer";
  assert.equal((await login("lecturer")).json.requiresTwoFactor, true);
  assert.equal((await login("student")).json.requiresTwoFactor, true);
});

test("verify-login-otp: an id that leads nowhere, or a removed or deleted account, looks exactly like a wrong code", async () => {
  reset(); person("admin");
  const first = await login("admin");
  const wrong = await quiet(() => post("/api/auth/verify-login-otp", { userId: first.json.userId, code: "111111" }));
  const nowhere = await quiet(() => post("/api/auth/verify-login-otp", { userId: "e".repeat(24), code: "111111" }));
  assert.deepEqual(nowhere, wrong);
  state.users.get("admin@x.test").removedAt = new Date();
  const removed = await quiet(() => post("/api/auth/verify-login-otp", { userId: first.json.userId, code: state.validCode }));
  assert.equal(removed.status, 400);
  assert.equal(removed.json.token, undefined);
  state.users.get("admin@x.test").removedAt = undefined;
  state.users.get("admin@x.test").deletedAt = new Date();
  const deleted = await quiet(() => post("/api/auth/verify-login-otp", { userId: first.json.userId, code: state.validCode }));
  assert.equal(deleted.status, 400);
  assert.equal(deleted.json.token, undefined);
});
