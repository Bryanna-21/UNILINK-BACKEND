const mongoose = require("mongoose");
const { deleteChatFile } = require("../services/chatFileCleanup");
const Conversation = require("../models/Conversation");
const Message = require("../models/Message");
const Course = require("../models/Course");
const User = require("../models/User");
const notifyUsers = require("../middleware/notifyUsers.middleware");
const { publishMessage } = require("../services/realtime.service");
const peopleService = require("../services/people.service");
const { viewMessage } = require("../services/messageView");
const { uploadBufferToCloudinary } = require("../config/cloudinary");

// NOTE: this is REST-only persistence. There is no Socket.io here —
// messages are saved and fetched via HTTP, meaning clients have to
// poll (re-fetch) to see new messages rather than receive them
// instantly. Real-time delivery and typing indicators still need a
// Socket.io layer added on top of this. Read tracking (below) is now
// built, reusing Message.readBy rather than a separate model — see
// getMessages for where messages actually get marked read.

const isValidId = (id) => mongoose.Types.ObjectId.isValid(id);

// Unread count per conversation: messages NOT sent by this user where
// this user's id isn't yet in readBy. Own messages are pre-seeded
// into their own readBy at send time (see sendMessage) and are never
// counted as unread to their own sender regardless.
//
// Single aggregation across every conversation the user is a
// participant in, rather than one query per conversation — avoids an
// N+1 query pattern as the conversation list grows.
const getUnreadCounts = async (conversationIds, userId) => {
  const counts = await Message.aggregate([
    {
      $match: {
        conversationId: { $in: conversationIds.map(String) },
        senderId: { $ne: userId },
        readBy: { $ne: userId },
        hiddenFor: { $ne: userId },
      },
    },
    {
      $group: {
        _id: "$conversationId",
        count: { $sum: 1 },
      },
    },
  ]);

  const countByConversationId = {};
  counts.forEach((c) => {
    countByConversationId[c._id] = c.count;
  });
  return countByConversationId;
};

// What a message with an attachment is called in a list row.
const attachmentLabel = (fileType) =>
  String(fileType || "").startsWith("image/") ? "Photo" : String(fileType || "").startsWith("video/") ? "Video" : "Document";

// The people someone is chatting with, resolved in one batched pass: name, @username, photo, role, the viewer's own PRIVATE
// nickname for them, and who blocked whom. Nothing here reveals that the viewer was blocked by someone.
const loadProfiles = async (meId, otherIds) => {
  const ids = [...new Set(otherIds.map(String))];
  const noBlocks = { byMe: new Set(), byThem: new Set() };
  if (!ids.length) return { byId: {}, blocks: noBlocks };
  const [users, nicknames, blocks] = await Promise.all([
    User.find({ _id: { $in: ids } }).select("_id name username avatarUrl role").lean(),
    peopleService.nicknamesFor(meId, ids),
    peopleService.blockState(meId, ids),
  ]);
  const byId = {};
  users.forEach((user) => {
    byId[String(user._id)] = {
      id: String(user._id),
      name: user.name || "Unknown User",
      username: user.username || null,
      avatarUrl: user.avatarUrl || null,
      nickname: nicknames.get(String(user._id)) || null,
      role: user.role || "student",
    };
  });
  return { byId, blocks };
};

