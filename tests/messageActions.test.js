"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const hex = (c) => c.repeat(24);
const ME = hex("a"), OTHER = hex("b"), STRANGER = hex("c"), CONV = hex("1"), M1 = hex("2"), M2 = hex("3"), M3 = hex("4"), NOPE = hex("9");

class Doc {
  constructor(fields) { Object.assign(this, fields); }
  async save() { this.saves = (this.saves || 0) + 1; return this; }
  toObject() { const o = {}; for (const k of Object.keys(this)) if (k !== "saves") o[k] = this[k]; return o; }
}

const matches = (d, f) =>
  d.conversationId === f.conversationId &&
  (!f.hiddenFor || !(d.hiddenFor || []).includes(f.hiddenFor.$ne)) &&
  (!f.createdAt || d.createdAt > f.createdAt.$gt);

const build = ({ messages = [], conversation = {}, users = [] } = {}) => {
  const root = path.resolve(__dirname, "..");
  const stub = (rel, exports) => {
    const p = require.resolve(path.join(root, rel));
    require.cache[p] = { id: p, filename: p, loaded: true, exports };
  };
  const calls = { updateMany: [], updateOne: [], notify: [], publish: [] };
  const msgDocs = messages.map((m) => new Doc({ conversationId: CONV, readBy: [], deliveredTo: [], hiddenFor: [], reactions: [], ...m }));
  const conv = new Doc({
    _id: CONV, type: "direct", participantIds: [ME, OTHER], pinnedBy: [], mutedBy: [], hiddenFor: [], clearedAt: [], ...conversation,
  });
  stub("src/models/Message", {
    findOne: async (q) => msgDocs.find((d) => String(d._id) === String(q._id) && d.conversationId === q.conversationId) || null,
    find: (filter) => ({ sort: async () => msgDocs.filter((d) => matches(d, filter)).sort((a, b) => a.createdAt - b.createdAt) }),
    updateMany: async (q, u) => { calls.updateMany.push({ q, u }); return {}; },
    updateOne: async (q, u) => {
      calls.updateOne.push({ q, u });
      const d = msgDocs.find((x) => String(x._id) === String(q._id) && x.conversationId === q.conversationId);
      if (!d) return { matchedCount: 0 };
      if (u.$addToSet && u.$addToSet.hiddenFor && !d.hiddenFor.includes(u.$addToSet.hiddenFor)) d.hiddenFor.push(u.$addToSet.hiddenFor);
      return { matchedCount: 1 };
    },
    create: async (fields) => { const d = new Doc({ _id: hex("7"), createdAt: new Date(), ...fields }); msgDocs.push(d); return d; },
  });
  stub("src/models/Conversation", { findById: async (id) => (String(id) === CONV ? conv : null) });
  stub("src/models/User", { find: () => ({ select: () => ({ lean: async () => users }) }) });
  stub("src/middleware/notifyUsers.middleware", (args) => { calls.notify.push(args); });
  stub("src/services/realtime.service", { publishMessage: (args) => { calls.publish.push(args); } });
  stub("src/services/people.service", { blockState: async () => ({ byMe: new Set(), byThem: new Set() }), nicknamesFor: async () => new Map() });
  const ctrlPath = require.resolve(path.join(root, "src/controllers/message.controller"));
  delete require.cache[ctrlPath];
  return { ctrl: require(ctrlPath), msgDocs, conv, calls };
};

const run = async (handler, { me = ME, params = {}, body = {} } = {}) => {
  const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await handler({ user: { id: me }, params: { conversationId: CONV, ...params }, body }, res);
  return res;
};

const t0 = new Date("2026-12-01T10:00:00Z");
const at = (mins) => new Date(t0.getTime() + mins * 60000);

// ---------- unsend ----------
test("unsend: the sender takes a message back; it keeps its place but loses words, file and reactions", async () => {
  const { ctrl, msgDocs } = build({ messages: [{ _id: M1, senderId: ME, text: "oops", fileUrl: "http://x/f.png", reactions: [{ userId: OTHER, emoji: "👍" }], createdAt: at(1) }] });
  const res = await run(ctrl.unsendMessage, { params: { messageId: M1 } });
  assert.equal(res.code, 200);
  assert.equal(res.body.data.unsent, true);
  assert.equal(res.body.data.text, "");
  assert.equal(msgDocs[0].text, "");
  assert.equal(msgDocs[0].fileUrl, undefined);
  assert.deepEqual(msgDocs[0].reactions, []);
  assert.ok(msgDocs[0].unsentAt instanceof Date);
});

