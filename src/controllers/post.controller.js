const mongoose = require("mongoose");
const Post = require("../models/Post");
const User = require("../models/User");
const Comment = require("../models/Comment");
const Like = require("../models/Like");
const HiddenPost = require("../models/HiddenPost");
const postAccess = require("../services/postAccess.service");
const activity = require("../services/activity.notify");
const {
  uploadBufferToCloudinary,
  cloudinary,
} = require("../config/cloudinary");

const {
  renderDocumentBuffer,
} = require("../utils/documentRenderer");
const { normalizeAudience, isReshareable } = require("../utils/postAudience");
const { displaySize } = require("../utils/mediaSize");
const { encodeCursor, decodeCursor, parseLimit, olderThan } = require("../utils/feedCursor");
const { removePostLeftovers, trimResharesForAudience } = require("../services/postCleanup");
const UserNotification = require("../models/UserNotification");
const { renderAndStorePages } = require("../services/documentPages");

function getUserId(req) {
  return req.user?.id || req.user?._id || req.user?.userId;
}

function getUserRole(req) {
  return req.user?.role;
}

// Attaches a minimal { name } for each post's author without a
// separate round trip per post - one query for all authors involved,
// keyed by userId. Posts are stored with userId as a plain string
// (not a Mongoose ref), so this is a manual join, not .populate().
async function attachAuthorNames(posts) {
  const userIds = [...new Set(posts.map((p) => String(p.userId)))];
  const users = await User.find({ _id: { $in: userIds } })
    .select("_id name avatarUrl")
    .lean();

  const nameById = new Map(users.map((u) => [String(u._id), u.name]));
  const avatarById = new Map(users.map((u) => [String(u._id), u.avatarUrl || null]));

  return posts.map((p) => ({
    ...p,
    authorName: nameById.get(String(p.userId)) || "Unknown user",
    authorAvatarUrl: avatarById.get(String(p.userId)) || null,
  }));
}