exports.getMyConversations = async (req, res) => {
  try {
    const conversations = await Conversation.find({ participantIds: req.user.id, hiddenFor: { $ne: req.user.id } }).sort({ lastMessageAt: -1 });

    // The phone has fetched its conversation list, so whatever is waiting for this person has reached it: mark it delivered.
    // Best effort; it never slows or breaks the list.
    if (conversations.length) {
      Message.updateMany(
        { conversationId: { $in: conversations.map((c) => String(c._id)) }, senderId: { $ne: req.user.id }, deliveredTo: { $ne: req.user.id }, hiddenFor: { $ne: req.user.id } },
        { $addToSet: { deliveredTo: req.user.id } }
      ).catch(() => {});
    }

    const countByConversationId = await getUnreadCounts(
      conversations.map((c) => c._id),
      req.user.id
    );

    // Resolve every participant name/role in one batched query so the
    // mobile conversation list does not need one /profile/summary
    // request per person.
    const participantIds = [
      ...new Set(
        conversations
          .filter((conversation) => conversation.type !== "course") // course chats can have hundreds of members and carry their own title
          .flatMap((conversation) => conversation.participantIds.slice(0, 50).filter((id) => String(id) !== String(req.user.id)))
      ),
    ];
    const { byId: participantById, blocks } = await loadProfiles(req.user.id, participantIds);

    // One most-recent message per conversation, for the list preview
    // (e.g. "James: Assignment is due..." or "Photo"). Fetched as a
    // single batched query rather than N queries per conversation —
    // sort by conversationId then createdAt desc, then take the first
    // message seen per conversationId in JS, since Mongo has no
    // built-in "top 1 per group" without the aggregation pipeline.
    const conversationIds = conversations.map((c) => c._id.toString());
    const recentMessages = await Message.find({ conversationId: { $in: conversationIds }, hiddenFor: { $ne: req.user.id } })
      .sort({ conversationId: 1, createdAt: -1 })
      .select("conversationId senderId text fileUrl fileType createdAt unsentAt");

    const lastMessageByConversationId = {};
    for (const msg of recentMessages) {
      const key = msg.conversationId.toString();
      if (!lastMessageByConversationId[key]) {
        lastMessageByConversationId[key] = msg;
      }
    }

    const withUnread = conversations.map((c) => {
      const lastRaw = lastMessageByConversationId[c._id.toString()];
      // Someone who deleted the chat only sees messages from after they deleted it.
      const clearedAt = (c.clearedAt || []).find((entry) => entry.userId === req.user.id)?.at;
      const last = lastRaw && (!clearedAt || lastRaw.createdAt > clearedAt) ? lastRaw : null;
      const { hiddenFor, clearedAt: clearedList, mutedBy, markedUnreadBy, ...visible } = c.toObject(); // eslint-disable-line no-unused-vars
      return {
        ...visible,
        isMuted: (c.mutedBy || []).includes(req.user.id),
        markedUnread: (c.markedUnreadBy || []).includes(req.user.id),
        // In a one-to-one chat: have I blocked this person? (Whether THEY blocked me is never told.)
        blockedByMe: c.type === "direct" && c.participantIds.some((id) => blocks.byMe.has(String(id))),
        unreadCount: countByConversationId[c._id.toString()] || 0,
        participantProfiles: c.type === "course" ? [] : c.participantIds.slice(0, 50).map((id) => participantById[String(id)]).filter(Boolean),
        // Derived, per-requesting-user flag — the raw pinnedBy array
        // is still included via ...c.toObject() above for anyone who
        // needs it, but the mobile list should only ever need to ask
        // "is this pinned for ME", not inspect who else pinned it.
        isPinned: c.pinnedBy.includes(req.user.id),
        lastMessage: last
          ? {
              senderId: last.senderId,
              // Preview text only — never expose fileUrl itself here,
              // this is a list-row summary, not the actual attachment.
              preview: last.unsentAt
                ? "This message was unsent"
                : last.fileUrl
                  ? `${attachmentLabel(last.fileType)}${last.text ? ": " + last.text.slice(0, 60) : ""}`
                  : (last.text || "").slice(0, 80),
              createdAt: last.createdAt,
            }
          : null,
      };
    });

    res.status(200).json({ status: "success", count: withUnread.length, data: withUnread });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error fetching conversations: " + error.message });
  }
};

