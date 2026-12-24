const mongoose = require("mongoose");

// type "direct": always exactly 2 participantIds, created/found via
// otherUserId, no title needed.
// type "course": opt-in group chat tied to a course — participantIds
// only ever contains users who explicitly joined, NOT auto-populated
// from Course.enrolledStudentIds. courseId is set, title inherited
// from the course unless overridden.
// type "group": standalone discussion group, not tied to any course.
// courseId stays null. title is required (no course to inherit a
// name from). Creation is open to any authenticated user — there's
// no enrollment concept to gate against for a standalone group.
const conversationSchema = new mongoose.Schema({
  type: { type: String, enum: ["direct", "course", "group", "self"], default: "direct" },
  participantIds: { type: [String], required: true },
  courseId: { type: String, default: null },
  title: { type: String, default: null },
  createdBy: { type: String, default: null }, // set for type "group"; who created it
  // Per-user pin, NOT a conversation-wide flag — pinning is a
  // personal list-organization preference, not something one
  // participant should be able to impose on everyone else in a
  // group/course chat. Same array-of-userIds shape as Message's
  // readBy, for the same reason: membership in the array IS the
  // state, no separate boolean needed per user.
  pinnedBy: { type: [String], default: [] },
  // Per-person like pinnedBy: muted chats send no push notification to that person.
  mutedBy: { type: [String], default: [] },
  // "Mark as unread": a personal reminder that stays until the person opens the chat.
  markedUnreadBy: { type: [String], default: [] },
  // "Delete chat" for one person: hidden from their list until a new message arrives; clearedAt says from when
  // their history starts again (older messages stay hidden for them, untouched for everyone else).
  hiddenFor: { type: [String], default: [] },
  clearedAt: { type: [{ userId: { type: String, required: true }, at: { type: Date, required: true }, _id: false }], default: [] },
  lastMessageAt: { type: Date, default: Date.now },
  createdAt: { type: Date, default: Date.now },
});

module.exports = mongoose.model("Conversation", conversationSchema);
