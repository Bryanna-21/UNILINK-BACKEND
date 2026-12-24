"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const hex = (c) => c.repeat(24);
const ME = hex("a"), OTHER = hex("b"), THIRD = hex("c"), CONV = hex("1"), COURSE = hex("2");

class Doc {
  constructor(fields) { Object.assign(this, fields); }
  async save() { this.saves = (this.saves || 0) + 1; return this; }
  toObject() { const o = {}; for (const k of Object.keys(this)) if (k !== "saves") o[k] = this[k]; return o; }
}

// A small fake world: one direct chat between ME and OTHER (plus an optional course chat), with switches for blocks.
const build = ({ iBlocked = false, theyBlocked = false, uploadFails = false, conversation = {}, messages = [], extraConversations = [], users } = {}) => {
  const root = path.resolve(__dirname, "..");
  const stub = (rel, exports) => {
    const p = require.resolve(path.join(root, rel));
    require.cache[p] = { id: p, filename: p, loaded: true, exports };
  };
  const calls = { notify: [], publish: [], uploads: [], updateMany: [], aggregate: [] };
  const stored = messages.map((m) => new Doc({ conversationId: CONV, readBy: [], deliveredTo: [], hiddenFor: [], reactions: [], ...m }));
  const conv = new Doc({ _id: CONV, type: "direct", participantIds: [ME, OTHER], pinnedBy: [], mutedBy: [], hiddenFor: [], markedUnreadBy: [], clearedAt: [], title: null, ...conversation });
  const allConversations = [conv, ...extraConversations];
  let n = 100;
  const rowsOf = (filter) =>
    stored.filter((d) => (!filter.conversationId || (filter.conversationId.$in ? filter.conversationId.$in.includes(d.conversationId) : d.conversationId === filter.conversationId)) &&
      (!filter.hiddenFor || !(d.hiddenFor || []).includes(filter.hiddenFor.$ne)));
  stub("src/models/Message", {
    findOne: async (q) => stored.find((m) => q.clientId && m.conversationId === q.conversationId && m.senderId === q.senderId && m.clientId === q.clientId) || null,
    create: async (fields) => { n += 1; const d = new Doc({ _id: hex(String(n % 10)) + String(n).padStart(0, "0"), createdAt: new Date(), ...fields }); d._id = String(n).padStart(24, "0"); stored.push(d); return d; },
    find: (filter) => {
      const rows = rowsOf(filter).sort((a, b) => a.createdAt - b.createdAt);
      return { sort: () => ({ select: async () => [...rows].reverse(), then: (res, rej) => Promise.resolve(rows).then(res, rej) }) };
    },
    updateMany: async (q, u) => { calls.updateMany.push({ q, u }); return {}; },
    aggregate: async (pipeline) => { calls.aggregate.push(pipeline); return []; },
  });
  stub("src/models/Conversation", {
    findById: async (id) => allConversations.find((c) => String(c._id) === String(id)) || null,
    find: () => ({ sort: async () => allConversations }),
  });
  const people = users || [
    { _id: OTHER, name: "Amina Otieno", username: "amina_k", avatarUrl: "https://img/amina.jpg", role: "student" },
    { _id: THIRD, name: "Third Person", username: null, avatarUrl: null, role: "lecturer" },
  ];
  stub("src/models/User", { find: (q) => ({ select: () => ({ lean: async () => people.filter((u) => (q._id.$in || []).map(String).includes(String(u._id))) }) }) });
  stub("src/services/people.service", {
    blockState: async (me, ids) => ({
      byMe: new Set(iBlocked ? ids.filter((id) => id === OTHER).map(String) : []),
      byThem: new Set(theyBlocked ? ids.filter((id) => id === OTHER).map(String) : []),
    }),
    nicknamesFor: async () => new Map([[OTHER, "Mum"]]),
  });
  stub("src/middleware/notifyUsers.middleware", (args) => { calls.notify.push(args); });
  stub("src/services/realtime.service", { publishMessage: (args) => { calls.publish.push(args); } });
  stub("src/config/cloudinary", {
    uploadBufferToCloudinary: async (buffer, folder, kind) => {
      calls.uploads.push({ size: buffer.length, folder, kind });
      if (uploadFails) throw new Error("cloudinary down");
      return { secure_url: `https://cdn/x.${kind}` };
    },
  });
  const ctrlPath = require.resolve(path.join(root, "src/controllers/message.controller"));
  delete require.cache[ctrlPath];
  return { ctrl: require(ctrlPath), stored, conv, calls };
};

const run = async (handler, { me = ME, params = {}, body = {}, file } = {}) => {
  const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await handler({ user: { id: me }, params: { conversationId: CONV, ...params }, body, file }, res);
  return res;
};
const quiet = async (fn) => { const e = console.error; console.error = () => {}; try { return await fn(); } finally { console.error = e; } };
const png = (extra = {}) => ({ buffer: Buffer.from("fakepng"), mimetype: "image/png", originalname: "pic.png", size: 7, ...extra });