// Branches on request shape:
//  - otherUserId -> find-or-create a direct conversation (unchanged).
//  - courseId -> find-or-create a course conversation shell. Does NOT
//    add the requester as a participant (opt-in via joinConversation).
//    Restricted to enrolled students + the course's lecturer.
//  - title (with neither otherUserId nor courseId) -> create a
//    standalone discussion group. Requester IS added as the creator
//    and first participant immediately — unlike course chat, a group
//    with zero members including its own creator makes no sense,
//    since nobody else can invite anyone into an empty group.
exports.startConversation = async (req, res) => {
  try {
    const { otherUserId, courseId, title } = req.body;

    // Saved Messages / Message Yourself.
    // A self conversation is its own type and contains exactly one
    // participant: the authenticated user.
    if (req.body.self === true) {
      const existing = await Conversation.findOne({
        type: "self",
        participantIds: { $all: [req.user.id], $size: 1 },
      });

      if (existing) {
        return res.status(200).json({ status: "success", data: existing });
      }

      const conversation = await Conversation.create({
        type: "self",
        participantIds: [req.user.id],
        title: "Saved Messages",
      });

      return res.status(201).json({ status: "success", data: conversation });
    }

    if (otherUserId) {
      // Validate the target before creating anything. Previously any
      // string was accepted: self-messages, nonexistent ids, deleted
      // accounts all got a conversation. Messaging across universities is allowed on purpose.
      if (!mongoose.Types.ObjectId.isValid(otherUserId)) {
        return res.status(400).json({ status: "error", message: "Invalid user id" });
      }
      if (String(otherUserId) === String(req.user.id)) {
        return res.status(400).json({ status: "error", message: "You cannot message yourself" });
      }
      const other = await User.findById(otherUserId).select("deletedAt");
      if (!other || other.deletedAt) {
        return res.status(404).json({ status: "error", message: "User not found" });
      }

      const existing = await Conversation.findOne({
        type: "direct",
        participantIds: { $all: [req.user.id, otherUserId], $size: 2 },
      });
      if (existing) {
        return res.status(200).json({ status: "success", data: existing });
      }

      const conversation = await Conversation.create({
        type: "direct",
        participantIds: [req.user.id, otherUserId],
      });
      return res.status(201).json({ status: "success", data: conversation });
    }

    if (courseId) {
      const course = await Course.findById(courseId);
      if (!course) {
        return res.status(404).json({ status: "error", message: "Course not found" });
      }

      const isEnrolled = course.enrolledStudentIds.includes(req.user.id);
      const isLecturer = course.lecturerId === req.user.id;
      if (!isEnrolled && !isLecturer) {
        return res.status(403).json({ status: "error", message: "You are not enrolled in this course" });
      }

      const existing = await Conversation.findOne({ type: "course", courseId });
      if (existing) {
        return res.status(200).json({ status: "success", data: existing });
      }

      const conversation = await Conversation.create({
        type: "course",
        courseId,
        title: title || course.title,
        participantIds: [],
      });
      return res.status(201).json({ status: "success", data: conversation });
    }

    if (title && title.trim()) {
      const conversation = await Conversation.create({
        type: "group",
        title: title.trim(),
        createdBy: req.user.id,
        participantIds: [req.user.id],
      });
      return res.status(201).json({ status: "success", data: conversation });
    }

    return res.status(400).json({ status: "error", message: "otherUserId, courseId, or title is required" });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error starting conversation: " + error.message });
  }
};

// Lets a course page check whether a course chat exists and show its
// metadata WITHOUT requiring the requester already be a participant —
// necessary under opt-in membership, since a student who hasn't
// joined yet still needs to discover the chat exists before joining.
exports.getCourseConversation = async (req, res) => {
  try {
    const { courseId } = req.params;
    const conversation = await Conversation.findOne({ type: "course", courseId });

    if (!conversation) {
      return res.status(200).json({ status: "success", data: null });
    }

    res.status(200).json({
      status: "success",
      data: {
        _id: conversation._id,
        title: conversation.title,
        courseId: conversation.courseId,
        participantCount: conversation.participantIds.length,
        isParticipant: conversation.participantIds.includes(req.user.id),
      },
    });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error fetching course conversation: " + error.message });
  }
};

// Self-join, type "course" ONLY. Standalone groups are invite-only
// (see addMember below) — there is no self-join path for them.
// Enrollment is re-checked here, not just at creation time, since a
// student could discover a conversation id without having been
// enrolled when the conversation was first created.
exports.joinConversation = async (req, res) => {
  try {
    if (!isValidId(req.params.conversationId)) {
      return res.status(400).json({ status: "error", message: "Invalid conversation id" });
    }

    const conversation = await Conversation.findById(req.params.conversationId);
    if (!conversation) {
      return res.status(404).json({ status: "error", message: "Conversation not found" });
    }
    if (conversation.type !== "course") {
      return res.status(400).json({ status: "error", message: "Only course conversations can be self-joined. Groups are invite-only." });
    }

    const course = await Course.findById(conversation.courseId);
    const isEnrolled = course?.enrolledStudentIds.includes(req.user.id);
    const isLecturer = course?.lecturerId === req.user.id;
    if (!isEnrolled && !isLecturer) {
      return res.status(403).json({ status: "error", message: "You are not enrolled in this course" });
    }

    if (!conversation.participantIds.includes(req.user.id)) {
      conversation.participantIds.push(req.user.id);
      await conversation.save();
    }

    res.status(200).json({ status: "success", data: conversation });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error joining conversation: " + error.message });
  }
};