test("unsend: only the sender can; nothing changes for anyone else's attempt", async () => {
  const { ctrl, msgDocs } = build({ messages: [{ _id: M1, senderId: OTHER, text: "mine not yours", createdAt: at(1) }] });
  const res = await run(ctrl.unsendMessage, { params: { messageId: M1 } });
  assert.equal(res.code, 403);
  assert.equal(msgDocs[0].text, "mine not yours");
  assert.equal(msgDocs[0].unsentAt, undefined);
});

test("unsend: outsiders, bad ids and unknown messages are refused", async () => {
  const { ctrl } = build({ messages: [{ _id: M1, senderId: ME, text: "x", createdAt: at(1) }] });
  assert.equal((await run(ctrl.unsendMessage, { me: STRANGER, params: { messageId: M1 } })).code, 403);
  assert.equal((await run(ctrl.unsendMessage, { params: { messageId: "nope" } })).code, 400);
  assert.equal((await run(ctrl.unsendMessage, { params: { messageId: NOPE } })).code, 404);
});

test("unsend twice is harmless and keeps the first time", async () => {
  const first = new Date("2026-12-02T00:00:00Z");
  const { ctrl, msgDocs } = build({ messages: [{ _id: M1, senderId: ME, text: "", unsentAt: first, createdAt: at(1) }] });
  const res = await run(ctrl.unsendMessage, { params: { messageId: M1 } });
  assert.equal(res.code, 200);
  assert.equal(msgDocs[0].unsentAt, first);
  assert.equal(msgDocs[0].saves, undefined, "nothing was rewritten");
});

test("an unsent message cannot be edited or reacted to", async () => {
  const { ctrl } = build({ messages: [{ _id: M1, senderId: ME, text: "", unsentAt: new Date(), createdAt: at(1) }] });
  assert.equal((await run(ctrl.editMessage, { params: { messageId: M1 }, body: { text: "new" } })).code, 400);
  assert.equal((await run(ctrl.toggleReaction, { me: OTHER, params: { messageId: M1 }, body: { emoji: "👍" } })).code, 400);
});

// ---------- delete for me ----------
test("delete for me hides the message from this person only", async () => {
  const { ctrl, msgDocs } = build({ messages: [{ _id: M1, senderId: OTHER, text: "hello", createdAt: at(1) }] });
  const res = await run(ctrl.hideMessage, { params: { messageId: M1 } });
  assert.equal(res.code, 200);
  assert.deepEqual(msgDocs[0].hiddenFor, [ME]);
  assert.equal(msgDocs[0].text, "hello", "the other person still has it");
});

test("delete for me: unknown message 404, outsider 403", async () => {
  const { ctrl } = build({ messages: [{ _id: M1, senderId: OTHER, text: "x", createdAt: at(1) }] });
  assert.equal((await run(ctrl.hideMessage, { params: { messageId: NOPE } })).code, 404);
  assert.equal((await run(ctrl.hideMessage, { me: STRANGER, params: { messageId: M1 } })).code, 403);
});

// ---------- mute ----------
test("mute toggles on and off for this person only", async () => {
  const { ctrl, conv } = build({ conversation: { mutedBy: [OTHER] } });
  let res = await run(ctrl.toggleMute);
  assert.deepEqual([res.code, res.body.data.muted], [200, true]);
  assert.deepEqual(conv.mutedBy.sort(), [ME, OTHER].sort());
  res = await run(ctrl.toggleMute);
  assert.equal(res.body.data.muted, false);
  assert.deepEqual(conv.mutedBy, [OTHER]);
});