// ---------- blocking, WhatsApp style ----------
test("if YOU blocked them you must unblock before sending", async () => {
  const { ctrl, stored } = build({ iBlocked: true });
  const res = await run(ctrl.sendMessage, { body: { text: "hello" } });
  assert.equal(res.code, 403);
  assert.equal(res.body.code, "BLOCKED_BY_YOU");
  assert.equal(stored.length, 0);
});

test("if THEY blocked you, your message is accepted, shows as sent, and never reaches them", async () => {
  const { ctrl, stored, calls, conv } = build({ theyBlocked: true });
  const res = await run(ctrl.sendMessage, { body: { text: "are you there?" } });
  assert.equal(res.code, 201, "you are not told you were blocked");
  assert.deepEqual(stored[0].hiddenFor, [OTHER]);
  assert.equal(calls.notify.length, 0, "no notification");
  assert.equal(calls.publish.length, 0, "not delivered live");
  assert.deepEqual(conv.hiddenFor, [], "nothing to resurface for the blocker");
});

test("a message from someone who was blocked stays out of the blocker's view and is never marked delivered or read", async () => {
  const { ctrl, calls } = build({
    messages: [
      { _id: hex("5"), senderId: ME, text: "while blocked", hiddenFor: [OTHER], createdAt: new Date(1) },
      { _id: hex("6"), senderId: ME, text: "before the block", createdAt: new Date(0) },
    ],
  });
  const asBlocker = await run(ctrl.getMessages, { me: OTHER });
  assert.deepEqual(asBlocker.body.data.map((m) => m.text), ["before the block"]);
  assert.equal(calls.updateMany[0].q.hiddenFor.$ne, OTHER, "only messages they can see are marked read and delivered");
  const asSender = await run(ctrl.getMessages, { me: ME });
  const mine = asSender.body.data.find((m) => m.text === "while blocked");
  assert.equal(mine.status, "sent", "orange for ever");
});

test("a blocker who deleted the chat does not get it back when the blocked person writes again", async () => {
  const { ctrl, conv } = build({ theyBlocked: true, conversation: { hiddenFor: [OTHER] } });
  await run(ctrl.sendMessage, { body: { text: "hi" } });
  assert.deepEqual(conv.hiddenFor, [OTHER]);
});

test("with no block, a message notifies and arrives live as before", async () => {
  const { ctrl, calls } = build();
  assert.equal((await run(ctrl.sendMessage, { body: { text: "hello" } })).code, 201);
  assert.equal(calls.notify.length, 1);
  assert.equal(calls.publish.length, 1);
});

test("text must be a non-empty string", async () => {
  const { ctrl } = build();
  for (const text of [undefined, "", "   ", 5, ["a"], { a: 1 }]) assert.equal((await run(ctrl.sendMessage, { body: { text } })).code, 400);
});

// ---------- media ----------
test("an image is uploaded as an image and arrives with its name, type and size", async () => {
  const { ctrl, stored, calls } = build();
  const res = await run(ctrl.sendMedia, { file: png(), body: { text: "  look at this  " } });
  assert.equal(res.code, 201);
  assert.deepEqual(calls.uploads, [{ size: 7, folder: "unilink/chat", kind: "image" }]);
  assert.equal(stored[0].fileUrl, "https://cdn/x.image");
  assert.equal(stored[0].fileType, "image/png");
  assert.equal(stored[0].fileSize, 7);
  assert.equal(stored[0].text, "look at this");
});

test("videos go up as video and documents as raw files", async () => {
  const { ctrl, calls } = build();
  await run(ctrl.sendMedia, { file: png({ mimetype: "video/mp4", originalname: "clip.mp4" }) });
  await run(ctrl.sendMedia, { file: png({ mimetype: "application/pdf", originalname: "notes.pdf" }) });
  assert.deepEqual(calls.uploads.map((u) => u.kind), ["video", "raw"]);
});

test("the file name is made safe: no folders, no control characters, a sensible length", async () => {
  const { ctrl, stored } = build();
  await run(ctrl.sendMedia, { file: png({ originalname: "..\\..\\etc/passwd\u0007\u0000.png" }) });
  assert.equal(stored[0].fileName, "passwd.png");
  await run(ctrl.sendMedia, { file: png({ originalname: "a".repeat(300) + ".png" }) });
  assert.equal(stored[1].fileName.length, 100);
  await run(ctrl.sendMedia, { file: png({ originalname: "" }) });
  assert.equal(stored[2].fileName, "file");
});

test("a caption is trimmed to 1000 characters, and a photo with no caption notifies as 'Photo'", async () => {
  const { ctrl, stored, calls } = build();
  await run(ctrl.sendMedia, { file: png(), body: { text: "x".repeat(2000) } });
  assert.equal(stored[0].text.length, 1000);
  await run(ctrl.sendMedia, { file: png() });
  assert.equal(calls.notify[1].message, "Photo");
});

test("no file is a clear 400", async () => {
  const { ctrl, stored } = build();
  const res = await run(ctrl.sendMedia, {});
  assert.equal(res.code, 400);
  assert.equal(stored.length, 0);
});