// Adds a DIFFERENT user to a standalone group. type "group" ONLY.
// Requester must already be a participant (any existing member can
// invite, not just the creator — a deliberate choice to keep this
// simple; restricting invites to the creator only is a possible
// future tightening if groups turn out to need moderation).
exports.addMember = async (req, res) => {
  try {
    if (!isValidId(req.params.conversationId)) {
      return res.status(400).json({ status: "error", message: "Invalid conversation id" });
    }

    const { targetUserId } = req.body;
    if (!targetUserId) {
      return res.status(400).json({ status: "error", message: "targetUserId is required" });
    }

    const conversation = await Conversation.findById(req.params.conversationId);
    if (!conversation) {
      return res.status(404).json({ status: "error", message: "Conversation not found" });
    }
    if (conversation.type !== "group") {
      return res.status(400).json({ status: "error", message: "Only standalone groups support inviting members this way" });
    }
    if (!conversation.participantIds.includes(req.user.id)) {
      return res.status(403).json({ status: "error", message: "Only existing members can add people to this group" });
    }

    if (!conversation.participantIds.includes(targetUserId)) {
      conversation.participantIds.push(targetUserId);
      await conversation.save();
    }

    res.status(200).json({ status: "success", data: conversation });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error adding member: " + error.message });
  }
};

// Voluntary leave. Valid for "course" (opt-out of a course chat you'd
// previously joined) and "group" (leave a discussion group). NOT
// valid for "direct" — there's no product requirement for it yet,
// and it would need different UX (delete the whole thread? just hide
// it from the list?) than a simple participant removal.
exports.leaveConversation = async (req, res) => {
  try {
    if (!isValidId(req.params.conversationId)) {
      return res.status(400).json({ status: "error", message: "Invalid conversation id" });
    }

    const conversation = await Conversation.findById(req.params.conversationId);
    if (!conversation) {
      return res.status(404).json({ status: "error", message: "Conversation not found" });
    }
    if (!["course", "group"].includes(conversation.type)) {
      return res.status(400).json({ status: "error", message: "This conversation type cannot be left" });
    }

    conversation.participantIds = conversation.participantIds.filter(
      (id) => id !== req.user.id
    );
    await conversation.save();

    res.status(200).json({ status: "success", data: conversation });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error leaving conversation: " + error.message });
  }
};

// Fetching messages now also marks every unread message in this
// conversation as read by the current user — there is no separate
// "mark as read" action or endpoint. Opening a conversation IS the
// read action, matching how most chat apps behave. $addToSet avoids
// duplicate entries if this fires more than once for the same user
// (e.g. re-fetching during polling).
// Lightweight conversation metadata (type + participants) for
// screens that only have a conversationId and need to know what kind
// of conversation they're rendering — e.g. chat/[id].tsx needs `type`
// to decide whether read receipts make sense (direct: unambiguous;
// group: a single checkmark means nothing with 15 participants) and
// `participantIds` to know WHO the other direct participant is.
// Deliberately separate from getMyConversations (which returns every
// conversation for the list screen) rather than overloading that
// endpoint's shape for a single-conversation lookup.
exports.getConversationInfo = async (req, res) => {
  try {
    if (!isValidId(req.params.conversationId)) {
      return res.status(400).json({ status: "error", message: "Invalid conversation id" });
    }
    const conversation = await Conversation.findById(req.params.conversationId);
    if (!conversation || !conversation.participantIds.includes(req.user.id)) {
      return res.status(403).json({ status: "error", message: "Not a participant in this conversation" });
    }
    const others = conversation.participantIds.filter((id) => String(id) !== String(req.user.id));
    const { byId, blocks } = conversation.type === "course" ? { byId: {}, blocks: { byMe: new Set(), byThem: new Set() } } : await loadProfiles(req.user.id, others.slice(0, 50));
    res.status(200).json({
      status: "success",
      data: {
        type: conversation.type,
        participantIds: conversation.participantIds,
        title: conversation.title || null,
        isMuted: (conversation.mutedBy || []).includes(req.user.id),
        isPinned: (conversation.pinnedBy || []).includes(req.user.id),
        blockedByMe: conversation.type === "direct" && others.some((id) => blocks.byMe.has(String(id))),
        participantProfiles: others.slice(0, 50).map((id) => byId[String(id)]).filter(Boolean),
      },
    });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error fetching conversation info: " + error.message });
  }
};

