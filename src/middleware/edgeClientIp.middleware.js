"use strict";
const crypto = require("crypto");
const net = require("net");

// The website and app can reach the server through our own edge proxy (Cloudflare). Then the server sees the proxy's address
// for everyone, and the per-address rate limits would treat the whole campus as one person. The proxy therefore sends the
// real caller's address in X-UniLink-Client-IP, together with a shared secret in X-UniLink-Edge-Secret. The address is
// believed ONLY when the secret matches (compared in constant time); anyone else who sends the header is ignored, so it
// cannot be used to dodge a limit. With EDGE_PROXY_SECRET unset this middleware does nothing at all.
function sameSecret(a, b) {
  const x = Buffer.from(String(a || ""));
  const y = Buffer.from(String(b || ""));
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
}

function edgeClientIp(env = process.env) {
  return function edgeClientIpMiddleware(req, res, next) {
    const secret = env.EDGE_PROXY_SECRET;
    if (secret && sameSecret(req.headers["x-unilink-edge-secret"], secret)) {
      req.viaEdge = true;
      const claimed = String(req.headers["x-unilink-client-ip"] || "").trim();
      if (net.isIP(claimed)) Object.defineProperty(req, "ip", { value: claimed, configurable: true });
    }
    next();
  };
}

module.exports = { edgeClientIp, sameSecret };
