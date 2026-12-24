const mongoose = require("mongoose");

const messageSchema = new mongoose.Schema({
  conversationId: { type: String, required: true },
  senderId: { type: String, required: true },
  text: String,
  fileUrl: String, // for voice notes / file sharing, once uploaded via the same Cloudinary path as other file features
  // What an attachment is, so the app can draw a picture, a video or a document card (set only when fileUrl is).
  fileName: String,
  fileType: String,
  fileSize: Number,
  readBy: { type: [String], default: [] },
  editedAt: { type: Date, default: null },
  // Unsend: the message keeps its place in the chat but loses its words, file and reactions (see services/messageView.js).
  unsentAt: { type: Date, default: null },
  // "Delete for me": people who removed this message from THEIR view only.
  hiddenFor: { type: [String], default: [] },
  // People whose phone has fetched the message (read implies delivered).
  deliveredTo: { type: [String], default: [] },
  // Chosen by the sender's phone for each message it sends. If the same message is sent twice (a retry after a dropped
  // connection), the server recognises it and keeps just one.
  clientId: { type: String, default: null },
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

messageSchema.index(
  { conversationId: 1, senderId: 1, clientId: 1 },
  { unique: true, partialFilterExpression: { clientId: { $type: "string" } } }
);

module.exports = mongoose.model("Message", messageSchema);