// Toggle pin state for the CURRENT USER only — adds/removes their
// own id from pinnedBy. No restriction on which conversation types
// can be pinned (direct, course, and group are all pinnable); the
// only requirement is being a participant, same check used
// throughout this file for every other per-conversation action.
exports.togglePin = async (req, res) => {
  try {
    if (!isValidId(req.params.conversationId)) {
      return res.status(400).json({ status: "error", message: "Invalid conversation id" });
    }
    const conversation = await Conversation.findById(req.params.conversationId);
    if (!conversation || !conversation.participantIds.includes(req.user.id)) {
      return res.status(403).json({ status: "error", message: "Not a participant in this conversation" });
    }

    const alreadyPinned = conversation.pinnedBy.includes(req.user.id);
    if (alreadyPinned) {
      conversation.pinnedBy = conversation.pinnedBy.filter((id) => id !== req.user.id);
    } else {
      conversation.pinnedBy.push(req.user.id);
    }
    await conversation.save();

    res.status(200).json({ status: "success", data: { pinned: !alreadyPinned } });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error toggling pin: " + error.message });
  }
};

exports.getMessages = async (req, res) => {
  try {
    if (!isValidId(req.params.conversationId)) {
      return res.status(400).json({ status: "error", message: "Invalid conversation id" });
    }
    const conversation = await Conversation.findById(req.params.conversationId);
    if (!conversation || !conversation.participantIds.includes(req.user.id)) {
      return res.status(403).json({ status: "error", message: "Not a participant in this conversation" });
    }

    // Opening the chat means everything waiting here is both delivered and read.
    await Message.updateMany(
      {
        conversationId: req.params.conversationId,
        senderId: { $ne: req.user.id },
        readBy: { $ne: req.user.id },
        hiddenFor: { $ne: req.user.id },
      },
      { $addToSet: { readBy: req.user.id, deliveredTo: req.user.id } }
    );
    if ((conversation.markedUnreadBy || []).includes(req.user.id)) {
      conversation.markedUnreadBy = conversation.markedUnreadBy.filter((id) => id !== req.user.id);
      await conversation.save();
    }

    // Messages this person deleted "for me", and anything from before they deleted the whole chat, stay out of their view.
    const filter = { conversationId: req.params.conversationId, hiddenFor: { $ne: req.user.id } };
    const clearedAt = (conversation.clearedAt || []).find((entry) => entry.userId === req.user.id)?.at;
    if (clearedAt) filter.createdAt = { $gt: clearedAt };

    const messages = await Message.find(filter).sort({ createdAt: 1 });

    // Who wrote each message, resolved in one batched query.
    const senderIds = [...new Set(messages.map((m) => String(m.senderId)))].filter(isValidId);
    const senders = senderIds.length ? await User.find({ _id: { $in: senderIds } }).select("_id name username").lean() : [];
    const people = {};
    senders.forEach((u) => {
      people[String(u._id)] = { name: u.name, username: u.username };
    });

    const data = messages.map((m) => viewMessage(m, { me: req.user.id, conversation, people }));
    res.status(200).json({ status: "success", count: data.length, data });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error fetching messages: " + error.message });
  }
};

// ---- Sending ---------------------------------------------------------------------------------------

// Everything a send needs settled before anything is stored: the chat, the permission, and what a block means (as in WhatsApp).
//  - you blocked them: you have to unblock them first;
//  - they blocked you: your message is accepted and shows as "sent" to you, but it never reaches them (it is hidden from
//    their view, they get no notification, and it is never marked delivered or read). You are not told you were blocked.
// Replies and returns null when the send must stop.
const prepareSend = async (req, res) => {
  if (!isValidId(req.params.conversationId)) {
    res.status(400).json({ status: "error", message: "Invalid conversation id" });
    return null;
  }
  const conversation = await Conversation.findById(req.params.conversationId);
  if (!conversation || !conversation.participantIds.includes(req.user.id)) {
    res.status(403).json({ status: "error", message: "Not a participant in this conversation" });
    return null;
  }
  let suppressedFor = [];
  if (conversation.type === "direct") {
    const otherId = conversation.participantIds.find((id) => id !== req.user.id);
    if (otherId) {
      const { byMe, byThem } = await peopleService.blockState(req.user.id, [otherId]);
      if (byMe.has(String(otherId))) {
        res.status(403).json({ status: "error", code: "BLOCKED_BY_YOU", message: "You blocked this person. Unblock them to send a message." });
        return null;
      }
      if (byThem.has(String(otherId))) suppressedFor = [otherId];
    }
  }
  return { conversation, suppressedFor };
};