exports.createPost = async (req, res) => {
  try {
    const userId = getUserId(req);

    if (!userId) {
      return res.status(401).json({
        status: "error",
        message: "Authenticated user information is missing",
      });
    }

    const title = typeof req.body.title === "string"
      ? req.body.title.trim()
      : "";

    const content = typeof req.body.content === "string"
      ? req.body.content.trim()
      : "";

    const files = req.files || [];

    if (!content && files.length === 0) {
      return res.status(400).json({
        status: "error",
        message: "Add some text, a photo or a video to post.",
      });
    }

    if (title.length > 200) {
      return res.status(400).json({
        status: "error",
        message: "Title must be 200 characters or fewer",
      });
    }

    if (content.length > 5000) {
      return res.status(400).json({
        status: "error",
        message: "Posts can be up to 5000 characters",
      });
    }

    if (files.filter((f) => f.mimetype.startsWith("video/")).length > 1) {
      return res.status(400).json({
        status: "error",
        message: "You can attach one video per post.",
      });
    }

    const documentMimeTypes = new Set([
      "application/pdf",
      "application/msword",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ]);

    const documentFiles = files.filter((f) =>
      documentMimeTypes.has(f.mimetype)
    );

    if (documentFiles.length > 1) {
      return res.status(400).json({
        status: "error",
        message: "You can attach one document per post.",
      });
    }

    if (documentFiles.length > 0 && files.length > 1) {
      return res.status(400).json({
        status: "error",
        message:
          "A document must be posted by itself. Remove the other attachments.",
      });
    }

    // Who the post is for. Checked before anything is uploaded, so a bad choice wastes nothing.
    const chosenAudience = normalizeAudience(req.body);
    if (!chosenAudience.ok) {
      return res.status(400).json({ status: "error", message: chosenAudience.message });
    }
    const audienceFields = chosenAudience.value;

    const requester = await User.findById(userId).select("universityId");

    let media = [];

    /*
     * Documents are deliberately split into two phases:
     *
     * 1. Upload the original document and create the post immediately.
     * 2. Render/upload preview pages after the response has been sent.
     *
     * This prevents LibreOffice/pdftoppm/page uploads from blocking the
     * user's post creation request.
     */
    if (documentFiles.length > 0) {
      const file = documentFiles[0];

      try {
        const result = await uploadBufferToCloudinary(
          file.buffer,
          "unilink/posts",
          "raw"
        );

        media = [
          {
            url: result.secure_url,
            type: "document",
            publicId: result.public_id,
            mimeType: file.mimetype,
            originalName: file.originalname || null,
            pageCount: 0,
            processingStatus: "pending",
            pages: [],
          },
        ];

        const post = await Post.create({
          userId,
          universityId: requester?.universityId || null,
          title,
          content,
          media,
          ...audienceFields,
        });

        activity.notifyPostMentions({ actorId: userId, post }); // not awaited

        /*
         * Do the expensive document work after the HTTP response has
         * already been prepared. The original buffer remains available
         * to this callback without another upload/download round trip.
         */
        setImmediate(async () => {
          // Pages are rendered and saved a few at a time, so page 1 is on screen within seconds even
          // for a long document. A failure keeps whatever pages were already saved.
          const outcome = await renderAndStorePages({
            Post,
            postId: post._id,
            publicId: result.public_id,
            buffer: file.buffer,
            mimeType: file.mimetype,
            originalName: file.originalname,
            render: renderDocumentBuffer,
            uploadPage: (buffer, folder) => uploadBufferToCloudinary(buffer, folder, "image"),
          });
          console.log(
            `Document processing ${outcome.status} for post ${post._id}: ${outcome.pageCount} pages`
          );
        });

        return res.status(201).json({
          status: "success",
          message: "Post created successfully",
          data: post,
        });
      } catch (uploadError) {
        console.error(
          "Document upload failed:",
          uploadError.message
        );

        return res.status(502).json({
          status: "error",
          message:
            "The document could not be uploaded. Please try again.",
        });
      }
    }

    /*
     * Images and videos keep the existing synchronous path. These do not
     * require LibreOffice or page rendering, so the request remains simple.
     */
    if (files.length > 0) {
      try {
        const uploads = await Promise.all(
          files.map(async (file) => {
            const resourceType = file.mimetype.startsWith("video/")
              ? "video"
              : "image";

            const result = await uploadBufferToCloudinary(
              file.buffer,
              "unilink/posts",
              resourceType
            );

            return {
              url: result.secure_url,
              type: resourceType,
              publicId: result.public_id,
              ...displaySize(result),
            };
          })
        );

        media = uploads;
      } catch (uploadError) {
        console.error(
          "Post media upload failed:",
          uploadError.message
        );

        return res.status(502).json({
          status: "error",
          message:
            "One or more media files failed to upload. Please try again.",
        });
      }
    }

    const post = await Post.create({
      userId,
      universityId: requester?.universityId || null,
      title,
      content,
      media,
      ...audienceFields,
    });

    activity.notifyPostMentions({ actorId: userId, post }); // not awaited

    return res.status(201).json({
      status: "success",
      message: "Post created successfully",
      data: post,
    });
  } catch (error) {
    console.error("Create post error:", error);

    return res.status(500).json({
      status: "error",
      message: "Error creating post: " + error.message,
    });
  }
};

