"use strict";

// How a stored message is shown to ONE person. Pure functions, no database, so they are tested on their own.
//  - an unsent message keeps its place but loses its words, file and reactions;
//  - every message carries who sent it (name and @username) so a screen can show it above the bubble;
//  - the person's OWN messages carry a delivery status: "sent" (the server has it), "delivered" (the other person's phone
//    has fetched it) or "read" (they opened the chat). The app adds the two states only it can know: sending and failed.
//  - lists of who read, who received, and who hid the message are never sent on.

const STATUS_CHATS = new Set(["direct", "group"]); // course chats can have hundreds of members: no per-person status there

function statusFor(message, conversation) {
  if (!conversation || !STATUS_CHATS.has(conversation.type)) return "sent";
  const sender = String(message.senderId);
  const others = (conversation.participantIds || []).map(String).filter((id) => id !== sender);
  if (others.length === 0) return "sent";
  const readBy = new Set((message.readBy || []).map(String));
  const deliveredTo = new Set((message.deliveredTo || []).map(String));
  if (others.every((id) => readBy.has(id))) return "read";
  if (others.every((id) => readBy.has(id) || deliveredTo.has(id))) return "delivered";
  return "sent";
}

function viewMessage(message, { me, conversation, people = {} } = {}) {
  const plain = typeof message.toObject === "function" ? message.toObject() : { ...message };
  const { hiddenFor, deliveredTo, ...rest } = plain; // eslint-disable-line no-unused-vars
  const sender = people[String(plain.senderId)] || null;
  const out = {
    ...rest,
    senderName: (sender && sender.name) || "Unknown user",
    senderUsername: (sender && sender.username) || null,
  };
  if (plain.unsentAt) {
    out.unsent = true;
    out.text = "";
    out.fileUrl = null;
    out.reactions = [];
  }
  if (me !== undefined && String(plain.senderId) === String(me)) out.status = statusFor(plain, conversation);
  return out;
}

module.exports = { statusFor, viewMessage };