// Stores one message and delivers it. `makeFields` runs only for a NEW message, so a repeat of one already stored (same
// clientId, for example a retry after a dropped connection) is answered at once and nothing is uploaded or sent twice.
const storeAndDeliver = async ({ req, res, conversation, suppressedFor, makeFields }) => {
  const clientId = typeof req.body.clientId === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(req.body.clientId) ? req.body.clientId : null;
  const findEarlier = () =>
    Message.findOne({ conversationId: req.params.conversationId, senderId: req.user.id, clientId });
  if (clientId) {
    const earlier = await findEarlier();
    if (earlier) return res.status(200).json({ status: "success", data: earlier });
  }

  const fields = await makeFields();
  let message;
  try {
    message = await Message.create({
      conversationId: req.params.conversationId,
      senderId: req.user.id,
      readBy: [req.user.id],
      hiddenFor: suppressedFor,
      ...fields,
      ...(clientId ? { clientId } : {}),
    });
  } catch (error) {
    // Two copies arrived at the same moment: the database kept one, so hand back that one.
    if (clientId && error && error.code === 11000) {
      const earlier = await findEarlier();
      if (earlier) return res.status(200).json({ status: "success", data: earlier });
    }
    throw error;
  }

  conversation.lastMessageAt = new Date();
  // A new message brings a deleted chat back for the people who deleted it, except anyone who blocked the sender.
  conversation.hiddenFor = suppressedFor.length ? (conversation.hiddenFor || []).filter((id) => suppressedFor.includes(id)) : [];
  await conversation.save();

  if (conversation.type === "direct" && suppressedFor.length === 0) {
    const recipientId = conversation.participantIds.find((id) => id !== req.user.id);
    const shown = fields.text ? fields.text : attachmentLabel(fields.fileType);
    // A muted chat sends no push notification (the message still arrives and counts as unread).
    const muted = (conversation.mutedBy || []).includes(recipientId);
    if (!muted) notifyUsers({
      recipientIds: recipientId,
      type: "new_message",
      // Push only: a new message shows on the Messages screen (unread counts), not in the notification list.
      inApp: false,
      title: "New message",
      message: shown.length > 80 ? shown.slice(0, 80) + "..." : shown,
      link: `/messages/${req.params.conversationId}`,
      context: { conversationId: req.params.conversationId },
    });
    // Live to their open devices (the same short preview the push carries, nothing more).
    publishMessage({
      recipientIds: [recipientId],
      conversationId: req.params.conversationId,
      messageId: message._id,
      senderId: req.user.id,
      text: shown,
      createdAt: message.createdAt,
    });
  }
  return res.status(201).json({ status: "success", data: message });
};

exports.sendMessage = async (req, res) => {
  try {
    const prepared = await prepareSend(req, res);
    if (!prepared) return;
    const { text } = req.body;
    if (typeof text !== "string" || !text.trim()) {
      return res.status(400).json({ status: "error", message: "text is required" });
    }
    await storeAndDeliver({ req, res, ...prepared, makeFields: async () => ({ text: text.trim() }) });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error sending message: " + error.message });
  }
};

const cloudinaryKind = (mime) => (String(mime).startsWith("image/") ? "image" : String(mime).startsWith("video/") ? "video" : "raw");
const safeFileName = (name) =>
  String(name || "file").split(/[\\/]/).pop().replace(/[\u0000-\u001F\u007F]/g, "").trim().slice(0, 100) || "file";

/**
 * Send a photo, video or document (PDF, DOC, DOCX), with an optional caption in `text`. The file arrives as multipart form
 * data in the field "file" (already size- and content-checked by the upload middleware). Blocks, duplicates, notifications
 * and live delivery behave exactly as for a text message.
 */
exports.sendMedia = async (req, res) => {
  try {
    const prepared = await prepareSend(req, res);
    if (!prepared) return;
    const file = req.file;
    if (!file) return res.status(400).json({ status: "error", message: "Choose a file to send." });
    const caption = typeof req.body.text === "string" ? req.body.text.trim().slice(0, 1000) : "";
    await storeAndDeliver({
      req,
      res,
      ...prepared,
      makeFields: async () => {
        let uploaded;
        try {
          uploaded = await uploadBufferToCloudinary(file.buffer, "unilink/chat", cloudinaryKind(file.mimetype));
        } catch (error) {
          console.error("Chat media upload failed:", error && error.message);
          const failure = new Error("upload failed");
          failure.userSafe = true;
          throw failure;
        }
        return { text: caption, fileUrl: uploaded.secure_url, fileName: safeFileName(file.originalname), fileType: file.mimetype, fileSize: file.size };
      },
    });
  } catch (error) {
    if (error && error.userSafe) {
      return res.status(502).json({ status: "error", userSafe: true, message: "Could not upload that file. Please try again." });
    }
    res.status(500).json({ status: "error", message: "Error sending file: " + error.message });
  }
};

/**
 * Edit a text message belonging to the current user.
 * Attachments are intentionally not editable.
 */