exports.getFeed = async (req, res) => {
  try {
    const userId = getUserId(req);

    // Each post is for the audience its author chose (everyone, their university, chosen universities,
    // followers, friends or chosen people), so the feed is "what this person may see", not "their
    // university's posts". A platform moderator sees everything, as before.
    const visible = await postAccess.visibleFilter(userId);
    if (visible === false) {
      return res.status(404).json({ status: "error", message: "User not found" });
    }
    const feedFilter = visible ? { $and: [visible] } : {};

    // Members-only community posts have their own membership-gated endpoint
    // (community_v2). Without this filter they were listed on everyone's main feed.
    feedFilter.communityId = null;

    // Optional search: ?q= matches post text, title, or the author's name. The text is
    // escaped before it reaches $regex ("(" or ".*" must not crash or hang the server),
    // and queries under 2 characters are ignored.
    const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 50) : "";
    if (q.length >= 2) {
      const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      // Anyone can be found by name; the audience filter above still decides which of their posts show.
      const authorFilter = { name: rx, deletedAt: null };
      const authors = await User.find(authorFilter).select("_id").limit(100).lean();
      feedFilter.$or = [
        { content: rx },
        { title: rx },
        { userId: { $in: authors.map((a) => String(a._id)) } },
      ];
    }

    // Paging: ?limit= (1 to 50, default 50) and ?before= (the nextCursor of the previous page).
    const limit = parseLimit(req.query.limit);
    const cursor = decodeCursor(req.query.before);
    if (cursor && cursor.error) {
      return res.status(400).json({ status: "error", message: cursor.error });
    }

    const hiddenPosts = await HiddenPost.find({ userId })
      .select("postId")
      .lean();

    const hiddenIds = hiddenPosts
      .map((x) => String(x.postId))
      .filter((id) => mongoose.Types.ObjectId.isValid(id));

    if (hiddenIds.length > 0) {
      feedFilter._id = { $nin: hiddenIds };
    }

    // Anyone blocked either way is left out of the feed.
    const blockedAuthors = await postAccess.blockedIdsFor(userId);
    if (blockedAuthors.length > 0) {
      feedFilter.userId = { $nin: blockedAuthors };
    }

    if (cursor) {
      feedFilter.$and = [...(feedFilter.$and || []), olderThan(cursor, (id) => new mongoose.Types.ObjectId(id))];
    }

    // One extra row tells us whether there is another page.
    const fetched = await Post.find(feedFilter)
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit + 1)
      .lean();
    const hasMore = fetched.length > limit;
    const posts = hasMore ? fetched.slice(0, limit) : fetched;
    const nextCursor = hasMore ? encodeCursor(posts[posts.length - 1]) : null;

    const postsWithAuthors = await attachAuthorNames(posts);

    // One query for every post this user has liked among the ones
    // just fetched, not one query per post — same batching principle
    // as attachAuthorNames above, applied to like status instead of
    // author names.
    const postIds = postsWithAuthors.map((p) => String(p._id));
    const userLikes = await Like.find({ userId, postId: { $in: postIds } }).select("postId").lean();
    const likedPostIds = new Set(userLikes.map((l) => l.postId));

    const postsWithLikeStatus = postsWithAuthors.map((p) => ({
      ...p,
      liked: likedPostIds.has(String(p._id)),
    }));

    return res.status(200).json({
      status: "success",
      count: postsWithLikeStatus.length,
      hasMore,
      nextCursor,
      data: postsWithLikeStatus,
    });
  } catch (error) {
    console.error("Get feed error:", error);

    return res.status(500).json({
      status: "error",
      message: "Error fetching feed: " + error.message,
    });
  }
};

// GET /api/posts/user/:userId - a user's main-feed posts, newest first.
// Same university isolation as getFeed. Community posts are excluded
// (communityId: null) because they're visible only to community
// members; listing them on a public profile would leak them.
exports.getPostsByUser = async (req, res) => {
  try {
    const requesterId = getUserId(req);
    const { userId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({ status: "error", message: "Invalid user id" });
    }

    const target = await User.findById(userId).select("deletedAt");
    if (!target || target.deletedAt) {
      return res.status(404).json({ status: "error", message: "User not found" });
    }

    // People can be opened across universities (following is universal); blocking still hides them.
    if (!(await postAccess.canViewUser(requesterId, userId))) {
      return res.status(404).json({ status: "error", message: "User not found" });
    }

    // Only the posts this viewer is in the audience of.
    const visible = await postAccess.visibleFilter(requesterId);
    if (visible === false) {
      return res.status(404).json({ status: "error", message: "User not found" });
    }
    const query = { userId: String(userId), communityId: null, reshareOf: null };
    if (visible) query.$and = [visible];

    const posts = await Post.find(query)
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();

    const withAuthors = await attachAuthorNames(posts);
    const postIds = withAuthors.map((p) => String(p._id));
    const likes = await Like.find({ userId: requesterId, postId: { $in: postIds } }).select("postId").lean();
    const liked = new Set(likes.map((l) => l.postId));

    return res.status(200).json({
      status: "success",
      count: withAuthors.length,
      data: withAuthors.map((p) => ({ ...p, liked: liked.has(String(p._id)) })),
    });
  } catch (error) {
    console.error("Get posts by user error:", error);
    return res.status(500).json({ status: "error", message: "Error fetching user posts: " + error.message });
  }
};

exports.getPostById = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = getUserId(req);

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        status: "error",
        message: "Invalid post id",
      });
    }

    const post = await Post.findById(id).lean();

    if (!post) {
      return res.status(404).json({
        status: "error",
        message: "Post not found",
      });
    }

    // University, community membership and blocking. A refusal looks exactly like "no such post".
    if (!(await postAccess.canViewPost(userId, post))) {
      return res.status(404).json({
        status: "error",
        message: "Post not found",
      });
    }

    const [postWithAuthor] = await attachAuthorNames([post]);
    const existingLike = await Like.findOne({ userId, postId: id }).select("_id").lean();

    return res.status(200).json({
      status: "success",
      data: { ...postWithAuthor, liked: !!existingLike },
    });
  } catch (error) {
    console.error("Get post error:", error);

    return res.status(500).json({
      status: "error",
      message: "Error fetching post: " + error.message,
    });
  }
};

