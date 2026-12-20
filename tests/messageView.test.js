"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { statusFor, viewMessage } = require("../src/services/messageView");

const direct = { type: "direct", participantIds: ["a", "b"] };
const group = { type: "group", participantIds: ["a", "b", "c"] };
const msg = (extra = {}) => ({ senderId: "a", text: "hi", readBy: ["a"], deliveredTo: [], reactions: [], ...extra });

test("status in a direct chat: sent, then delivered, then read", () => {
  assert.equal(statusFor(msg(), direct), "sent");
  assert.equal(statusFor(msg({ deliveredTo: ["b"] }), direct), "delivered");
  assert.equal(statusFor(msg({ deliveredTo: ["b"], readBy: ["a", "b"] }), direct), "read");
  assert.equal(statusFor(msg({ readBy: ["a", "b"] }), direct), "read", "read implies delivered even if the delivery mark is missing");
});

test("status in a group needs every other member", () => {
  assert.equal(statusFor(msg({ deliveredTo: ["b"] }), group), "sent");
  assert.equal(statusFor(msg({ deliveredTo: ["b", "c"] }), group), "delivered");
  assert.equal(statusFor(msg({ deliveredTo: ["b", "c"], readBy: ["a", "b"] }), group), "delivered");
  assert.equal(statusFor(msg({ readBy: ["a", "b", "c"] }), group), "read");
  assert.equal(statusFor(msg({ deliveredTo: ["c"], readBy: ["a", "b"] }), group), "delivered");
});

test("course and self chats do not get per-person status", () => {
  assert.equal(statusFor(msg({ readBy: ["a", "b"] }), { type: "course", participantIds: ["a", "b"] }), "sent");
  assert.equal(statusFor(msg(), { type: "self", participantIds: ["a"] }), "sent");
  assert.equal(statusFor(msg(), null), "sent");
});

test("an unsent message loses its words, file and reactions but keeps its place", () => {
  const v = viewMessage(
    msg({ unsentAt: new Date(), text: "secret", fileUrl: "http://x/y.png", reactions: [{ userId: "b", emoji: "👍" }] }),
    { me: "b", conversation: direct }
  );
  assert.equal(v.unsent, true);
  assert.equal(v.text, "");
  assert.equal(v.fileUrl, null);
  assert.deepEqual(v.reactions, []);
});

test("a normal message is not marked unsent", () => {
  const v = viewMessage(msg(), { me: "b", conversation: direct });
  assert.equal("unsent" in v, false);
  assert.equal(v.text, "hi");
});

test("sender name and username travel with the message; unknown senders are safe", () => {
  const people = { a: { name: "Amina", username: "amina_k" } };
  const v = viewMessage(msg(), { me: "b", conversation: direct, people });
  assert.equal(v.senderName, "Amina");
  assert.equal(v.senderUsername, "amina_k");
  const u = viewMessage(msg({ senderId: "zzz" }), { me: "b", conversation: direct, people });
  assert.equal(u.senderName, "Unknown user");
  assert.equal(u.senderUsername, null);
});

test("only the sender sees a delivery status", () => {
  assert.equal(viewMessage(msg(), { me: "a", conversation: direct }).status, "sent");
  assert.equal("status" in viewMessage(msg(), { me: "b", conversation: direct }), false);
});

test("private bookkeeping is never sent on: who hid it and who received it", () => {
  const v = viewMessage(msg({ hiddenFor: ["b"], deliveredTo: ["b"] }), { me: "a", conversation: direct });
  assert.equal("hiddenFor" in v, false);
  assert.equal("deliveredTo" in v, false);
});

test("works on a database document (toObject) as well as a plain object", () => {
  const doc = { toObject: () => msg({ text: "from doc" }) };
  assert.equal(viewMessage(doc, { me: "a", conversation: direct }).text, "from doc");
});
