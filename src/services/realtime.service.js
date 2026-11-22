"use strict";

// The real wiring for realtime.core.js. Requiring this file touches nothing: the socket, the models and the helpers
// are loaded on first use, and while the socket server is not running every call is a quiet no-op (tests, scripts).
const { createRealtime } = require("./realtime.core");

let instance = null;
function real() {
  if (!instance) {
    const socket = require("../socket");
    instance = createRealtime({
      emitToUser: socket.emitToUser,
      isUserOnline: socket.isUserOnline,
      loadActor: async (id) => {
        if (!/^[a-f\d]{24}$/i.test(id)) return null;
        return require("../models/User").findById(id).select("name avatarUrl").lean();
      },
      loadUnreadRows: (userId) => {
        const { typeFilter } = require("../utils/notification.rules");
        return require("../models/UserNotification").aggregate([
          { $match: { recipientId: userId, read: false, type: typeFilter("all") } },
          { $group: { _id: "$type", n: { $sum: 1 } } },
        ]);
      },
    });
  }
  return instance;
}

// Fire and forget: callers never wait for, or fail because of, the live channel.
const later = (fn) => {
  Promise.resolve()
    .then(fn)
    .catch((error) => console.error("✗ Realtime failed:", error && error.message));
};

module.exports = {
  publishNotifications: (args) => later(() => real().notificationsCreated(args)),
  publishCounts: (userId) => later(() => real().countsChanged(userId)),
  publishMessage: (args) => later(() => real().messageCreated(args)),
  // Ends every live connection of one person (their sessions were revoked).
  dropSockets: (userId) => {
    try {
      return require("../socket").disconnectUser(String(userId));
    } catch (error) {
      return false;
    }
  },
};
