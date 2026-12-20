"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const hex = (c) => c.repeat(24);
const ME = hex("a"), SAME = hex("b"), OTHER_UNI = hex("c"), GONE = hex("d"), BLOCKED = hex("e"), BLOCKED_OTHER_UNI = hex("f"), MISSING = hex("1");

const build = () => {
  const root = path.resolve(__dirname, "..");
  const stub = (rel, exports) => {
    const p = require.resolve(path.join(root, rel));
    require.cache[p] = { id: p, filename: p, loaded: true, exports };
  };
  const users = {
    [SAME]: { deletedAt: null },
    [OTHER_UNI]: { deletedAt: null },
    [GONE]: { deletedAt: new Date() },
    [BLOCKED]: { deletedAt: null },
    [BLOCKED_OTHER_UNI]: { deletedAt: null },
  };
  const created = [];
  stub("src/models/User", { findById: (id) => ({ select: async () => users[id] || null }) });
  stub("src/models/Conversation", { findOne: async () => null, create: async (doc) => { created.push(doc); return { _id: "conv1", ...doc }; } });
  stub("src/services/people.service", { eitherBlocked: async (a, b) => b === BLOCKED || b === BLOCKED_OTHER_UNI });
  const ctrlPath = require.resolve(path.join(root, "src/controllers/message.controller"));
  delete require.cache[ctrlPath];
  return { ctrl: require(ctrlPath), created };
};
const start = async (ctrl, otherUserId) => {
  const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await ctrl.startConversation({ body: { otherUserId }, user: { id: ME } }, res);
  return res;
};

test("a person at your own university can be messaged", async () => {
  const { ctrl, created } = build();
  const res = await start(ctrl, SAME);
  assert.equal(res.code, 201);
  assert.equal(created.length, 1);
});

test("someone at another university can be messaged too (messaging is open across universities)", async () => {
  const { ctrl, created } = build();
  const res = await start(ctrl, OTHER_UNI);
  assert.equal(res.code, 201);
  assert.equal(created.length, 1);
  assert.deepEqual(created[0].participantIds.sort(), [ME, OTHER_UNI].sort());
});

test("deleted and missing accounts are still 'User not found'", async () => {
  const { ctrl } = build();
  for (const id of [GONE, MISSING]) {
    const res = await start(ctrl, id);
    assert.equal(res.code, 404, id);
    assert.equal(res.body.message, "User not found");
  }
});

test("a block is never revealed: blocked people stay 'User not found', at any university", async () => {
  const { ctrl, created } = build();
  for (const id of [BLOCKED, BLOCKED_OTHER_UNI]) {
    const res = await start(ctrl, id);
    assert.equal(res.code, 404, id);
    assert.equal(res.body.message, "User not found");
  }
  assert.equal(created.length, 0);
});

test("you cannot message yourself and bad ids are rejected", async () => {
  const { ctrl } = build();
  assert.equal((await start(ctrl, ME)).code, 400);
  assert.equal((await start(ctrl, "not-an-id")).code, 400);
});
