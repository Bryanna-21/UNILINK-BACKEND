"use strict";
function uploadSlots(max = 4) {
  let busy = 0;
  return (req, res, next) => {
    if (busy >= max) return res.status(503).json({ status: "error", userSafe: true, message: "Many files are uploading right now. Please try again in a moment." });
    busy += 1;
    res.once("close", () => { busy -= 1; });
    next();
  };
}
module.exports = { uploadSlots };