exports.editMessage = async (req, res) => {
  try {
    const { conversationId, messageId } = req.params;
    const { text } = req.body;

    if (!isValidId(conversationId) || !isValidId(messageId)) {
      return res.status(400).json({
        status: "error",
        message: "Invalid conversation or message id",
      });
    }

    const conversation = await Conversation.findById(conversationId);
    if (!conversation || !conversation.participantIds.includes(req.user.id)) {
      return res.status(403).json({
        status: "error",
        message: "Not a participant in this conversation",
      });
    }

    if (!text || !text.trim()) {
      return res.status(400).json({
        status: "error",
        message: "text is required",
      });
    }

    const message = await Message.findOne({
      _id: messageId,
      conversationId,
    });

    if (!message) {
      return res.status(404).json({
        status: "error",
        message: "Message not found",
      });
    }

    if (message.senderId !== req.user.id) {
      return res.status(403).json({
        status: "error",
        message: "You can only edit your own messages",
      });
    }

    if (message.unsentAt) {
      return res.status(400).json({
        status: "error",
        message: "This message was unsent",
      });
    }

    if (message.fileUrl) {
      return res.status(400).json({
        status: "error",
        message: "File messages cannot be edited",
      });
    }

    message.text = text.trim();
    message.editedAt = new Date();
    await message.save();

    res.status(200).json({
      status: "success",
      data: message,
    });
  } catch (error) {
    res.status(500).json({
      status: "error",
      message: "Error editing message: " + error.message,
    });
  }
};

/**
 * Toggle/change the current user's reaction on a message.
 *
 * Same emoji  -> remove reaction.
 * Different emoji -> replace existing reaction.
 * No reaction -> add reaction.
 */
exports.toggleReaction = async (req, res) => {
  try {
    const { conversationId, messageId } = req.params;
    const { emoji } = req.body;

    if (!isValidId(conversationId) || !isValidId(messageId)) {
      return res.status(400).json({
        status: "error",
        message: "Invalid conversation or message id",
      });
    }

    const allowedEmojis = ["👍", "❤️", "😂", "😮", "😢", "😡"];

    if (!allowedEmojis.includes(emoji)) {
      return res.status(400).json({
        status: "error",
        message: "Unsupported reaction",
      });
    }

    const conversation = await Conversation.findById(conversationId);
    if (!conversation || !conversation.participantIds.includes(req.user.id)) {
      return res.status(403).json({
        status: "error",
        message: "Not a participant in this conversation",
      });
    }

    const message = await Message.findOne({
      _id: messageId,
      conversationId,
    });

    if (!message) {
      return res.status(404).json({
        status: "error",
        message: "Message not found",
      });
    }

    if (message.unsentAt) {
      return res.status(400).json({
        status: "error",
        message: "This message was unsent",
      });
    }

    const existingIndex = message.reactions.findIndex(
      (reaction) => reaction.userId === req.user.id
    );

    if (existingIndex >= 0) {
      if (message.reactions[existingIndex].emoji === emoji) {
        message.reactions.splice(existingIndex, 1);
      } else {
        message.reactions[existingIndex].emoji = emoji;
      }
    } else {
      message.reactions.push({
        userId: req.user.id,
        emoji,
      });
    }

    await message.save();

    res.status(200).json({
      status: "success",
      data: message,
    });
  } catch (error) {
    res.status(500).json({
      status: "error",
      message: "Error updating reaction: " + error.message,
    });
  }
};

// ---- Message and chat options -------------------------------------------------------------------

// Loads the conversation and checks the person belongs to it. Returns the conversation, or null after replying.
const loadMyConversation = async (req, res) => {
  if (!isValidId(req.params.conversationId)) {
    res.status(400).json({ status: "error", message: "Invalid conversation id" });
    return null;
  }
  const conversation = await Conversation.findById(req.params.conversationId);
  if (!conversation || !conversation.participantIds.includes(req.user.id)) {
    res.status(403).json({ status: "error", message: "Not a participant in this conversation" });
    return null;
  }
  return conversation;
};

/**
 * Unsend: the sender takes a message back for everyone. It stays in the chat as "This message was unsent" with no words, file
 * or reactions. A report already filed keeps its own copy of the message as evidence, so unsending cannot erase one.
 */
