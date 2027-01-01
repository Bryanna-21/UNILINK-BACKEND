"use strict";
// After a message is accepted, notify the other people in the chat, even if their app is closed.
function createMessagePush({ Conversation, User, send }) {
  return (req, res, next) => {
    res.once("finish", async () => {
      if (res.statusCode >= 300) return;
      try {
        const { conversationId } = req.params;
        const chat = await Conversation.findById(conversationId).select("participantIds mutedBy").lean();
        if (!chat) return;
        const muted = new Set((chat.mutedBy || []).map(String));
        const ids = chat.participantIds.map(String).filter((id) => id !== String(req.user.id) && !muted.has(id));
        const people = await User.find({ _id: { $in: ids }, pushToken: { $ne: null } }).select("pushToken").lean();
        const sender = await User.findById(req.user.id).select("name").lean();
        // No message text: it would show on a locked screen.
        await Promise.all(people.map((p) => send(p.pushToken, {
          title: sender?.name || "UniLink",
          body: "Sent you a message",
          data: { type: "message", conversationId: String(conversationId) },
        })));
      } catch (error) {
        console.error("Message notification failed:", error.message);
      }
    });
    next();
  };
}
module.exports = { createMessagePush };
