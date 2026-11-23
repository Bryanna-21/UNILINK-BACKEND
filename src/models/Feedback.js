const mongoose = require("mongoose");

// "Report a problem" (and ideas) sent by signed-in people from the app or the website. Read and handled by
// admins (routes/adminFeedback.routes.js). Holds personal data (the person's account and what they typed), so it is
// described in the Privacy Notice and erased when the person deletes their account (profile.controller.js).
const feedbackSchema = new mongoose.Schema({
  // A short code shown to the person, so they can quote it when they write to us.
  reference: { type: String, required: true, unique: true },
  userId: { type: String, required: true },
  // The person's university when they sent it. Assigned admins only see their own university's reports.
  universityId: { type: String, default: null },
  category: { type: String, enum: ["bug", "idea", "other"], required: true },
  message: { type: String, required: true },
  // Only what the app adds by itself. Nothing else a client sends is kept (utils/feedback.rules.js).
  context: {
    platform: { type: String, default: "" },
    appVersion: { type: String, default: "" },
    screen: { type: String, default: "" },
    userAgent: { type: String, default: "" },
  },
  status: { type: String, enum: ["new", "seen", "closed"], default: "new" },
  handledBy: { type: String, default: null },
  handledAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now },
});

feedbackSchema.index({ status: 1, createdAt: -1 });
feedbackSchema.index({ universityId: 1, status: 1, createdAt: -1 });
feedbackSchema.index({ userId: 1 });

module.exports = mongoose.model("Feedback", feedbackSchema);
