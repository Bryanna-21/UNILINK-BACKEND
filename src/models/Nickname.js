const mongoose = require("mongoose");

// A private name that only YOU see for another person, like a contact name. One per person you have named.
const nicknameSchema = new mongoose.Schema(
  {
    ownerId: { type: String, required: true },
    targetId: { type: String, required: true },
    nickname: { type: String, required: true, maxlength: 40 },
  },
  { timestamps: true }
);

nicknameSchema.index({ ownerId: 1, targetId: 1 }, { unique: true });

module.exports = mongoose.model("Nickname", nicknameSchema);
