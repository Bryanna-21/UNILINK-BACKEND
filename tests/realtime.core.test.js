"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createRealtime, MAX_LIVE_RECIPIENTS, PREVIEW_LENGTH } = require("../src/services/realtime.core");

const silent = { error: () => {} };

function build({ online = [], rows = [], actor = { name: "Amina", avatarUrl: "https://img/a.png" }, emitFails = false, rowsFail = false } = {}) {
  const sent = [];
  const calls = { actor: 0, rows: [] };
  const rt = createRealtime({
    isUserOnline: (id) => online === "all" || online.includes(id),
    emitToUser: (id, event, payload) => {
      if (emitFails) throw new Error("socket broke");
      sent.push({ id, event, payload });
      return true;
    },
    loadActor: async () => { calls.actor += 1; return actor; },
    loadUnreadRows: async (id) => {
      calls.rows.push(id);
      if (rowsFail) throw new Error("db broke");
      return rows;
    },
    log: silent,
  });
  return { rt, sent, calls };
}
const row = { type: "post_like", title: "Amina liked your post", message: "hi", link: "/post/p1", actorId: "64b0000000000000000000a1" };

test("people who are offline cost nothing: no actor lookup, no count query, no emit", async () => {
  const { rt, sent, calls } = build({ online: [] });
  const told = await rt.notificationsCreated({ created: [{ recipientId: "u1", id: "n1" }], row });
  assert.equal(told, 0);
  assert.equal(sent.length, 0);
  assert.equal(calls.actor, 0);
  assert.equal(calls.rows.length, 0);
});

test("an online person gets the notification (with who did it and its tab) and then fresh badge counts", async () => {
  const { rt, sent } = build({ online: ["u1"], rows: [{ _id: "post_like", n: 2 }, { _id: "new_follower", n: 1 }] });
  const told = await rt.notificationsCreated({ created: [{ recipientId: "u1", id: "n1", createdAt: "2026-11-22T10:00:00.000Z" }], row });
  assert.equal(told, 1);
  assert.equal(sent[0].event, "notification:new");
  assert.deepEqual(sent[0].payload, {
    id: "n1", type: "post_like", category: "activity", title: "Amina liked your post", message: "hi", link: "/post/p1",
    createdAt: "2026-11-22T10:00:00.000Z", actorName: "Amina", actorAvatarUrl: "https://img/a.png",
  });
  assert.equal(sent[1].event, "notification:count");
  assert.equal(sent[1].payload.unreadCount, 3);
  assert.deepEqual(sent[1].payload.counts, { all: 3, followers: 1, activity: 2, mentions: 0, updates: 0 });
});

test("only the person it is for is addressed", async () => {
  const { rt, sent } = build({ online: "all" });
  await rt.notificationsCreated({ created: [{ recipientId: "u1", id: "n1" }, { recipientId: "u2", id: "n2" }], row });
  assert.deepEqual([...new Set(sent.map((s) => s.id))].sort(), ["u1", "u2"]);
  assert.equal(sent.filter((s) => s.id === "u1" && s.event === "notification:new")[0].payload.id, "n1");
  assert.equal(sent.filter((s) => s.id === "u2" && s.event === "notification:new")[0].payload.id, "n2");
});

test("a fan-out looks the actor up once, and only the people who are online are counted", async () => {
  const { rt, sent, calls } = build({ online: ["u1", "u3"] });
  await rt.notificationsCreated({ created: ["u1", "u2", "u3"].map((recipientId) => ({ recipientId, id: "n" + recipientId })), row });
  assert.equal(calls.actor, 1);
  assert.deepEqual(calls.rows.sort(), ["u1", "u3"]);
  assert.equal(sent.filter((s) => s.event === "notification:new").length, 2);
});

test("a huge fan-out is capped", async () => {
  const { rt, sent } = build({ online: "all" });
  const created = Array.from({ length: MAX_LIVE_RECIPIENTS + 50 }, (_, i) => ({ recipientId: "u" + i, id: "n" + i }));
  const told = await rt.notificationsCreated({ created, row });
  assert.equal(told, MAX_LIVE_RECIPIENTS);
  assert.equal(sent.filter((s) => s.event === "notification:new").length, MAX_LIVE_RECIPIENTS);
});

test("a broken socket never throws out of it", async () => {
  const { rt } = build({ online: ["u1"], emitFails: true });
  await assert.doesNotReject(rt.notificationsCreated({ created: [{ recipientId: "u1", id: "n1" }], row }));
  await assert.doesNotReject(rt.countsChanged("u1"));
  await assert.doesNotReject(rt.messageCreated({ recipientIds: ["u1"], conversationId: "c", messageId: "m", senderId: "s", text: "x" }));
});

test("a failing count query does not stop the notification, or the next person", async () => {
  const { rt, sent } = build({ online: "all", rowsFail: true });
  const told = await rt.notificationsCreated({ created: [{ recipientId: "u1", id: "n1" }, { recipientId: "u2", id: "n2" }], row });
  assert.equal(told, 2);
  assert.equal(sent.filter((s) => s.event === "notification:new").length, 2);
  assert.equal(sent.filter((s) => s.event === "notification:count").length, 0);
});

test("a person who no longer exists simply has no name or photo", async () => {
  const { rt, sent } = build({ online: ["u1"], actor: null });
  await rt.notificationsCreated({ created: [{ recipientId: "u1", id: "n1" }], row });
  assert.equal(sent[0].payload.actorName, null);
  assert.equal(sent[0].payload.actorAvatarUrl, null);
});

test("a row without an id (nothing returned by the database) still goes out, with a null id", async () => {
  const { rt, sent } = build({ online: ["u1"] });
  await rt.notificationsCreated({ created: [{ recipientId: "u1" }], row });
  assert.equal(sent[0].payload.id, null);
});

test("mark read: only an online person's devices are told, with the current counts", async () => {
  const off = build({ online: [] });
  assert.equal(await off.rt.countsChanged("u1"), 0);
  assert.equal(off.sent.length, 0);
  const on = build({ online: ["u1"], rows: [{ _id: "mention", n: 4 }] });
  assert.equal(await on.rt.countsChanged("u1"), 1);
  assert.equal(on.sent[0].event, "notification:count");
  assert.equal(on.sent[0].payload.counts.mentions, 4);
});

test("a direct message reaches the other person's open devices as a short preview, never the sender", async () => {
  const { rt, sent } = build({ online: ["u1", "u2"] });
  const long = "x".repeat(200);
  const told = await rt.messageCreated({ recipientIds: ["u1", "u2"], conversationId: "c1", messageId: "m1", senderId: "u2", text: `  ${long}  `, createdAt: "t" });
  assert.equal(told, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, "u1");
  assert.equal(sent[0].event, "message:new");
  assert.equal(sent[0].payload.preview.length, PREVIEW_LENGTH + 3);
  assert.deepEqual(Object.keys(sent[0].payload).sort(), ["conversationId", "createdAt", "messageId", "preview", "senderId"]);
});

test("a message to someone who is offline sends nothing", async () => {
  const { rt, sent } = build({ online: [] });
  assert.equal(await rt.messageCreated({ recipientIds: ["u1"], conversationId: "c", messageId: "m", senderId: "s", text: "hi" }), 0);
  assert.equal(sent.length, 0);
});
