const express = require("express");
const cors = require("cors");
const mongoose = require("mongoose");

const authRoutes = require("./routes/auth.routes");
const adminRoutes = require("./routes/admin.routes");
const aiRoutes = require("./routes/ai.routes");
const postRoutes = require("./routes/post.routes");
const emergencyRoutes = require("./routes/emergency.routes");
const courseRoutes = require("./routes/course.routes");
const communityRoutes = require("./routes/community.routes");
const eventRoutes = require("./routes/event.routes");
const marketplaceRoutes = require("./routes/marketplace.routes");
const userNotificationRoutes = require("./routes/userNotification.routes");
const lostAndFoundRoutes = require("./routes/lostAndFound.routes");
const libraryRoutes = require("./routes/library.routes");
const profileRoutes = require("./routes/profile.routes");
const safetyRoutes = require("./routes/safety.routes");
const messageRoutes = require("./routes/message.routes");
const examRoutes = require("./routes/exam.routes");
const followRoutes = require("./routes/follow.routes");
const peopleRoutes = require("./routes/people.routes");
const configRoutes = require("./routes/config.routes");
const staffChatRoutes = require("./routes/staffChat.routes");
const adminExtrasRoutes = require("./routes/adminExtras.routes");
const moderationAdminRoutes = require("./routes/moderationAdmin.routes");
const enforcementAdminRoutes = require("./routes/enforcementAdmin.routes");
const appealRoutes = require("./routes/appeal.routes");
const adminOptionsRoutes = require("./routes/adminOptions.routes");
const opportunitiesRoutes = require("./routes/opportunities.routes");
const adminOpportunitiesRoutes = require("./routes/adminOpportunities.routes");
const schoolTimetableRoutes = require("./routes/schoolTimetable.routes");
const schoolTimetableAdminRoutes = require("./routes/schoolTimetableAdmin.routes");
const scheduleRoutes = require("./routes/schedule.routes");
const communityV2Routes = require("./routes/community_v2.routes");

const { securityHeaders, scrubServerErrors } = require("./middleware/security.middleware");
const { rejectOperatorKeys } = require("./middleware/sanitize.middleware");

const app = express();

// The server runs behind a proxy (Render). Trusting the right number of hops makes req.ip the real caller, which
// the rate limits depend on; without it every caller would share the proxy's address.
// TRUST_PROXY_HOPS is how many proxies sit in front (Render: 1). If real callers all appear to share one address,
// raise it; the address-only limits are loose enough that a wrong value cannot lock the app up.
const proxyHops = Number.parseInt(process.env.TRUST_PROXY_HOPS, 10);
app.set("trust proxy", Number.isInteger(proxyHops) && proxyHops >= 0 ? proxyHops : 1);
app.disable("x-powered-by");
app.use(require("./middleware/edgeClientIp.middleware").edgeClientIp());

// Headers on every response, and server errors never leak their internal message (the real one is logged).
app.use(securityHeaders);
app.use(scrubServerErrors);

// ============================================================
// CORS
// ============================================================