test("if the upload fails the sender is told plainly and nothing is stored or sent", async () => {
  const { ctrl, stored, calls } = build({ uploadFails: true });
  await quiet(async () => {
    const res = await run(ctrl.sendMedia, { file: png() });
    assert.equal(res.code, 502);
    assert.equal(res.body.userSafe, true);
    assert.equal(stored.length, 0);
    assert.equal(calls.notify.length, 0);
  });
});

test("sending the same file twice uploads once and stores one message", async () => {
  const { ctrl, stored, calls } = build();
  const first = await run(ctrl.sendMedia, { file: png(), body: { clientId: "local-9" } });
  const second = await run(ctrl.sendMedia, { file: png(), body: { clientId: "local-9" } });
  assert.deepEqual([first.code, second.code], [201, 200]);
  assert.equal(stored.length, 1);
  assert.equal(calls.uploads.length, 1);
});

test("media follows the block rules too: no upload when you blocked them, hidden when they blocked you", async () => {
  const a = build({ iBlocked: true });
  assert.equal((await run(a.ctrl.sendMedia, { file: png() })).code, 403);
  assert.equal(a.calls.uploads.length, 0);
  const b = build({ theyBlocked: true });
  assert.equal((await run(b.ctrl.sendMedia, { file: png() })).code, 201);
  assert.deepEqual(b.stored[0].hiddenFor, [OTHER]);
  assert.equal(b.calls.notify.length, 0);
});

// ---------- mark read / unread ----------
test("mark unread sets a personal flag, opening the chat clears it", async () => {
  const { ctrl, conv } = build();
  assert.equal((await run(ctrl.markUnread)).code, 200);
  assert.deepEqual(conv.markedUnreadBy, [ME]);
  await run(ctrl.markUnread);
  assert.deepEqual(conv.markedUnreadBy, [ME], "marking twice keeps one entry");
  await run(ctrl.getMessages);
  assert.deepEqual(conv.markedUnreadBy, []);
});

test("mark read reads what this person can see and clears the flag, for them only", async () => {
  const { ctrl, conv, calls } = build({ conversation: { markedUnreadBy: [ME, OTHER] } });
  const res = await run(ctrl.markRead);
  assert.equal(res.code, 200);
  assert.deepEqual(conv.markedUnreadBy, [OTHER]);
  assert.deepEqual(calls.updateMany[0].u, { $addToSet: { readBy: ME, deliveredTo: ME } });
  assert.equal(calls.updateMany[0].q.hiddenFor.$ne, ME);
});

test("outsiders cannot mark a chat read or unread", async () => {
  const { ctrl } = build();
  assert.equal((await run(ctrl.markUnread, { me: hex("9") })).code, 403);
  assert.equal((await run(ctrl.markRead, { me: hex("9") })).code, 403);
});

// ---------- the conversation list and chat info ----------
test("the list carries photos, usernames, my private nicknames, block and unread flags, and counts only visible messages", async () => {
  const course = new Doc({ _id: COURSE, type: "course", participantIds: [ME, OTHER, THIRD], pinnedBy: [], mutedBy: [], hiddenFor: [], markedUnreadBy: [], clearedAt: [], title: "CS 101" });
  const { ctrl, calls } = build({
    iBlocked: true,
    conversation: { markedUnreadBy: [ME] },
    extraConversations: [course],
    messages: [{ _id: hex("7"), senderId: OTHER, text: "see the slides", fileUrl: "https://cdn/s.pdf", fileType: "application/pdf", createdAt: new Date() }],
  });
  const res = await run(ctrl.getMyConversations);
  assert.equal(res.code, 200);
  const direct = res.body.data.find((c) => c.type === "direct");
  assert.equal(direct.blockedByMe, true);
  assert.equal(direct.markedUnread, true);
  assert.equal("markedUnreadBy" in direct, false);
  assert.deepEqual(direct.participantProfiles, [{ id: OTHER, name: "Amina Otieno", username: "amina_k", avatarUrl: "https://img/amina.jpg", nickname: "Mum", role: "student" }]);
  assert.equal(direct.lastMessage.preview, "Document: see the slides");
  const courseRow = res.body.data.find((c) => c.type === "course");
  assert.deepEqual(courseRow.participantProfiles, [], "a course chat carries its own title instead of hundreds of profiles");
  assert.equal(courseRow.blockedByMe, false);
  assert.equal(calls.aggregate[0][0].$match.hiddenFor.$ne, ME, "unread counts skip messages hidden from this person");
});

test("chat info names the chat and the person, with photo, nickname and whether I blocked them", async () => {
  const { ctrl } = build({ iBlocked: true, conversation: { mutedBy: [ME], pinnedBy: [ME], title: null } });
  const res = await run(ctrl.getConversationInfo);
  assert.equal(res.code, 200);
  assert.equal(res.body.data.type, "direct");
  assert.equal(res.body.data.blockedByMe, true);
  assert.equal(res.body.data.isMuted, true);
  assert.equal(res.body.data.isPinned, true);
  assert.equal(res.body.data.participantProfiles[0].nickname, "Mum");
  assert.equal(res.body.data.participantProfiles[0].avatarUrl, "https://img/amina.jpg");
  assert.deepEqual(res.body.data.participantIds.sort(), [ME, OTHER].sort());
});
