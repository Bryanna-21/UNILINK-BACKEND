"use strict";
const cloudinary = require("../config/cloudinary");
const ContentReport = require("../models/ContentReport");

// Unsent attachments are removed from storage. Kept if the message was reported (evidence). Never throws.
async function deleteChatFile(messageId, url) {
  const m = /res\.cloudinary\.com\/[^/]+\/(image|video|raw)\/upload\/(?:[^?]*?\/)?(unilink\/chat\/[^?#]+)/.exec(url || "");
  if (!m) return;
  try {
    if (await ContentReport.exists({ entityId: String(messageId) })) return;
    const type = m[1];
    const publicId = decodeURIComponent(type === "raw" ? m[2] : m[2].replace(/\.[^./]+$/, ""));
    const client = cloudinary.uploader ? cloudinary : cloudinary.cloudinary;
    await client.uploader.destroy(publicId, { resource_type: type, invalidate: true });
  } catch (error) {
    console.error("Unsent file cleanup failed:", error.message);
  }
}
module.exports = { deleteChatFile };
