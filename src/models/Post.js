const mongoose = require("mongoose");

const postSchema = new mongoose.Schema({
  userId: {
    type: String,
    required: true,
    index: true,
  },

  universityId: {
    type: String,
    default: null,
    index: true,
  },

  // Optional — set only when this post was made INSIDE a community's
  // feed (see community_v2.controller.js's createCommunityPost). Null
  // means it's a regular main-feed post, same as before this field
  // existed. A community post is still also universityId-scoped
  // (inherited from the community itself), so a superadmin's
  // platform-wide feed view still sees it if they query broadly.
  communityId: {
    type: String,
    default: null,
    index: true,
  },

  // Who the post is for (utils/postAudience.js): everyone, university, universities, followers, friends,
  // people. Posts made before this existed have no value and are read as "university".
  audience: {
    type: String,
    enum: ["everyone", "university", "universities", "followers", "friends", "people"],
    default: "university",
  },
  audienceUniversityIds: { type: [String], default: [] },

  // Starter posts made by scripts/seedPosts.js: isSeed marks them, seedKey makes a re-run skip what exists.
  isSeed: { type: Boolean, default: false },
  seedKey: { type: String, default: null },
  audienceUserIds: { type: [String], default: [] },

  // When present, this post is a reshare of another post.
  // The original post remains the source of truth; the reshare
  // belongs to the user who reshared it.
  reshareOf: {
    type: String,
    default: null,
    index: true,
  },

  // Optional: the title requirement was removed. A post is now text, photos, videos or a mix;
  // createPost enforces that it has at least one of them. Existing posts keep their titles.
  title: {
    type: String,
    trim: true,
    maxlength: 200,
    default: "",
  },

  content: {
    type: String,
    trim: true,
    maxlength: 5000,
    default: "",
  },

  // Deprecated legacy field.
  // Kept so existing documents remain readable.
  mediaUrl: String,

  media: [
    {
      url: {
        type: String,
        required: true,
      },

      type: {
        type: String,
        enum: ["image", "video", "document"],
        required: true,
      },

      publicId: {
        type: String,
        required: true,
      },

      mimeType: {
        type: String,
        default: null,
      },

      originalName: {
        type: String,
        default: null,
      },

      // The shape the photo or video is shown in, recorded at upload so the app can size its box before it loads.
      // Older posts have none (null) and keep the old fixed-height box.
      width: {
        type: Number,
        default: null,
      },

      height: {
        type: Number,
        default: null,
      },

      pageCount: {
        type: Number,
        default: 0,
        min: 0,
      },

      // How many pages the document really has. pageCount is how many were drawn (long documents are
      // capped), so "Showing the first 100 of 340 pages" can be said honestly.
      totalPages: {
        type: Number,
        default: 0,
        min: 0,
      },

      processingStatus: {
        type: String,
        enum: ["pending", "ready", "failed"],
        default: "ready",
      },
      // How many times the background job has tried to render this document (it stops after 3).
      renderAttempts: { type: Number, default: 0 },

      pages: [
        {
          page: {
            type: Number,
            required: true,
            min: 1,
          },

          url: {
            type: String,
            required: true,
          },

          publicId: {
            type: String,
            required: true,
          },
        },
      ],
    },
  ],

  likes: {
    type: Number,
    default: 0,
    min: 0,
  },

  commentsCount: {
    type: Number,
    default: 0,
    min: 0,
  },

  score: {
    type: Number,
    default: 0,
  },

  // Public preview link, set only by the author. Hidden from normal post queries.
  shareToken: { type: String, index: true, sparse: true, select: false },
  shareJoined: { type: [String], default: [], select: false },

  createdAt: {
    type: Date,
    default: Date.now,
    index: true,
  },
});

module.exports = mongoose.model("Post", postSchema);
