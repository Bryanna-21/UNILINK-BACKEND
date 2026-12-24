"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const hex = (c) => c.repeat(24);
const ME = hex("a"), OTHER = hex("b"), CONV = hex("1");

const build = ({ raceOnce = false } = {}) => {
  const root = path.resolve(__dirname, "..");
  const stub = (rel, exports) => {
    const p = require.resolve(path.join(root, rel));
    require.cache[p] = { id: p, filename: p, loaded: true, exports };
  };
  const stored = [];
  const calls = { notify: 0, publish: 0 };
  let raceArmed = raceOnce;
  const conv = { _id: CONV, type: "direct", participantIds: [ME, OTHER], mutedBy: [], hiddenFor: [], save: async () => {} };
  let n = 0;
  stub("src/models/Message", {
    findOne: async (q) => {
      // The race: the first lookup finds nothing even though the other copy is about to be stored.
      if (raceArmed) { raceArmed = false; return null; }
      return stored.find((m) => m.conversationId === q.conversationId && m.senderId === q.senderId && m.clientId === q.clientId && q.clientId) || null;
    },
    create: async (fields) => {
      if (fields.clientId && stored.some((m) => m.conversationId === fields.conversationId && m.senderId === fields.senderId && m.clientId === fields.clientId)) {
        const err = new Error("E11000 duplicate key"); err.code = 11000; throw err;
      }
      n += 1;
      const doc = { _id: hex(String(n)), createdAt: new Date(), ...fields };
      stored.push(doc);
      return doc;
    },
  });
  stub("src/models/Conversation", { findById: async () => conv });
  stub("src/middleware/notifyUsers.middleware", () => { calls.notify += 1; });
  stub("src/services/realtime.service", { publishMessage: () => { calls.publish += 1; } });
  stub("src/services/people.service", { blockState: async () => ({ byMe: new Set(), byThem: new Set() }), nicknamesFor: async () => new Map() });
  const ctrlPath = require.resolve(path.join(root, "src/controllers/message.controller"));
  delete require.cache[ctrlPath];
  return { ctrl: require(ctrlPath), stored, calls };
};
const send = async (ctrl, body, me = ME) => {
  const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await ctrl.sendMessage({ user: { id: me }, params: { conversationId: CONV }, body }, res);
  return res;
};

test("the same message sent twice is stored once, and the second answer is the first message", async () => {
  const { ctrl, stored, calls } = build();
  const first = await send(ctrl, { text: "hello", clientId: "local-1-abc" });
  const second = await send(ctrl, { text: "hello", clientId: "local-1-abc" });
  assert.equal(first.code, 201);
  assert.equal(second.code, 200);
  assert.equal(stored.length, 1);
  assert.equal(second.body.data._id, first.body.data._id);
  assert.equal(calls.notify, 1, "the other person is notified once");
  assert.equal(calls.publish, 1);
});

test("different ids make different messages, and no id behaves as before", async () => {
  const { ctrl, stored } = build();
  await send(ctrl, { text: "one", clientId: "local-1" });
  await send(ctrl, { text: "two", clientId: "local-2" });
  await send(ctrl, { text: "three" });
  await send(ctrl, { text: "four" });
  assert.equal(stored.length, 4);
});

test("an unusable id is ignored rather than trusted", async () => {
  const { ctrl, stored } = build();
  for (const bad of ["x".repeat(65), "has space", "semi;colon", "", 42, null, { $ne: 1 }]) {
    const res = await send(ctrl, { text: "hi", clientId: bad });
    assert.equal(res.code, 201);
  }
  assert.equal(stored.length, 7);
  assert.ok(stored.every((m) => m.clientId === undefined));
});

test("the same id from a different person is a different message", async () => {
  const { ctrl, stored } = build();
  await send(ctrl, { text: "mine", clientId: "same-id" }, ME);
  const other = await send(ctrl, { text: "theirs", clientId: "same-id" }, OTHER);
  assert.equal(other.code, 201);
  assert.equal(stored.length, 2);
});

test("two copies arriving at the same moment still end up as one message and no error", async () => {
  // The first lookup finds nothing (the other copy is not stored yet), then the database refuses the duplicate.
  const { ctrl, stored } = build({ raceOnce: true });
  stored.push({ _id: hex("9"), conversationId: CONV, senderId: ME, clientId: "race-1", text: "already here", createdAt: new Date() });
  const res = await send(ctrl, { text: "already here", clientId: "race-1" });
  assert.equal(res.code, 200);
  assert.equal(res.body.data._id, hex("9"));
  assert.equal(stored.length, 1);
});
