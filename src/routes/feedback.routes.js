const express = require("express");
const router = express.Router();
const authenticate = require("../middleware/auth.middleware");
const { contentLimits } = require("../middleware/rateLimit.middleware");
const ctrl = require("../controllers/feedback.controller");

// Any signed-in person may report a problem or send an idea: 5 an hour (middleware/rateLimit.middleware.js).
router.post("/", authenticate, contentLimits.feedback, ctrl.create);

module.exports = router;