// Deletion is allowed for the post's original author OR any admin.
// Everyone else gets a 403, same as before - this just adds the
// admin bypass that was previously missing entirely.
/**
 * PATCH /api/posts/:id/audience
 * The author changes who a post is for. Only the author, and only for their own ordinary posts (not community
 * posts, not reshares). Narrowing the audience also removes reshares that would keep showing the post to people
 * the new audience leaves out (see services/postCleanup.js).
 */
exports.updatePostAudience = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = getUserId(req);
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ status: "error", message: "Invalid post id" });
    }
    const chosen = normalizeAudience(req.body);
    if (!chosen.ok) {
      return res.status(400).json({ status: "error", message: chosen.message });
    }
    const post = await Post.findById(id);
    if (!post) {
      return res.status(404).json({ status: "error", message: "Post not found" });
    }
    if (String(post.userId) !== String(userId)) {
      return res.status(403).json({ status: "error", message: "You can only change the audience of your own posts" });
    }
    if (post.communityId) {
      return res.status(400).json({ status: "error", message: "A community post is for the community's members" });
    }
    if (post.reshareOf) {
      return res.status(400).json({ status: "error", message: "A reshare follows the post it shares" });
    }

    post.audience = chosen.value.audience;
    post.audienceUniversityIds = chosen.value.audienceUniversityIds;
    post.audienceUserIds = chosen.value.audienceUserIds;
    await post.save();

    const trimmed = await trimResharesForAudience(
      { Post, Comment, Like, HiddenPost, UserNotification },
      post,
      chosen.value.audience
    );

    return res.status(200).json({
      status: "success",
      removedReshares: trimmed.removed,
      data: {
        _id: post._id,
        audience: post.audience,
        audienceUniversityIds: post.audienceUniversityIds,
        audienceUserIds: post.audienceUserIds,
      },
    });
  } catch (error) {
    console.error("Update post audience error:", error);
    return res.status(500).json({ status: "error", message: "Error changing the audience: " + error.message });
  }
};

exports.deletePost = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = getUserId(req);
    const role = getUserRole(req);

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        status: "error",
        message: "Invalid post id",
      });
    }

    const post = await Post.findById(id);

    if (!post) {
      return res.status(404).json({
        status: "error",
        message: "Post not found",
      });
    }

    const isAuthor = String(post.userId) === String(userId);
    const isAdmin = role === "admin" || role === "superadmin";
    const outOfScope =
      role === "admin" &&
      !!req.user.universityId &&
      !!post.universityId &&
      String(post.universityId) !== String(req.user.universityId);

    if (!isAuthor && (!isAdmin || outOfScope)) {
      return res.status(403).json({
        status: "error",
        message: "You can only delete your own posts",
      });
    }

    // Delete associated Cloudinary media first.
    if (Array.isArray(post.media) && post.media.length > 0) {
      for (const media of post.media) {
        if (!media.publicId) continue;

        try {
          await cloudinary.uploader.destroy(media.publicId, {
            resource_type:
              media.type === "document"
                ? "raw"
                : media.type === "video"
                  ? "video"
                  : "image",
          });
        } catch (cloudinaryError) {
          console.error(
            `Cloudinary cleanup failed for ${media.publicId}:`,
            cloudinaryError.message
          );
        }
      }
    }

    await post.deleteOne();

    // Its comments, likes, reshares, hidden-post rows and notifications go with it.
    await removePostLeftovers({ Post, Comment, Like, HiddenPost, UserNotification }, post._id);

    return res.status(200).json({
      status: "success",
      message: "Post deleted successfully",
    });
  } catch (error) {
    console.error("Delete post error:", error);

    return res.status(500).json({
      status: "error",
      message: "Error deleting post: " + error.message,
    });
  }
};

