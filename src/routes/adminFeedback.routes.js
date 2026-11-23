const express = require("express");
const router = express.Router();
const authenticate = require("../middleware/auth.middleware");
const { requireAdminOrSuperadmin } = require("../middleware/roleGuard");
const ctrl = require("../controllers/feedback.controller");

const guard = [authenticate, requireAdminOrSuperadmin];
router.get("/", ...guard, ctrl.list);
router.patch("/:id", ...guard, ctrl.update);

module.exports = router;
