"use strict";
const crypto = require("crypto");
const sign = (id) => crypto.createHmac("sha256", process.env.JWT_SECRET).update(`unsubscribe:${id}`).digest("hex");
function valid(id, token) {
  const a = Buffer.from(String(token || ""));
  const b = Buffer.from(sign(id));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
module.exports = { sign, valid };