// Real toggle now, not a blind increment. Previously this endpoint
// incremented post.likes on every single call with no per-user
// tracking at all — no way to know if a user had already liked a
// post, no way to unlike, and repeated taps could inflate the count
// indefinitely. Fixed using the same pattern as tonight's Follow
// system: a separate Like join record per (user, post), with a
// compound unique index (on the Like model) preventing a duplicate
// like from ever being created in the first place. This function
// now toggles: if a Like already exists for this user+post, it
// removes it and decrements; otherwise it creates one and increments.
// post.likes remains a denominated counter for fast feed rendering —
// it isn't recomputed by counting Like documents on every read, it's
// kept in sync incrementally on each toggle, same tradeoff Post's own
// commentsCount field already makes for comments.
exports.likePost = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = getUserId(req);

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        status: "error",
        message: "Invalid post id",
      });
    }

    const post = await Post.findById(id);

    if (!post) {
      return res.status(404).json({
        status: "error",
        message: "Post not found",
      });
    }

    if (!(await postAccess.canViewPost(userId, post))) {
      return res.status(404).json({ status: "error", message: "Post not found" });
    }

    const existingLike = await Like.findOne({ userId, postId: id });

    if (existingLike) {
      await Like.deleteOne({ _id: existingLike._id });
      post.likes = Math.max(0, post.likes - 1);
      post.score = Math.max(0, post.score - 2);
      await post.save();
      return res.status(200).json({ status: "success", data: { post, liked: false } });
    }

    try {
      await Like.create({ userId, postId: id });
    } catch (err) {
      // Race condition guard: two rapid taps could both pass the
      // findOne check above before either write lands. The unique
      // index on Like is the real safeguard — if it rejects a
      // duplicate here, treat it as "already liked" rather than a
      // 500, since that's what actually happened.
      if (err.code === 11000) {
        return res.status(409).json({ status: "error", message: "Already liked" });
      }
      throw err;
    }

    post.likes += 1;
    post.score += 2;
    await post.save();

    // Only a new like tells the author (and only once per person per post). Not awaited.
    activity.notifyLike({ actorId: userId, post });

    return res.status(200).json({ status: "success", data: { post, liked: true } });
  } catch (error) {
    console.error("Like post error:", error);

    return res.status(500).json({
      status: "error",
      message: "Error liking post: " + error.message,
    });
  }
};

// Whether the CURRENT authenticated user has liked :id — same shape
// as Follow's getFollowStatus, needed so the feed can render the
// like button's correct initial state (filled heart vs outline)
// rather than always starting from "not liked" regardless of
// history.
exports.getLikeStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = getUserId(req);

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ status: "error", message: "Invalid post id" });
    }

    const target = await Post.findById(id).select("userId universityId communityId audience audienceUniversityIds audienceUserIds").lean();
    if (!target || !(await postAccess.canViewPost(userId, target))) {
      return res.status(404).json({ status: "error", message: "Post not found" });
    }

    const existing = await Like.findOne({ userId, postId: id }).select("_id").lean();
    return res.status(200).json({ status: "success", data: { liked: !!existing } });
  } catch (error) {
    console.error("Get like status error:", error);
    return res.status(500).json({ status: "error", message: "Error checking like status: " + error.message });
  }
};

// Comments were previously modeled (Comment.js) but had no routes at
// all — this is new backend work, not a wiring job. Mirrors
// createPost/getFeed's own validation and response style. Reuses the
// same manual-join pattern as attachAuthorNames above rather than a
// separate approach, since comment.userId is the same plain string
// convention as post.userId.
exports.getComments = async (req, res) => {
  try {
    const { id: postId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(postId)) {
      return res.status(400).json({ status: "error", message: "Invalid post id" });
    }

    // The hole this closes: comments used to be readable by anyone who knew a post id, from any
    // university or private community. Now the viewer must be allowed to see the post itself.
    const viewerId = getUserId(req);
    const target = await Post.findById(postId).select("userId universityId communityId").lean();
    if (!target || !(await postAccess.canViewPost(viewerId, target))) {
      return res.status(404).json({ status: "error", message: "Post not found" });
    }
    const hidden = new Set(await postAccess.blockedIdsFor(viewerId));
    const allComments = await Comment.find({ postId }).sort({ createdAt: 1 }).lean();
    const comments = hidden.size ? allComments.filter((c) => !hidden.has(String(c.userId))) : allComments;

    const userIds = [...new Set(comments.map((c) => String(c.userId)))];
    const users = await User.find({ _id: { $in: userIds } }).select("_id name avatarUrl").lean();
    const nameById = new Map(users.map((u) => [String(u._id), u.name]));
    const avatarById = new Map(users.map((u) => [String(u._id), u.avatarUrl || null]));

    const withAuthors = comments.map((c) => ({
      ...c,
      authorName: nameById.get(String(c.userId)) || "Unknown user",
      authorAvatarUrl: avatarById.get(String(c.userId)) || null,
    }));

    return res.status(200).json({ status: "success", data: withAuthors });
  } catch (error) {
    console.error("Get comments error:", error);
    return res.status(500).json({ status: "error", message: "Error fetching comments: " + error.message });
  }
};

