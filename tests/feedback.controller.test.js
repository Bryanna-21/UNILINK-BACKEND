"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");

// The real controller with the database and the socket replaced by in-memory fakes, so this checks who can send,
// who can read what, and exactly what is stored and emitted.
const state = { rows: [], users: new Map(), audits: [], emitted: [], clash: 0, seq: 0 };
const stub = (rel, exports) => {
  const file = require.resolve(rel);
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
const matches = (row, filter) => Object.entries(filter).every(([k, v]) => String(row[k]) === String(v));
const cursor = (rows) => {
  const c = { _rows: rows, sort: () => c, skip: (n) => ((c._rows = c._rows.slice(n)), c), limit: (n) => ((c._rows = c._rows.slice(0, n)), c), select: () => c, lean: async () => c._rows.map((r) => ({ ...r })) };
  return c;
};
stub("../src/models/Feedback", {
  create: async (doc) => {
    if (state.clash > 0) { state.clash -= 1; const e = new Error("dup"); e.code = 11000; throw e; }
    const row = { _id: "f" + String(++state.seq).padStart(23, "0"), createdAt: new Date("2026-11-22T10:00:00Z"), status: "new", handledBy: null, handledAt: null, ...doc };
    state.rows.push(row);
    return { ...row };
  },
  find: (filter) => cursor(state.rows.filter((r) => matches(r, filter)).sort((a, b) => b.createdAt - a.createdAt)),
  countDocuments: async (filter) => state.rows.filter((r) => matches(r, filter)).length,
  aggregate: async ([{ $match }]) => {
    const g = {};
    for (const r of state.rows.filter((x) => matches(x, $match))) g[r.status] = (g[r.status] || 0) + 1;
    return Object.entries(g).map(([_id, n]) => ({ _id, n }));
  },
  findOne: (filter) => ({ select: () => ({ lean: async () => { const r = state.rows.find((x) => matches(x, filter)); return r ? { ...r } : null; } }) }),
  findOneAndUpdate: (filter, update) => ({ lean: async () => { const r = state.rows.find((x) => matches(x, filter)); if (!r) return null; Object.assign(r, update.$set); return { ...r }; } }),
});
stub("../src/models/User", {
  findById: (id) => ({ select: async () => (state.users.has(String(id)) ? { _id: String(id), ...state.users.get(String(id)) } : null) }),
  find: (filter) => ({ select: () => ({ lean: async () => [...state.users.entries()].filter(([id]) => (filter._id.$in ? filter._id.$in.includes(id) : filter._id === id)).map(([id, u]) => ({ _id: id, name: u.name })) }) }),
});
stub("../src/models/AuditLog", { create: async (doc) => { state.audits.push(doc); } });
stub("../src/socket", { emitToStaff: (event, payload) => state.emitted.push({ event, payload }) });
const ctrl = require("../src/controllers/feedback.controller");

const id = (n) => String(n).padStart(24, "0");
const [S1, S2, A_UNI1, A_UNI2, A_PLATFORM, SUPER, GONE] = [1, 2, 3, 4, 5, 6, 7].map(id);
function reset() {
  Object.assign(state, { rows: [], audits: [], emitted: [], clash: 0, seq: 0 });
  state.users = new Map([
    [S1, { role: "student", universityId: "uni1", name: "Amina" }],
    [S2, { role: "student", universityId: "uni2", name: "Brian" }],
    [A_UNI1, { role: "admin", universityId: "uni1", email: "a1@x.test", name: "Admin One" }],
    [A_UNI2, { role: "admin", universityId: "uni2", email: "a2@x.test", name: "Admin Two" }],
    [A_PLATFORM, { role: "admin", universityId: null, email: "ap@x.test", name: "Platform" }],
    [SUPER, { role: "superadmin", universityId: null, email: "s@x.test", name: "Super" }],
    [GONE, { role: "student", universityId: "uni1", name: "Deleted User", deletedAt: new Date() }],
  ]);
}
const call = async (handler, { user, body = {}, query = {}, params = {} }) => {
  const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  await handler({ user: { id: user }, body, query, params, method: "X", originalUrl: "/x" }, res);
  return res;
};
const report = { category: "bug", message: "The feed freezes when I open a video.", context: { platform: "android", appVersion: "0.2.0", screen: "campus" } };
const send = (user, over = {}) => call(ctrl.create, { user, body: { ...report, ...over } });

test("a signed-in person sends a report: they get a reference code and nothing else back", async () => {
  reset();
  const res = await send(S1);
  assert.equal(res.statusCode, 201);
  assert.match(res.body.data.reference, /^FB-[A-Z0-9]{8}$/);
  assert.deepEqual(Object.keys(res.body.data).sort(), ["createdAt", "reference"]);
  assert.ok(!JSON.stringify(res.body).includes("freezes"), "the text is not echoed back");
});

test("what is stored: the account and university come from the server, never from the request", async () => {
  reset();
  await send(S1, { userId: S2, universityId: "uni2", status: "closed", handledBy: "x" });
  const row = state.rows[0];
  assert.equal(row.userId, S1);
  assert.equal(row.universityId, "uni1");
  assert.equal(row.status, "new");
  assert.equal(row.handledBy, null);
  assert.deepEqual(row.context, { platform: "android", appVersion: "0.2.0", screen: "campus", userAgent: "" });
});

test("bad reports are refused with 400 and nothing is stored or announced", async () => {
  reset();
  for (const over of [{ category: "nope" }, { message: "short" }, { message: undefined }, { category: { $ne: null } }]) {
    const res = await send(S1, over);
    assert.equal(res.statusCode, 400, JSON.stringify(over));
  }
  assert.equal((await call(ctrl.create, { user: S1, body: "text" })).statusCode, 400);
  assert.equal(state.rows.length, 0);
  assert.equal(state.emitted.length, 0);
});

test("a deleted or unknown account cannot send", async () => {
  reset();
  assert.equal((await send(GONE)).statusCode, 401);
  assert.equal((await send(id(99))).statusCode, 401);
  assert.equal(state.rows.length, 0);
});

test("administrators and superadmins are told live, but only that something arrived: no text, no university, no person", async () => {
  reset();
  await send(S1, { message: "My phone number is 0700 000 000, please call me." });
  assert.equal(state.emitted.length, 1);
  assert.equal(state.emitted[0].event, "feedback:new");
  assert.deepEqual(Object.keys(state.emitted[0].payload), ["id"]);
});

test("a clash of the random code is retried; a database failure is a plain 500 that leaks nothing", async () => {
  reset();
  state.clash = 2;
  assert.equal((await send(S1)).statusCode, 201);
  reset();
  state.clash = 3;
  assert.equal((await send(S1)).statusCode, 500);
  const orig = require("../src/models/Feedback").create;
  require("../src/models/Feedback").create = async () => { throw new Error("mongo exploded at 10.0.0.5"); };
  const res = await send(S1);
  require("../src/models/Feedback").create = orig;
  assert.equal(res.statusCode, 500);
  assert.ok(!JSON.stringify(res.body).includes("10.0.0.5"));
});

async function seed() {
  reset();
  await send(S1, { message: "Report from university one A" });
  await send(S1, { message: "Report from university one B", category: "idea" });
  await send(S2, { message: "Report from university two A" });
}

test("an assigned admin reads only their own university's reports; platform admin and superadmin read all", async () => {
  await seed();
  const mine = await call(ctrl.list, { user: A_UNI1 });
  assert.equal(mine.body.total, 2);
  assert.ok(mine.body.data.every((r) => r.universityId === "uni1"));
  assert.deepEqual(mine.body.counts, { new: 2, seen: 0, closed: 0 }, "the counts are scoped too");
  assert.equal((await call(ctrl.list, { user: A_UNI2 })).body.total, 1);
  assert.equal((await call(ctrl.list, { user: A_PLATFORM })).body.total, 3);
  assert.equal((await call(ctrl.list, { user: SUPER })).body.total, 3);
});

test("students cannot read or change reports", async () => {
  await seed();
  assert.equal((await call(ctrl.list, { user: S1 })).statusCode, 403);
  assert.equal((await call(ctrl.update, { user: S1, params: { id: state.rows[0]._id }, body: { status: "closed" } })).statusCode, 403);
  assert.equal(state.rows[0].status, "new");
});

test("the list shows plain text and the reporter's name, and a deleted reporter reads as Deleted User", async () => {
  await seed();
  state.users.delete(S2);
  const res = await call(ctrl.list, { user: SUPER });
  const two = res.body.data.find((r) => r.message.includes("two"));
  assert.equal(two.reporterName, "Deleted User");
  assert.equal(res.body.data.find((r) => r.message.includes("one A")).reporterName, "Amina");
  assert.deepEqual(Object.keys(res.body.data[0]).sort(), ["category", "context", "createdAt", "handledAt", "id", "message", "reference", "reporterId", "reporterName", "status", "universityId"]);
});

test("filtering by status, and a bad status is a 400", async () => {
  await seed();
  state.rows[0].status = "closed";
  assert.equal((await call(ctrl.list, { user: SUPER, query: { status: "closed" } })).body.total, 1);
  assert.equal((await call(ctrl.list, { user: SUPER, query: { status: "new" } })).body.total, 2);
  assert.equal((await call(ctrl.list, { user: SUPER, query: { status: "open" } })).statusCode, 400);
});

test("an admin can mark a report seen or closed; it is recorded and audited", async () => {
  await seed();
  const target = state.rows[0];
  const res = await call(ctrl.update, { user: A_UNI1, params: { id: target._id }, body: { status: "seen" } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.status, "seen");
  assert.equal(target.handledBy, A_UNI1);
  assert.ok(target.handledAt instanceof Date);
  assert.equal(state.audits.length, 1);
  assert.equal(state.audits[0].action, "FEEDBACK_STATUS");
  assert.deepEqual(JSON.parse(state.audits[0].details), { from: "new", to: "seen", reference: target.reference });
});

test("a report from another university answers 404 to an assigned admin, exactly like one that does not exist", async () => {
  await seed();
  const other = state.rows.find((r) => r.universityId === "uni2");
  const foreign = await call(ctrl.update, { user: A_UNI1, params: { id: other._id }, body: { status: "closed" } });
  const missing = await call(ctrl.update, { user: A_UNI1, params: { id: id(12345) }, body: { status: "closed" } });
  assert.equal(foreign.statusCode, 404);
  assert.deepEqual(foreign.body, missing.body);
  assert.equal(other.status, "new");
  assert.equal(state.audits.length, 0);
  assert.equal((await call(ctrl.update, { user: A_PLATFORM, params: { id: other._id }, body: { status: "closed" } })).statusCode, 200);
});

test("update: a bad id or a bad status is a 400 and changes nothing", async () => {
  await seed();
  assert.equal((await call(ctrl.update, { user: SUPER, params: { id: "not-an-id" }, body: { status: "closed" } })).statusCode, 400);
  assert.equal((await call(ctrl.update, { user: SUPER, params: { id: { $ne: null } }, body: { status: "closed" } })).statusCode, 400);
  assert.equal((await call(ctrl.update, { user: SUPER, params: { id: state.rows[0]._id }, body: { status: "deleted" } })).statusCode, 400);
  assert.ok(state.rows.every((r) => r.status === "new"));
});
