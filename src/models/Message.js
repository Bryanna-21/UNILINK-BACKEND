const mongoose = require("mongoose");

const messageSchema = new mongoose.Schema({
  conversationId: { type: String, required: true },
  senderId: { type: String, required: true },
  text: String,
  fileUrl: String, // for voice notes / file sharing, once uploaded via the same Cloudinary path as other file features
  readBy: { type: [String], default: [] },
  editedAt: { type: Date, default: null },
  // Unsend: the message keeps its place in the chat but loses its words, file and reactions (see services/messageView.js).
  unsentAt: { type: Date, default: null },
  // "Delete for me": people who removed this message from THEIR view only.
  hiddenFor: { type: [String], default: [] },
  // People whose phone has fetched the message (read implies delivered).
  deliveredTo: { type: [String], default: [] },
  reactions: {
    type: [
      {
        userId: { type: String, required: true },
        emoji: { type: String, required: true },
      },
    ],
    default: [],
  },
  createdAt: { type: Date, default: Date.now }
});

module.exports = mongoose.model("Message", messageSchema);