// ---------- delete chat ----------
test("delete chat hides it, starts their history fresh, unpins it and clears unread, without touching the other person", async () => {
  const { ctrl, conv, calls } = build({ conversation: { pinnedBy: [ME, OTHER], clearedAt: [{ userId: ME, at: at(-100) }, { userId: OTHER, at: at(-50) }] } });
  const res = await run(ctrl.hideConversation);
  assert.equal(res.code, 200);
  assert.deepEqual(conv.hiddenFor, [ME]);
  assert.deepEqual(conv.pinnedBy, [OTHER]);
  const mine = conv.clearedAt.filter((e) => e.userId === ME);
  assert.equal(mine.length, 1, "one entry per person");
  assert.ok(mine[0].at > at(-100));
  assert.equal(conv.clearedAt.find((e) => e.userId === OTHER).at.getTime(), at(-50).getTime());
  assert.deepEqual(calls.updateMany[0].u, { $addToSet: { readBy: ME } });
});

test("delete chat refuses outsiders", async () => {
  const { ctrl } = build();
  assert.equal((await run(ctrl.hideConversation, { me: STRANGER })).code, 403);
});

// ---------- reading the chat ----------
test("opening the chat: hides deleted-for-me and pre-delete messages, masks unsent, names senders, shows delivery status", async () => {
  const { ctrl, calls } = build({
    conversation: { clearedAt: [{ userId: ME, at: at(5) }] },
    users: [{ _id: ME, name: "Emmanuel", username: "emma" }, { _id: OTHER, name: "Amina", username: "amina_k" }],
    messages: [
      { _id: M1, senderId: OTHER, text: "before I deleted the chat", createdAt: at(1) },
      { _id: M2, senderId: OTHER, text: "hidden by me", hiddenFor: [ME], createdAt: at(6) },
      { _id: M3, senderId: ME, text: "visible and delivered", readBy: [ME], deliveredTo: [OTHER], createdAt: at(7) },
      { _id: hex("5"), senderId: OTHER, text: "gone", unsentAt: new Date(), createdAt: at(8) },
      { _id: hex("6"), senderId: OTHER, text: "plain", hiddenFor: [], createdAt: at(9) },
    ],
  });
  const res = await run(ctrl.getMessages);
  assert.equal(res.code, 200);
  assert.deepEqual(res.body.data.map((m) => m._id), [M3, hex("5"), hex("6")]);
  const [mine, unsent, plain] = res.body.data;
  assert.equal(mine.status, "delivered");
  assert.equal(mine.senderName, "Emmanuel");
  assert.equal(mine.senderUsername, "emma");
  assert.equal(unsent.unsent, true);
  assert.equal(unsent.text, "");
  assert.equal(plain.senderName, "Amina");
  assert.equal("status" in plain, false);
  for (const m of res.body.data) {
    assert.equal("hiddenFor" in m, false);
    assert.equal("deliveredTo" in m, false);
  }
  assert.deepEqual(calls.updateMany[0].u, { $addToSet: { readBy: ME, deliveredTo: ME } });
});

test("the sender's status becomes 'read' once the other person has opened the chat", async () => {
  const { ctrl } = build({ messages: [{ _id: M1, senderId: ME, text: "seen?", readBy: [ME, OTHER], createdAt: at(1) }] });
  const res = await run(ctrl.getMessages);
  assert.equal(res.body.data[0].status, "read");
});

test("outsiders cannot read a chat", async () => {
  const { ctrl } = build();
  assert.equal((await run(ctrl.getMessages, { me: STRANGER })).code, 403);
});

// ---------- sending ----------
test("a new message brings a deleted chat back and notifies an unmuted recipient", async () => {
  const { ctrl, conv, calls } = build({ conversation: { hiddenFor: [OTHER] } });
  const res = await run(ctrl.sendMessage, { body: { text: "hello again" } });
  assert.equal(res.code, 201);
  assert.deepEqual(conv.hiddenFor, []);
  assert.equal(calls.notify.length, 1);
  assert.equal(calls.publish.length, 1);
});

test("a muted chat sends no push notification, but the message still arrives live", async () => {
  const { ctrl, calls } = build({ conversation: { mutedBy: [OTHER] } });
  const res = await run(ctrl.sendMessage, { body: { text: "shh" } });
  assert.equal(res.code, 201);
  assert.equal(calls.notify.length, 0);
  assert.equal(calls.publish.length, 1);
});