exports.unsendMessage = async (req, res) => {
  try {
    if (!isValidId(req.params.messageId)) {
      return res.status(400).json({ status: "error", message: "Invalid message id" });
    }
    const conversation = await loadMyConversation(req, res);
    if (!conversation) return;

    const message = await Message.findOne({ _id: req.params.messageId, conversationId: req.params.conversationId });
    if (!message) return res.status(404).json({ status: "error", message: "Message not found" });
    if (message.senderId !== req.user.id) {
      return res.status(403).json({ status: "error", message: "You can only unsend your own messages" });
    }

    if (!message.unsentAt) {
      const oldFile = message.fileUrl;
      message.unsentAt = new Date();
      message.text = "";
      message.fileUrl = undefined;
      message.reactions = [];
      await message.save();
      deleteChatFile(message._id, oldFile); // not awaited
    }
    res.status(200).json({ status: "success", data: viewMessage(message, { me: req.user.id, conversation }) });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error unsending message: " + error.message });
  }
};

/** Delete for me: removes a message from this person's view only. Anyone in the chat can do this to any message. */
exports.hideMessage = async (req, res) => {
  try {
    if (!isValidId(req.params.messageId)) {
      return res.status(400).json({ status: "error", message: "Invalid message id" });
    }
    const conversation = await loadMyConversation(req, res);
    if (!conversation) return;

    const result = await Message.updateOne(
      { _id: req.params.messageId, conversationId: req.params.conversationId },
      { $addToSet: { hiddenFor: req.user.id } }
    );
    if (!result || result.matchedCount === 0) return res.status(404).json({ status: "error", message: "Message not found" });
    res.status(200).json({ status: "success", data: { hidden: true } });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error deleting message: " + error.message });
  }
};

/** Mute or unmute a chat for this person: no push notification while muted. */
exports.toggleMute = async (req, res) => {
  try {
    const conversation = await loadMyConversation(req, res);
    if (!conversation) return;
    const wasMuted = (conversation.mutedBy || []).includes(req.user.id);
    conversation.mutedBy = wasMuted ? conversation.mutedBy.filter((id) => id !== req.user.id) : [...(conversation.mutedBy || []), req.user.id];
    await conversation.save();
    res.status(200).json({ status: "success", data: { muted: !wasMuted } });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error updating mute: " + error.message });
  }
};

/**
 * Delete chat for me: it leaves this person's list and their history is cleared from now. The other people keep everything.
 * A new message brings the chat back, starting fresh for the person who deleted it.
 */
exports.hideConversation = async (req, res) => {
  try {
    const conversation = await loadMyConversation(req, res);
    if (!conversation) return;
    if (!(conversation.hiddenFor || []).includes(req.user.id)) {
      conversation.hiddenFor = [...(conversation.hiddenFor || []), req.user.id];
    }
    conversation.clearedAt = [...(conversation.clearedAt || []).filter((entry) => entry.userId !== req.user.id), { userId: req.user.id, at: new Date() }];
    conversation.pinnedBy = (conversation.pinnedBy || []).filter((id) => id !== req.user.id);
    await conversation.save();
    // Nothing from the deleted history should keep counting as unread.
    await Message.updateMany({ conversationId: req.params.conversationId, readBy: { $ne: req.user.id } }, { $addToSet: { readBy: req.user.id } });
    res.status(200).json({ status: "success", data: { deleted: true } });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error deleting chat: " + error.message });
  }
};

/** Mark a chat as read from the list: everything this person can see counts as read, and any "unread" mark goes. */
exports.markRead = async (req, res) => {
  try {
    const conversation = await loadMyConversation(req, res);
    if (!conversation) return;
    await Message.updateMany(
      { conversationId: req.params.conversationId, senderId: { $ne: req.user.id }, readBy: { $ne: req.user.id }, hiddenFor: { $ne: req.user.id } },
      { $addToSet: { readBy: req.user.id, deliveredTo: req.user.id } }
    );
    if ((conversation.markedUnreadBy || []).includes(req.user.id)) {
      conversation.markedUnreadBy = conversation.markedUnreadBy.filter((id) => id !== req.user.id);
      await conversation.save();
    }
    res.status(200).json({ status: "success", data: { read: true } });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error marking as read: " + error.message });
  }
};

/** Mark a chat as unread: a personal reminder that stays until the person opens the chat (or marks it read). */
exports.markUnread = async (req, res) => {
  try {
    const conversation = await loadMyConversation(req, res);
    if (!conversation) return;
    if (!(conversation.markedUnreadBy || []).includes(req.user.id)) {
      conversation.markedUnreadBy = [...(conversation.markedUnreadBy || []), req.user.id];
      await conversation.save();
    }
    res.status(200).json({ status: "success", data: { unread: true } });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error marking as unread: " + error.message });
  }
};
