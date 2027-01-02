"use strict";
// Refuse malformed input with a 400 before it reaches code that expects text or a database id.
const TEXT_FIELDS = ["name", "title", "content", "text", "description", "message"];
const OBJECT_ID = /^[a-f0-9]{24}$/i;
const refuse = (res) => res.status(400).json({ status: "error", message: "Invalid request." });

function textFields(req, res, next) {
  const body = req.body || {};
  if (TEXT_FIELDS.some((f) => body[f] !== null && typeof body[f] === "object")) return refuse(res);
  next();
}

const requireObjectId = (req, res, next, value) => (OBJECT_ID.test(value) ? next() : refuse(res));

module.exports = { textFields, requireObjectId };