const allowedOrigins = (process.env.CORS_ORIGINS || "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

app.use(
  cors({
    origin: (origin, callback) => {
      // Allow mobile apps, Postman and server-to-server requests.
      if (!origin) {
        return callback(null, true);
      }

      // Development convenience.
      if (process.env.NODE_ENV !== "production") {
        return callback(null, true);
      }

      if (allowedOrigins.includes(origin)) {
        return callback(null, true);
      }

      return callback(new Error("CORS policy: origin not allowed"));
    },
    credentials: true,
  })
);

// ============================================================
// BODY PARSING
// ============================================================

app.use(express.json({ limit: "1mb" }));

app.use(
  express.urlencoded({
    extended: true,
    limit: "1mb",
  })
);

// A key such as "$ne" in the body or query is an attack on the database, never a real request: refuse it here,
// before any route sees it.
app.use(rejectOperatorKeys);
app.use(require("./middleware/inputGuard.middleware").textFields);

// ============================================================
// REQUEST LOGGING
// ============================================================

app.use((req, res, next) => {
  console.log(
    `[${new Date().toISOString()}] ${req.method} ${req.path}`
  );
  next();
});

// ============================================================
// ROUTES
// ============================================================

app.use("/api/auth", authRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/ai", aiRoutes);
app.use("/api/posts", postRoutes);
// Ring routes first: they answer GET /contacts (country numbers) and GET /alerts/active.
app.use("/api/emergency", require("./routes/emergencyRing.routes"));
app.use("/api/emergency", emergencyRoutes);
app.use("/api/courses", courseRoutes);
app.use("/api/catalogue", require("./routes/catalogue.routes"));
app.use("/api/webhooks/twilio", require("./routes/twilioWebhook.routes"));
app.use("/api/share", require("./routes/share.routes"));
app.use("/api/legal", require("./routes/legal.routes"));
app.use("/api/community", communityRoutes);
app.use("/api/exams", examRoutes);
app.use("/api/follow", followRoutes);
app.use("/api/people", peopleRoutes);
app.use("/api/config", configRoutes);
app.use("/api/staff-chat", staffChatRoutes);
app.use("/api/admin", adminExtrasRoutes);
app.use("/api/admin/moderation", moderationAdminRoutes);
app.use("/api/admin/moderation", enforcementAdminRoutes);
app.use("/api/admin/options", adminOptionsRoutes);
app.use("/api/admin/roles", require("./routes/roleAdmin.routes"));
app.use("/api/admin/opportunities", adminOpportunitiesRoutes);
app.use("/api/admin/feedback", require("./routes/adminFeedback.routes"));
app.use("/api/feedback", require("./routes/feedback.routes"));
app.use("/api/opportunities", opportunitiesRoutes);
app.use("/api/admin/timetables", schoolTimetableAdminRoutes);
app.use("/api/school-timetables", schoolTimetableRoutes);
app.use("/api/schedule", scheduleRoutes);
app.use("/api/communities", communityV2Routes);
app.use("/api/events", eventRoutes);
app.use("/api/marketplace", marketplaceRoutes);
app.use("/api/lost-and-found", lostAndFoundRoutes);
app.use("/api/library", libraryRoutes);
// Hardened add/remove for trusted contacts first (validated numbers, max 5, no duplicates).
app.use("/api/profile", require("./routes/trustedContacts.routes"));
app.use("/api/profile", profileRoutes);
app.use("/api/safety", safetyRoutes);
app.use("/api/safety", appealRoutes);
app.use("/api/messages", messageRoutes);
app.use("/api/calls", require("./routes/call.routes"));
app.use("/api/notifications", userNotificationRoutes);

// ============================================================
// HEALTH CHECK
// ============================================================

app.get("/api/health", async (req, res) => {
  const mongoState = mongoose.connection.readyState;
  const databaseConnected = mongoState === 1;

  res.status(databaseConnected ? 200 : 503).json({
    status: databaseConnected ? "OK" : "DEGRADED",
    message: databaseConnected
      ? "UniLink backend is healthy"
      : "UniLink backend is running but database is unavailable",
    timestamp: new Date().toISOString(),
    environment: process.env.NODE_ENV || "development",
    database: databaseConnected ? "connected" : "disconnected",
    viaEdge: Boolean(req.viaEdge),
  });
});

// ============================================================
// 404 HANDLER
// ============================================================

app.use((req, res) => {
  res.status(404).json({
    status: "error",
    message: "Route not found",
    path: req.path,
    method: req.method,
  });
});

// ============================================================
// ERROR HANDLER
// ============================================================

app.use((err, req, res, next) => {
  console.error("Error:", err);

  if (err.name === "MulterError") {
    return res.status(400).json({
      status: "error",
      message: "File upload error: " + err.message,
    });
  }

  if (err.message === "CORS policy: origin not allowed") {
    return res.status(403).json({
      status: "error",
      message: "Origin not allowed by CORS policy",
    });
  }

  const status = err.status || err.statusCode || 500;
  const message = err.message || "Internal Server Error";

  res.status(status).json({
    status: "error",
    message,
    ...(process.env.NODE_ENV === "development" && {
      stack: err.stack,
    }),
  });
});

module.exports = app;