exports.addComment = async (req, res) => {
  try {
    const { id: postId } = req.params;
    const userId = getUserId(req);

    if (!mongoose.Types.ObjectId.isValid(postId)) {
      return res.status(400).json({ status: "error", message: "Invalid post id" });
    }

    const post = await Post.findById(postId);
    if (!post) {
      return res.status(404).json({ status: "error", message: "Post not found" });
    }

    if (!(await postAccess.canViewPost(getUserId(req), post))) {
      return res.status(404).json({ status: "error", message: "Post not found" });
    }

    const content = typeof req.body.content === "string" ? req.body.content.trim() : "";
    if (!content) {
      return res.status(400).json({ status: "error", message: "Comment content is required" });
    }

    const comment = await Comment.create({ postId, userId, content });

    // Tells the post's author, and anyone @mentioned in the comment. Not awaited.
    activity.notifyComment({ actorId: userId, post, comment });

    // Kept minimal on purpose: no author name attached to the create
    // response, since the caller already knows their own name — the
    // getComments list above is where authorName actually matters,
    // for everyone else's comments.
    return res.status(201).json({ status: "success", data: comment });
  } catch (error) {
    console.error("Add comment error:", error);
    return res.status(500).json({ status: "error", message: "Error adding comment: " + error.message });
  }
};

/**
 * GET /api/posts/liked
 *
 * Returns posts liked by the authenticated user.
 * Liked posts are private to the authenticated user.
 */
exports.getLikedPosts = async (req, res) => {
  try {
    const userId = getUserId(req);

    if (!userId) {
      return res.status(401).json({
        status: "error",
        message: "Unauthorized",
      });
    }

    const requester = await User.findById(userId)
      .select("universityId role deletedAt")
      .lean();

    if (!requester || requester.deletedAt) {
      return res.status(404).json({
        status: "error",
        message: "User not found",
      });
    }

    const likes = await Like.find({ userId: String(userId) })
      .sort({ createdAt: -1 })
      .limit(100)
      .select("postId createdAt")
      .lean();

    const postIds = likes
      .map((item) => String(item.postId))
      .filter((id) => mongoose.Types.ObjectId.isValid(id));

    if (!postIds.length) {
      return res.status(200).json({
        status: "success",
        count: 0,
        data: [],
      });
    }

    const filter = {
      _id: { $in: postIds },
      communityId: null,
    };

    // Only posts this person may (still) see: an author can change who a post is for later.
    const visibleToMe = await postAccess.visibleFilter(getUserId(req));
    if (visibleToMe) filter.$and = [visibleToMe];

    const blockedLiked = await postAccess.blockedIdsFor(getUserId(req));
    if (blockedLiked.length > 0) {
      filter.userId = { $nin: blockedLiked };
    }

    const posts = await Post.find(filter).lean();
    const withAuthors = await attachAuthorNames(posts);
    const byId = new Map(
      withAuthors.map((post) => [String(post._id), post])
    );

    const data = postIds
      .map((id) => byId.get(id))
      .filter(Boolean)
      .map((post) => ({
        ...post,
        liked: true,
      }));

    return res.status(200).json({
      status: "success",
      count: data.length,
      data,
    });
  } catch (error) {
    console.error("Get liked posts error:", error);

    return res.status(500).json({
      status: "error",
      message: "Failed to fetch liked posts",
    });
  }
};


/**
 * POST /api/posts/reshare/:id
 *
 * Creates a lightweight Post document representing a reshare.
 * The original post remains the source of truth.
 */
