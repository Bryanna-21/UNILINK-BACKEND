"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");

// notifyUsers must hand the live channel exactly the rows that were really created, and nothing else.
const state = { published: [], alreadyThere: new Set(), publishThrows: false };
const stub = (rel, exports) => {
  const file = require.resolve(rel);
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
let seq = 0;
stub("../src/models/UserNotification", {
  insertMany: async (rows) => rows.map((r) => ({ ...r, _id: "id" + ++seq, createdAt: new Date("2026-11-22T10:00:00Z") })),
  updateOne: async (filter) => {
    const key = `${filter.recipientId}|${filter.type}|${filter.actorId}|${filter.postId}`;
    if (state.alreadyThere.has(key)) return { upsertedCount: 0, upsertedId: null };
    state.alreadyThere.add(key);
    return { upsertedCount: 1, upsertedId: "up" + ++seq };
  },
});
stub("../src/models/User", { find: () => ({ select: async () => [] }) });
stub("../src/services/push.service", { sendToTokens: async () => {} });
stub("../src/services/realtime.service", {
  publishNotifications: (args) => {
    if (state.publishThrows) throw new Error("live channel broke");
    state.published.push(args);
  },
});
const notifyUsers = require("../src/middleware/notifyUsers.middleware");
const reset = () => { state.published = []; state.alreadyThere = new Set(); state.publishThrows = false; };

test("a plain notification is published live with the id the database gave each recipient", async () => {
  reset();
  await notifyUsers({ recipientIds: ["a", "b"], type: "grade_posted", title: "Grade", message: "m", link: "/x" });
  assert.equal(state.published.length, 1);
  const { created, row } = state.published[0];
  assert.deepEqual(created.map((c) => c.recipientId), ["a", "b"]);
  assert.ok(created.every((c) => /^id\d+$/.test(c.id)));
  assert.equal(created[0].createdAt, "2026-11-22T10:00:00.000Z");
  assert.deepEqual(row, { type: "grade_posted", title: "Grade", message: "m", link: "/x", actorId: null });
});

test("push-only notifications (new messages) are never published as notifications", async () => {
  reset();
  await notifyUsers({ recipientIds: "a", type: "new_message", inApp: false, title: "New message", message: "secret text", link: "/messages/c1" });
  assert.equal(state.published.length, 0);
});

test("dedupe: the first like is published, the repeat is not", async () => {
  reset();
  const like = () => notifyUsers({ recipientIds: ["a"], type: "post_like", title: "t", actorId: "u1", postId: "p1", dedupe: true });
  await like();
  assert.equal(state.published.length, 1);
  assert.match(state.published[0].created[0].id, /^up\d+$/);
  assert.equal(state.published[0].row.actorId, "u1");
  await like();
  assert.equal(state.published.length, 1, "a repeat adds no new row, so nothing new goes out");
});

test("if the live channel breaks, the notification itself still succeeds", async () => {
  reset();
  state.publishThrows = true;
  await assert.doesNotReject(notifyUsers({ recipientIds: ["a"], type: "grade_posted", title: "t" }));
});
