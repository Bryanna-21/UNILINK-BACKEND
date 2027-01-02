"use strict";
const router = require("express").Router();
const crypto = require("crypto");
const auth = require("../middleware/auth.middleware");
const Post = require("../models/Post");
const User = require("../models/User");
const unsubscribe = require("../utils/unsubscribe");

const PREVIEW_PAGES = 2;
const fail = (res, code, message) => res.status(code).json({ status: "error", message });
const handle = (fn) => (req, res) => fn(req, res).catch((e) => {
  console.error("share:", e.message);
  fail(res, 500, "Something went wrong.");
});

function pagesOf(post) {
  return (post.media || []).flatMap((m) =>
    m.type === "image" ? [m.url] : m.type === "document" ? [...(m.pages || [])].sort((a, b) => a.page - b.page).map((p) => p.url) : []);
}

async function shared(token) {
  if (!/^[a-f0-9]{32}$/.test(token)) return null;
  const post = await Post.findOne({ shareToken: token }).lean();
  if (!post) return null;
  const author = await User.findOne({ _id: post.userId, status: "active", deletedAt: null, removedAt: null }).select("name").lean();
  return author && { post, author };
}

const view = ({ post, author }, limit) => {
  const pages = pagesOf(post);
  return {
    title: post.title || post.content || post.media?.[0]?.originalName || "Shared on UniLink",
    author: String(author.name || "").split(" ")[0],
    totalPages: pages.length,
    pages: limit ? pages.slice(0, limit) : pages,
  };
};

// Turn a link on (author only). Calling again returns the same link and the count.
router.param("id", require("../middleware/inputGuard.middleware").requireObjectId);
router.post("/posts/:id", auth, handle(async (req, res) => {
  const post = await Post.findById(req.params.id).select("+shareToken +shareJoined");
  if (!post || String(post.userId) !== String(req.user.id)) return fail(res, 404, "Post not found");
  if (post.communityId) return fail(res, 400, "Community posts cannot be shared outside the community.");
  if (!pagesOf(post).length) return fail(res, 400, "Only photos and documents with pages can be shared.");
  if (!post.shareToken) {
    post.shareToken = crypto.randomBytes(16).toString("hex");
    await post.save();
  }
  res.json({ status: "success", data: { token: post.shareToken, joined: post.shareJoined.length } });
}));

router.delete("/posts/:id", auth, handle(async (req, res) => {
  await Post.updateOne({ _id: req.params.id, userId: req.user.id }, { $unset: { shareToken: 1 } });
  res.json({ status: "success" });
}));

router.get("/unsubscribe", handle(async (req, res) => {
  const { u, t } = req.query;
  if (typeof u !== "string" || !unsubscribe.valid(u, t)) return res.status(400).send("This link is not valid.");
  await User.updateOne({ _id: u }, { $set: { emailOptOut: true } });
  res.send("You will not receive more UniLink news emails. Sign-in codes still arrive.");
}));

// Anyone with the link: the first two pages only.
router.get("/:token", handle(async (req, res) => {
  const found = await shared(req.params.token);
  if (!found) return fail(res, 404, "This link is no longer available.");
  res.json({ status: "success", data: view(found, PREVIEW_PAGES) });
}));

router.get("/:token/full", auth, handle(async (req, res) => {
  const found = await shared(req.params.token);
  if (!found) return fail(res, 404, "This link is no longer available.");
  res.json({ status: "success", data: view(found) });
}));

// Counts accounts made in the last day that arrived through this link, once each.
router.post("/:token/joined", auth, handle(async (req, res) => {
  const found = await shared(req.params.token);
  const me = await User.findById(req.user.id).select("createdAt").lean();
  const isNew = me && Date.now() - new Date(me.createdAt).getTime() < 24 * 60 * 60 * 1000;
  if (found && isNew && String(found.post.userId) !== String(req.user.id)) {
    await Post.updateOne({ _id: found.post._id }, { $addToSet: { shareJoined: String(req.user.id) } });
  }
  res.json({ status: "success" });
}));

module.exports = router;