exports.resharePost = async (req, res) => {
  try {
    const userId = getUserId(req);
    const { id } = req.params;

    if (!userId) {
      return res.status(401).json({
        status: "error",
        message: "Unauthorized",
      });
    }

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        status: "error",
        message: "Invalid post id",
      });
    }

    const [requester, original] = await Promise.all([
      User.findById(userId)
        .select("universityId role deletedAt")
        .lean(),
      Post.findById(id).lean(),
    ]);

    if (!requester || requester.deletedAt) {
      return res.status(404).json({
        status: "error",
        message: "User not found",
      });
    }

    if (!original) {
      return res.status(404).json({
        status: "error",
        message: "Post not found",
      });
    }

    if (original.communityId) {
      return res.status(403).json({
        status: "error",
        message: "Community posts cannot be reshared",
      });
    }

    if (await postAccess.isBlockedEitherWay(userId, original.userId)) {
      return res.status(404).json({ status: "error", message: "Post not found" });
    }

    // The viewer must be in the post's audience, and only posts meant for a wide audience (everyone, or the
    // author's university) can be reshared: a reshare shows the post on another profile, so resharing a
    // followers-only or hand-picked post would hand it to people the author never chose.
    if (!(await postAccess.canViewPost(userId, original))) {
      return res.status(404).json({ status: "error", message: "Post not found" });
    }
    if (!isReshareable(original)) {
      return res.status(403).json({
        status: "error",
        message: "The author limited who can see this post, so it cannot be reshared.",
      });
    }

    if (String(original.userId) === String(userId)) {
      return res.status(400).json({
        status: "error",
        message: "You cannot reshare your own post",
      });
    }

    const existing = await Post.findOne({
      userId: String(userId),
      reshareOf: String(id),
    }).lean();

    if (existing) {
      return res.status(409).json({
        status: "error",
        message: "Post already reshared",
        data: {
          postId: String(id),
          reshared: true,
          reshare: existing,
        },
      });
    }

    const reshare = await Post.create({
      userId: String(userId),
      universityId: requester.universityId || null,
      communityId: null,
      title: "",
      content: "",
      media: [],
      reshareOf: String(id),
    });

    return res.status(201).json({
      status: "success",
      message: "Post reshared successfully",
      data: {
        postId: String(id),
        reshared: true,
        reshare,
      },
    });
  } catch (error) {
    console.error("Reshare post error:", error);

    return res.status(500).json({
      status: "error",
      message: "Failed to reshare post",
    });
  }
};


/**
 * GET /api/posts/user/:userId/reshares
 *
 * Reshares are private to their owner.
 * The returned collection contains the original posts, so the
 * mobile profile can render the real content and navigate to it.
 */
exports.getResharesByUser = async (req, res) => {
  try {
    const requesterId = getUserId(req);
    const { userId } = req.params;

    if (!requesterId) {
      return res.status(401).json({
        status: "error",
        message: "Unauthorized",
      });
    }

    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({
        status: "error",
        message: "Invalid user id",
      });
    }

    if (String(requesterId) !== String(userId)) {
      return res.status(403).json({
        status: "error",
        message: "Reshares are private",
      });
    }

    const requester = await User.findById(requesterId)
      .select("universityId role deletedAt")
      .lean();

    if (!requester || requester.deletedAt) {
      return res.status(404).json({
        status: "error",
        message: "User not found",
      });
    }

    const reshares = await Post.find({
      userId: String(userId),
      reshareOf: { $ne: null },
      communityId: null,
    })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();

    const originalIds = reshares
      .map((item) => String(item.reshareOf))
      .filter((id) => mongoose.Types.ObjectId.isValid(id));

    if (!originalIds.length) {
      return res.status(200).json({
        status: "success",
        count: 0,
        data: [],
      });
    }

    const originalFilter = {
      _id: { $in: originalIds },
      communityId: null,
    };
    const blockedOriginals = await postAccess.blockedIdsFor(getUserId(req));
    if (blockedOriginals.length > 0) {
      originalFilter.userId = { $nin: blockedOriginals };
    }

    const visibleOriginals = await postAccess.visibleFilter(getUserId(req));
    if (visibleOriginals) originalFilter.$and = [visibleOriginals];

    const originals = await Post.find(originalFilter).lean();
    const originalsWithAuthors = await attachAuthorNames(originals);

    const originalMap = new Map(
      originalsWithAuthors.map((post) => [String(post._id), post])
    );

    const data = reshares
      .map((reshare) => originalMap.get(String(reshare.reshareOf)))
      .filter(Boolean)
      .map((post) => ({
        ...post,
        reshared: true,
      }));

    return res.status(200).json({
      status: "success",
      count: data.length,
      data,
    });
  } catch (error) {
    console.error("Get user reshares error:", error);

    return res.status(500).json({
      status: "error",
      message: "Failed to fetch reshares",
    });
  }
};


/**
 * DELETE /api/posts/reshare/:id
 *
 * Here :id is the reshare Post document id.
 */
exports.deleteReshare = async (req, res) => {
  try {
    const userId = getUserId(req);
    const { id } = req.params;

    if (!userId) {
      return res.status(401).json({
        status: "error",
        message: "Unauthorized",
      });
    }

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        status: "error",
        message: "Invalid reshare id",
      });
    }

    const result = await Post.findOneAndDelete({
      _id: id,
      userId: String(userId),
      reshareOf: { $ne: null },
    });

    return res.status(200).json({
      status: "success",
      message: result ? "Reshare removed." : "Reshare was already removed.",
      data: {
        removed: Boolean(result),
      },
    });
  } catch (error) {
    console.error("Delete reshare error:", error);

    return res.status(500).json({
      status: "error",
      message: "Failed to remove reshare",
    });
  }
};


