"use strict";

// "Report a problem": any signed-in person sends one (POST /api/feedback); admins read and close them
// (/api/admin/feedback). Assigned admins only see their own university's reports (utils/adminScope.js).
const mongoose = require("mongoose");
const User = require("../models/User");
const Feedback = require("../models/Feedback");
const AuditLog = require("../models/AuditLog");
const { scopeFilter } = require("../utils/adminScope");
const { parseFeedback, referenceCode, parseStatusUpdate, parseListQuery, STATUSES } = require("../utils/feedback.rules");
const { emitToAdmins } = require("../socket");

const fail = (res, status, message) => res.status(status).json({ status: "error", message });
const isId = (v) => typeof v === "string" && mongoose.isValidObjectId(v);

// ---------- the person who reports ----------
exports.create = async (req, res) => {
  try {
    const parsed = parseFeedback(req.body);
    if (!parsed.ok) return fail(res, 400, parsed.message);

    const user = await User.findById(req.user.id).select("universityId deletedAt removedAt");
    if (!user || user.deletedAt || user.removedAt) return fail(res, 401, "Session expired. Please login again.");

    let created = null;
    for (let attempt = 0; attempt < 3 && !created; attempt++) {
      try {
        created = await Feedback.create({
          reference: referenceCode(),
          userId: String(user._id),
          universityId: user.universityId ? String(user.universityId) : null,
          ...parsed.value,
        });
      } catch (error) {
        if (!(error && error.code === 11000)) throw error; // only a clash of the random code is retried
      }
    }
    if (!created) return fail(res, 500, "Could not save your report. Please try again.");

    // A signal only (no text, no university): admins fetch their own scoped list. Failing here never fails the report.
    try {
      emitToAdmins("feedback:new", { id: String(created._id) });
    } catch (error) {
      console.error("feedback:new emit failed:", error && error.message);
    }

    return res.status(201).json({ status: "success", data: { reference: created.reference, createdAt: created.createdAt } });
  } catch (error) {
    console.error("[feedback] create:", error);
    return fail(res, 500, "Could not save your report. Please try again.");
  }
};

// ---------- staff ----------
const adminWrap = (fn) => async (req, res) => {
  try {
    const u = await User.findById(req.user.id).select("role universityId email");
    if (!u || !["admin", "superadmin"].includes(u.role)) return fail(res, 403, "Admins only.");
    await fn(req, res, { id: String(u._id), role: u.role, universityId: u.universityId || null, email: u.email });
  } catch (error) {
    console.error(`[feedback] ${req.method} ${req.originalUrl}:`, error);
    fail(res, 500, "Something went wrong. Please try again.");
  }
};

const view = (f, names) => ({
  id: String(f._id),
  reference: f.reference,
  category: f.category,
  message: f.message, // plain text: clients must show it as text, never as markup
  context: f.context || {},
  status: f.status,
  universityId: f.universityId || null,
  reporterId: f.userId,
  reporterName: names.get(String(f.userId)) || "Deleted User",
  handledAt: f.handledAt || null,
  createdAt: f.createdAt,
});

exports.list = adminWrap(async (req, res, actor) => {
  const q = parseListQuery(req.query);
  if (!q.ok) return fail(res, 400, q.message);

  const scope = scopeFilter(actor);
  const filter = q.status === "all" ? scope : { ...scope, status: q.status };

  const [rows, total, grouped] = await Promise.all([
    Feedback.find(filter).sort({ createdAt: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
    Feedback.countDocuments(filter),
    Feedback.aggregate([{ $match: scope }, { $group: { _id: "$status", n: { $sum: 1 } } }]),
  ]);

  const people = await User.find({ _id: { $in: [...new Set(rows.map((r) => r.userId).filter(isId))] } }).select("name").lean();
  const names = new Map(people.map((p) => [String(p._id), p.name]));
  const counts = { new: 0, seen: 0, closed: 0 };
  for (const g of grouped) if (STATUSES.includes(g._id)) counts[g._id] = g.n;

  res.json({
    status: "success",
    data: rows.map((r) => view(r, names)),
    counts,
    page: q.page,
    limit: q.limit,
    total,
    totalPages: Math.max(1, Math.ceil(total / q.limit)),
  });
});

exports.update = adminWrap(async (req, res, actor) => {
  if (!isId(req.params.id)) return fail(res, 400, "Invalid report id.");
  const parsed = parseStatusUpdate(req.body);
  if (!parsed.ok) return fail(res, 400, parsed.message);

  // The scope is part of the query, so a report from another university answers 404, the same as one that does not exist.
  const before = await Feedback.findOne({ _id: req.params.id, ...scopeFilter(actor) }).select("status").lean();
  if (!before) return fail(res, 404, "Report not found.");

  const updated = await Feedback.findOneAndUpdate(
    { _id: req.params.id, ...scopeFilter(actor) },
    { $set: { status: parsed.status, handledBy: actor.id, handledAt: new Date() } },
    { new: true }
  ).lean();
  if (!updated) return fail(res, 404, "Report not found.");

  try {
    await AuditLog.create({
      adminId: actor.id,
      adminEmail: actor.email,
      action: "FEEDBACK_STATUS",
      targetType: "Feedback",
      targetId: String(updated._id),
      result: "success",
      details: JSON.stringify({ from: before.status, to: parsed.status, reference: updated.reference }),
    });
  } catch (error) {
    console.error("Audit log failed:", error.message);
  }

  const people = await User.find({ _id: updated.userId }).select("name").lean();
  res.json({ status: "success", data: view(updated, new Map(people.map((p) => [String(p._id), p.name]))) });
});
