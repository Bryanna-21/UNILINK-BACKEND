const { Server } = require("socket.io");
const jwt = require("jsonwebtoken");
const Conversation = require("./models/Conversation");
const User = require("./models/User");
const { authenticateSocket, originAllowed, createEventGuard } = require("./services/socketAuth");

let io = null;

const userRoom = (userId) => "user:" + String(userId);

// Attaches Socket.IO to the same HTTP server as the REST API.
// REST remains the source of truth for persisted messages.
// Socket.IO is used for ephemeral realtime events such as typing.
function initSocketServer(httpServer) {
  io = new Server(httpServer, {
    cors: {
      // Apps send no Origin and are always allowed; browsers only from CORS_ORIGINS in production (services/socketAuth.js).
      origin: (origin, callback) => callback(null, originAllowed(origin)),
    },
  });

  // The token must be validly signed AND belong to an account that may still sign in: not suspended, closed, removed,
  // or signed out of all devices (the same rules as the HTTP routes).
  io.use(async (socket, next) => {
    try {
      socket.user = await authenticateSocket({ token: socket.handshake.auth?.token, jwt, User, secret: process.env.JWT_SECRET });
      next();
    } catch (error) {
      next(new Error(error.safeMessage || "Invalid or expired token"));
    }
  });

  io.on("connection", (socket) => {
    const userId = String(socket.user.id);

    // More than 100 events in 10 seconds is a script, not a person: drop the connection.
    const withinLimit = createEventGuard({ max: 100, windowMs: 10000 });
    socket.onAny(() => {
      if (!withinLimit()) socket.disconnect(true);
    });

    // Each person has one private room, so a live notification reaches every device they have open (and no one
    // else). The room name comes from the verified token, never from anything the client sends.
    socket.join(userRoom(userId));

    // Administrators and superadmins share one staff room: admin notifications, emergency alerts and "a problem report
    // arrived" all go to it.
    if (socket.user.role === "admin" || socket.user.role === "superadmin") {
      socket.join("admins");
    }

    // Join a conversation's private realtime room.
    // Membership is checked against MongoDB before the socket is
    // allowed into the room. This prevents users from listening to
    // typing events for conversations they do not belong to.
    socket.on("conversation:join", async (conversationId, callback) => {
      try {
        if (!conversationId) {
          return callback?.({
            ok: false,
            message: "Conversation id is required",
          });
        }

        const conversation = await Conversation.findById(conversationId)
          .select("participantIds")
          .lean();

        if (!conversation) {
          return callback?.({
            ok: false,
            message: "Conversation not found",
          });
        }

        const isParticipant = conversation.participantIds.some(
          (id) => String(id) === userId
        );

        if (!isParticipant) {
          return callback?.({
            ok: false,
            message: "You are not a participant in this conversation",
          });
        }

        const room = `conversation:${String(conversationId)}`;
        socket.join(room);

        return callback?.({ ok: true });
      } catch (error) {
        console.error("Socket conversation join error:", error);
        return callback?.({
          ok: false,
          message: "Could not join conversation",
        });
      }
    });

    // Leave a conversation's realtime room.
    socket.on("conversation:leave", (conversationId) => {
      if (!conversationId) return;

      const room = `conversation:${String(conversationId)}`;

      socket.leave(room);
    });

    // Ephemeral typing event. Nothing is persisted.
    // Only sockets that successfully joined the conversation may emit
    // typing events into that conversation's room.
    socket.on("typing:start", (conversationId) => {
      if (!conversationId) return;

      const room = `conversation:${String(conversationId)}`;

      if (!socket.rooms.has(room)) return;

      socket.to(room).emit("typing:start", {
        conversationId: String(conversationId),
        userId,
      });
    });

    socket.on("typing:stop", (conversationId) => {
      if (!conversationId) return;

      const room = `conversation:${String(conversationId)}`;

      if (!socket.rooms.has(room)) return;

      socket.to(room).emit("typing:stop", {
        conversationId: String(conversationId),
        userId,
      });
    });
  });

  return io;
}

// Push a live event to connected admins.
// Kept for the existing admin notification system.
function emitToAdmins(event, payload) {
  if (!io) return;
  io.to("admins").emit(event, payload);
}

// Push a live event to every connected administrator AND superadmin (they share the "admins" room), for example "a problem
// report arrived". Same audience as emitToAdmins; the name says what the caller means.
function emitToStaff(event, payload) {
  if (!io) return;
  io.to("admins").emit(event, payload);
}

// Push a live event to one person (every device they have open). Does nothing before the server starts, and never
// throws: a broken live channel must not break the action that caused it.
function emitToUser(userId, event, payload) {
  if (!io || !userId) return false;
  try {
    io.to(userRoom(userId)).emit(event, payload);
    return true;
  } catch (error) {
    console.error("Socket emit error:", error && error.message);
    return false;
  }
}

// True when at least one socket of this person is connected. Cheap (an in-memory lookup), so callers can skip the
// work of building a payload for people who are offline: they get the push instead.
function isUserOnline(userId) {
  if (!io || !userId) return false;
  const room = io.of("/").adapter.rooms.get(userRoom(userId));
  return !!room && room.size > 0;
}

// Closes every live connection of one person. Called when their sessions are revoked (password change or reset,
// "sign out of all devices", account deletion, lecturer removal) so a socket opened with the old token cannot keep
// receiving notifications until it happens to reconnect.
function disconnectUser(userId) {
  if (!io || !userId) return false;
  try {
    io.in(userRoom(userId)).disconnectSockets(true);
    return true;
  } catch (error) {
    console.error("Socket disconnect error:", error && error.message);
    return false;
  }
}

// Push a live event to specific users (their private rooms). Safe to call before the server starts.
function emitToUsers(userIds, event, payload) {
  if (!io || !Array.isArray(userIds)) return;
  for (const id of userIds) {
    io.to(userRoom(id)).emit(event, payload);
  }
}

module.exports = { initSocketServer, emitToAdmins, emitToStaff, emitToUser, emitToUsers, isUserOnline, disconnectUser, userRoom };
