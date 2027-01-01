const test = require("node:test");
const assert = require("node:assert");
const { createMessagePush } = require("../src/middleware/messagePush.middleware");

test("notifies the others, not the sender or anyone who muted the chat", async () => {
  const chain = (v) => ({ select: () => ({ lean: async () => v }) });
  const sent = [];
  let asked;
  let finish;
  const push = createMessagePush({
    Conversation: { findById: () => chain({ participantIds: ["me", "a", "b"], mutedBy: ["b"] }) },
    User: { find: (q) => { asked = q._id.$in; return chain([{ pushToken: "t1" }]); }, findById: () => chain({ name: "Sam" }) },
    send: async (token, msg) => sent.push([token, msg.data.type]),
  });
  push({ params: { conversationId: "c" }, user: { id: "me" } }, { statusCode: 201, once: (e, fn) => { finish = fn; } }, () => {});
  await finish();
  assert.deepEqual(asked, ["a"]);
  assert.deepEqual(sent, [["t1", "message"]]);
});
