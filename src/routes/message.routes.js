const router = require("express").Router();
const { contentLimits } = require("../middleware/rateLimit.middleware");
const ctrl = require("../controllers/message.controller");
const auth = require("../middleware/auth.middleware");
const { requireFeature } = require("../middleware/featureGuard");
const { uploadChatMedia } = require("../middleware/upload.middleware");

router.get("/", auth, ctrl.getMyConversations);
const pushMessage = require("../middleware/messagePush.middleware").createMessagePush({
  Conversation: require("../models/Conversation"),
  User: require("../models/User"),
  send: require("../utils/push.util").sendPushNotification,
});

router.post("/start", auth, contentLimits.community, requireFeature("messaging"), ctrl.startConversation);

router.get("/course/:courseId", auth, ctrl.getCourseConversation);
router.post("/:conversationId/join", auth, ctrl.joinConversation);
router.post("/:conversationId/members", auth, ctrl.addMember);
router.post("/:conversationId/leave", auth, ctrl.leaveConversation);

router.post("/:conversationId/pin", auth, ctrl.togglePin);
router.post("/:conversationId/mute", auth, ctrl.toggleMute);
router.post("/:conversationId/read", auth, ctrl.markRead);
router.post("/:conversationId/unread", auth, ctrl.markUnread);
router.delete("/:conversationId", auth, ctrl.hideConversation);
router.get("/:conversationId/info", auth, ctrl.getConversationInfo);
router.get("/:conversationId/messages", auth, ctrl.getMessages);
router.post("/:conversationId/messages", auth, pushMessage, contentLimits.message, requireFeature("messaging"), ctrl.sendMessage);
router.post("/:conversationId/media", auth, pushMessage, contentLimits.message, requireFeature("messaging"), require("../middleware/uploadSlots.middleware").uploadSlots(), uploadChatMedia, ctrl.sendMedia);
router.patch("/:conversationId/messages/:messageId", auth, requireFeature("messaging"), ctrl.editMessage);
router.post("/:conversationId/messages/:messageId/reactions", auth, ctrl.toggleReaction);
router.delete("/:conversationId/messages/:messageId", auth, ctrl.unsendMessage);
router.post("/:conversationId/messages/:messageId/hide", auth, ctrl.hideMessage);

module.exports = router;