/**
 * POST /api/posts/hidden/:id
 */
exports.hidePost = async (req, res) => {
  try {
    const userId = getUserId(req);
    const { id } = req.params;

    if (!userId) {
      return res.status(401).json({
        status: "error",
        message: "Unauthorized",
      });
    }

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        status: "error",
        message: "Invalid post id",
      });
    }

    const [requester, post] = await Promise.all([
      User.findById(userId)
        .select("universityId role deletedAt")
        .lean(),
      Post.findById(id).select("_id userId universityId communityId audience audienceUniversityIds audienceUserIds").lean(),
    ]);

    if (!requester || requester.deletedAt) {
      return res.status(404).json({
        status: "error",
        message: "User not found",
      });
    }

    if (!post) {
      return res.status(404).json({
        status: "error",
        message: "Post not found",
      });
    }

    if (post.communityId) {
      return res.status(403).json({
        status: "error",
        message: "Community posts cannot be hidden here",
      });
    }

    if (!(await postAccess.canViewPost(userId, post))) {
      return res.status(403).json({
        status: "error",
        message: "You cannot hide this post",
      });
    }

    await HiddenPost.updateOne(
      {
        userId: String(userId),
        postId: String(id),
      },
      {
        $setOnInsert: {
          userId: String(userId),
          postId: String(id),
        },
      },
      {
        upsert: true,
      }
    );

    return res.status(200).json({
      status: "success",
      message: "Post hidden.",
      data: {
        postId: String(id),
        hidden: true,
      },
    });
  } catch (error) {
    console.error("Hide post error:", error);

    return res.status(500).json({
      status: "error",
      message: "Failed to hide post",
    });
  }
};


/**
 * DELETE /api/posts/hidden/:id
 */
exports.unhidePost = async (req, res) => {
  try {
    const userId = getUserId(req);
    const { id } = req.params;

    if (!userId) {
      return res.status(401).json({
        status: "error",
        message: "Unauthorized",
      });
    }

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        status: "error",
        message: "Invalid post id",
      });
    }

    await HiddenPost.deleteOne({
      userId: String(userId),
      postId: String(id),
    });

    return res.status(200).json({
      status: "success",
      message: "Post restored.",
      data: {
        postId: String(id),
        hidden: false,
      },
    });
  } catch (error) {
    console.error("Unhide post error:", error);

    return res.status(500).json({
      status: "error",
      message: "Failed to restore post",
    });
  }
};


/**
 * GET /api/posts/hidden
 */
exports.getHiddenPosts = async (req, res) => {
  try {
    const userId = getUserId(req);

    if (!userId) {
      return res.status(401).json({
        status: "error",
        message: "Unauthorized",
      });
    }

    const requester = await User.findById(userId)
      .select("universityId role deletedAt")
      .lean();

    if (!requester || requester.deletedAt) {
      return res.status(404).json({
        status: "error",
        message: "User not found",
      });
    }

    const hidden = await HiddenPost.find({
      userId: String(userId),
    })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();

    const postIds = hidden
      .map((item) => String(item.postId))
      .filter((id) => mongoose.Types.ObjectId.isValid(id));

    if (!postIds.length) {
      return res.status(200).json({
        status: "success",
        count: 0,
        data: [],
      });
    }

    const filter = {
      _id: { $in: postIds },
      communityId: null,
    };

    // Only posts this person may (still) see: an author can change who a post is for later.
    const visibleToMe = await postAccess.visibleFilter(getUserId(req));
    if (visibleToMe) filter.$and = [visibleToMe];

    const blockedLiked = await postAccess.blockedIdsFor(getUserId(req));
    if (blockedLiked.length > 0) {
      filter.userId = { $nin: blockedLiked };
    }

    const posts = await Post.find(filter).lean();
    const withAuthors = await attachAuthorNames(posts);
    const byId = new Map(
      withAuthors.map((post) => [String(post._id), post])
    );

    const data = postIds
      .map((id) => byId.get(id))
      .filter(Boolean);

    return res.status(200).json({
      status: "success",
      count: data.length,
      data,
    });
  } catch (error) {
    console.error("Get hidden posts error:", error);

    return res.status(500).json({
      status: "error",
      message: "Failed to fetch hidden posts",
    });
  }
};

/**
 * GET /api/posts/user/:userId/reshares
 */
