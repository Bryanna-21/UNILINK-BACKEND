const express = require("express");
const router = express.Router();
const jwt = require("jsonwebtoken");
const bcryptjs = require("bcryptjs");
const User = require("../models/User");
const authMiddleware = require("../middleware/auth.middleware");
const { createOtp, verifyOtp, sendOtpEmail, sendNoticeEmail } = require("../utils/otp.util");
const peopleService = require("../services/people.service");
const { resolveJwtExpiryForRole } = require("../utils/tokenExpiry.rules");
const { checkPassword } = require("../utils/passwordPolicy");
const { logoutEverywhere } = require("../services/sessionService");
const { notifyPasswordChanged } = require("../services/securityNotice");
const { notifyAccountExists } = require("../services/accountExistsNotice");
const { requiresTwoFactor } = require("../utils/staffTwoFactor");
const mongoose = require("mongoose");
const { authLimits } = require("../middleware/rateLimit.middleware");
const { isObjectIdString, isOtpCode } = require("../utils/authInput");
const { dropSockets } = require("../services/realtime.service");

// Kept as the single source of truth for valid roles across the app
// (used by scripts/seedAdmin.js). Not used to trust a client-supplied
// role in /register — see the comment there.
const VALID_ROLES = ["student", "lecturer", "admin"];

// Generates a JWT carrying every field the rest of the app relies on.
// Every downstream consumer (auth.middleware.js, post.controller.js,
// emergency.controller.js) reads req.user.id / req.user.role /
// req.user.universityId, so all three must be signed into the token.
//
// IMPORTANT: this must only ever be called once a login is FULLY
// complete — i.e. after 2FA verification, if the account has 2FA
// enabled. Calling it earlier would hand out a working token before
// the second factor was actually checked, defeating the point of 2FA.
const generateToken = (user) => {
  return jwt.sign(
    {
      id: user._id,
      tokenVersion: user.tokenVersion,
      role: user.role,
      universityId: user.universityId,
      campusId: user.campusId || null,
    },
    process.env.JWT_SECRET,
    // Was a fixed "24h", which signed students out about once a day. JWT_EXPIRES_IN overrides; default 30 days.
    // Staff (admin, superadmin) get a shorter session; everyone else JWT_EXPIRES_IN.
    { expiresIn: resolveJwtExpiryForRole(user.role, process.env.JWT_EXPIRES_IN, process.env.ADMIN_JWT_EXPIRES_IN) }
  );
};

const userResponseShape = (user) => ({
  id: user._id,
  name: user.name,
  email: user.email,
  role: user.role,
  universityId: user.universityId,
  campusId: user.campusId || null,
  username: user.username,
  avatarUrl: user.avatarUrl || null,
  coverUrl: user.coverUrl || null,
  bio: user.bio || "",
  // Whether the student already finished academic setup. Without these, a fresh login looked like
  // a brand-new account and the app asked for setup again every time.
  programme: user.programme || null,
  yearOfStudy: user.yearOfStudy ?? null,
  semester: user.semester ?? null,
  onboardingCompletedAt: user.onboardingCompletedAt || null,
  courseId: user.courseId || null,
});

// GET /api/auth/me — returns the current user's own profile fields.
// Three separate frontend call sites (Profile.js, EditProfile.js,
// AuthContext.refreshUser) already assumed this route existed; it
// never did. Adding it here rather than routing all three at
// /api/profile/me, since that route is PUT-only (update, not fetch)
// and returns the same shape updateMyProfile already selects.
router.param("universityId", require("../middleware/inputGuard.middleware").requireObjectId);
router.get("/me", authMiddleware, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select(
      "name email role universityId campusId bio phone avatarUrl coverUrl username programme yearOfStudy semester onboardingCompletedAt courseId"
    );
    if (!user) {
      return res.status(404).json({ status: "error", message: "User not found" });
    }
    // id included explicitly: several components (PostCard, Polls,
    // Clubs, StudyGroups, CourseDetail) compare user.id against
    // author/member/voter arrays — a refreshUser() call that dropped
    // it would silently break ownership checks app-wide.
    res.status(200).json({ status: "success", user: { id: user._id, ...user.toObject() } });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error fetching profile: " + error.message });
  }
});

// Register route
// Public, unauthenticated — a user filling out the registration form
// has no token yet, so this cannot sit behind authMiddleware. Only
// exposes name + id, nothing else about a university, so there is no
// sensitive-data concern in leaving it open.
router.get("/universities", async (req, res) => {
  try {
    const University = require("../models/University");
    const {
      buildUniversitySearchFilters,
    } = require("../utils/universitySearch");

    // Keep the legacy list behavior for existing clients that do not
    // provide a search term. New registration forms should pass ?search=.
    if (!Object.prototype.hasOwnProperty.call(req.query, "search")) {
      const filter = { status: "active" };
      const country =
        typeof req.query.country === "string"
          ? req.query.country.trim()
          : "";

      if (country) filter.country = country;

      const universities = await University.find(filter)
        .select("name country")
        .sort({ name: 1 });

      return res.status(200).json({
        status: "success",
        data: universities,
      });
    }

    const search =
      typeof req.query.search === "string" ? req.query.search : "";

    const filters = buildUniversitySearchFilters(
      search,
      req.query.country
    );

    if (!filters.ok) {
      return res.status(200).json({
        status: "success",
        data: [],
      });
    }

    // Both searches are bounded. The first supports full-name prefixes;
    // the second supports word prefixes such as "Nairobi" in
    // "University of Nairobi". Country filtering applies to both.
    const [nameMatches, tokenMatches] = await Promise.all([
      University.find(filters.fullNameFilter)
        .select("name country")
        .sort({ nameSearch: 1 })
        .limit(8)
        .lean(),
      University.find(filters.tokenFilter)
        .select("name country")
        .limit(8)
        .lean(),
    ]);

    const unique = new Map();
    for (const university of [...nameMatches, ...tokenMatches]) {
      unique.set(String(university._id), university);
    }

    const universities = [...unique.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 8);

    return res.status(200).json({
      status: "success",
      data: universities,
    });
  } catch (error) {
    res.status(500).json({
      status: "error",
      message: "Error fetching universities: " + error.message,
    });
  }
});

router.get("/universities/:universityId/campuses", async (req, res) => {
  try {
    const University = require("../models/University");
    const Campus = require("../models/Campus");

    const university = await University.findById(req.params.universityId).select("_id");

    if (!university) {
      return res.status(404).json({
        status: "error",
        message: "University not found",
      });
    }

    const campuses = await Campus.find({
      universityId: university._id,
      status: "active",
    })
      .select("name code")
      .sort({ name: 1 });

    res.status(200).json({
      status: "success",
      data: campuses,
    });
  } catch (error) {
    res.status(500).json({
      status: "error",
      message: "Error fetching campuses: " + error.message,
    });
  }
});

// Exact match first; otherwise ignore capitals and stray spaces.
async function findByEmail(email) {
  const clean = String(email).trim();
  const exact = await User.findOne({ email: clean });
  if (exact) return exact;
  return User.findOne({ email: new RegExp("^" + clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$", "i") });
}

// The one answer to a valid registration request, whether or not the address was already taken.
function registerAnswer(userId, email) {
  return {
    status: "success",
    message: "Check your email. We have sent you a message with what to do next.",
    userId,
    email: String(email).trim().toLowerCase(),
  };
}

router.post("/register", authLimits.register, async (req, res) => {
  try {
    const { name, email, password, confirmPassword, universityId, campusId, username } = req.body;

    // Every value must be plain text (never an object a database would read as a query).
    const none = (v) => v === undefined || v === null || v === "";
    if (
      [name, email, password, confirmPassword].some((v) => v !== undefined && typeof v !== "string") ||
      (!none(universityId) && !isObjectIdString(universityId)) ||
      (!none(campusId) && !isObjectIdString(campusId)) ||
      (!none(username) && typeof username !== "string")
    ) {
      return res.status(400).json({ status: "error", message: "Invalid request." });
    }

    if (!name || !email || !password || !confirmPassword) {
      return res.status(400).json({
        status: "error",
        message: "Please provide all required fields",
      });
    }

    if (password !== confirmPassword) {
      return res.status(400).json({
        status: "error",
        message: "Passwords do not match",
      });
    }

    {
      // At least 8 characters, and not a common, patterned or personal password (utils/passwordPolicy.js).
      const policy = checkPassword(password, { email, name });
      if (!policy.ok) return res.status(400).json({ status: "error", message: policy.message });
    }

    if (!universityId) {
      return res.status(400).json({
        status: "error",
        message: "University is required",
      });
    }

    let selectedCampusId = null;

    if (campusId) {
      const Campus = require("../models/Campus");

      const campus = await Campus.findOne({
        _id: campusId,
        universityId,
        status: "active",
      }).select("_id");

      if (!campus) {
        return res.status(400).json({
          status: "error",
          message: "Selected campus does not belong to the selected university or is inactive",
        });
      }

      selectedCampusId = campus._id;
    }

    // SECURITY: public registration can only ever create "student" accounts.
    // Any "role" field in the request body is intentionally ignored — do not
    // reintroduce a client-supplied role here. Admin and lecturer accounts
    // must be created through scripts/seedAdmin.js or a protected,
    // admin-authenticated endpoint, never through this public route.
    const requestedRole = "student";

    // Username: this check comes BEFORE the "already registered" check, so a taken username gets the same refusal for every
    // address and cannot be used to test whether an address is registered. Use the one the client chose (must be valid and free), or generate one.
    const usernameResult = await peopleService.resolveSignupUsername({ requested: username, name, email });
    if (!usernameResult.ok) {
      return res.status(400).json({ status: "error", message: usernameResult.message });
    }

    // An address that already has an account gets the SAME answer as a new one (registration must not reveal who is a
    // member). The owner is told by email instead, and the id in the answer is a made-up one that leads nowhere.
    const existingUser = await findByEmail(email);
    if (existingUser) {
      await bcryptjs.hash(password, 10); // do the same slow work, so the answer takes about as long
      notifyAccountExists({ user: existingUser, send: sendNoticeEmail }); // not awaited
      return res.status(201).json(registerAnswer(new mongoose.Types.ObjectId().toString(), email));
    }

    const hashedPassword = await bcryptjs.hash(password, 10);

    // isVerified defaults to false on the schema — this account
    // cannot log in yet. No token is issued here anymore; the client
    // must call /verify-otp with the code just emailed before /login
    // will succeed.
    const newUser = await User.create({
      name,
      email: email.trim().toLowerCase(),
      password: hashedPassword,
      universityId,
      campusId: selectedCampusId,
      role: requestedRole,
      ...usernameResult.fields,
    });

    const code = await createOtp(newUser._id.toString(), "verify_signup");
    // Sent without waiting, exactly as the "already registered" path sends its notice, so both answers take about the
    // same time. A failure is logged only: the client can call /resend-otp.
    sendOtpEmail(newUser.email, code, "verify_signup").catch((emailError) => {
      console.error("✗ Failed to send signup OTP email:", emailError.message);
    });

    res.status(201).json(registerAnswer(newUser._id.toString(), newUser.email));
  } catch (error) {
    // Two sign-ups at the same instant: the database allows one, the others are told to retry.
    if (error.code === 11000) {
      return res.status(409).json({ status: "error", userSafe: true, message: "That sign-up is already being processed. Please try again in a moment." });
    }
    res.status(500).json({
      status: "error",
      message: "Error registering user: " + error.message,
    });
  }
});

// Confirms a signup verification code. On success, marks the account
// verified — this is the point at which the account first becomes
// able to log in at all.
router.post("/verify-otp", authLimits.verifyFlood, authLimits.verifyCode, async (req, res) => {
  try {
    const { userId, code } = req.body;
    if (!userId || !code) {
      return res.status(400).json({ status: "error", message: "userId and code are required" });
    }
    // Only a 24-character id and a 6-digit code, both as plain text, can ever be real. Anything else (an object
    // such as {"$ne": null} included) is refused before it reaches a query.
    if (!isObjectIdString(userId) || !isOtpCode(code)) {
      return res.status(400).json({ status: "error", message: "Invalid or expired code" });
    }

    const user = await User.findById(userId);
    if (!user) {
      // Same answer as a wrong code, so an id that leads nowhere (see /register) cannot be told from a real one.
      return res.status(400).json({ status: "error", message: "Invalid or expired code" });
    }

    const isValid = await verifyOtp(userId, "verify_signup", code);
    if (!isValid) {
      return res.status(400).json({ status: "error", message: "Invalid or expired code" });
    }

    user.isVerified = true;
    await user.save();

    // Verification is complete — safe to issue a token now, sparing
    // the user a separate login step immediately after signing up.
    const token = generateToken(user);

    res.status(200).json({
      status: "success",
      message: "Account verified",
      token,
      user: userResponseShape(user),
    });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error verifying code: " + error.message });
  }
});

// Resends a signup verification code — for expired codes or emails
// that didn't arrive. Deliberately does not reveal whether the userId
// exists in a different state (e.g. already verified) beyond what's
// needed for the client to react correctly.
router.post("/resend-otp", authLimits.sendCodeIp, authLimits.sendCode, async (req, res) => {
  try {
    const { userId } = req.body;
    if (!userId) {
      return res.status(400).json({ status: "error", message: "userId is required" });
    }
    if (!isObjectIdString(userId)) {
      return res.status(400).json({ status: "error", message: "Invalid request." });
    }

    const user = await User.findById(userId);
    if (!user || user.isVerified) {
      // The same answer as a real send, so this cannot be used to find out which ids are real or verified.
      return res.status(200).json({ status: "success", message: "If this account needs a code, a new one has been sent." });
    }

    const code = await createOtp(userId, "verify_signup");
    try {
      await sendOtpEmail(user.email, code, "verify_signup");
    } catch (emailError) {
      console.error("✗ Failed to resend OTP email:", emailError.message);
      return res.status(502).json({
        status: "error",
        message: "Could not send the verification email right now. Please try again shortly.",
      });
    }

    res.status(200).json({ status: "success", message: "If this account needs a code, a new one has been sent." });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error resending code: " + error.message });
  }
});

// Login route
router.post("/login", authLimits.loginFlood, authLimits.login, authLimits.loginAccount, async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({
        status: "error",
        message: "Please provide email and password",
      });
    }
    if (typeof email !== "string" || typeof password !== "string") {
      return res.status(400).json({ status: "error", message: "Invalid email or password" });
    }

    const user = await findByEmail(email);

    // A self-deleted account is anonymized (email and password are
    // scrambled), so it should never match here; this is a belt-and-braces
    // guard. Same generic message as a wrong password so login never
    // reveals that an account existed.
    if (!user || user.deletedAt) {
      return res.status(400).json({
        status: "error",
        message: "Invalid email or password",
      });
    }

    const isPasswordValid = await bcryptjs.compare(password, user.password);

    if (!isPasswordValid) {
      return res.status(400).json({
        status: "error",
        message: "Invalid email or password",
      });
    }

    // An admin-removed account cannot sign in. Checked only after the password is correct, so
    // login still never reveals whether an account exists.
    if (user.removedAt) {
      return res.status(403).json({
        status: "error",
        message: "This account was removed by your institution. If you think this is a mistake, contact your university administration.",
      });
    }

    // Signup verification gate — an unverified account cannot log in
    // at all, per the earlier design decision. Checked before the 2FA
    // branch below, since an unverified account shouldn't be able to
    // trigger a 2FA email either.
    if (!user.isVerified) {
      return res.status(403).json({
        status: "error",
        message: "Please verify your email before logging in.",
        requiresVerification: true,
        userId: user._id,
      });
    }

    // 2FA branch: password was correct, but this account has opted
    // into a second factor, or its role (administrator, superadmin) requires one (utils/staffTwoFactor.js). No token is issued yet — the client must
    // call /verify-login-otp with the code just emailed to complete
    // the login. This mirrors the register→verify-otp two-step shape
    // above, reusing the same OtpCode model with a different purpose.
    if (requiresTwoFactor(user)) {
      const code = await createOtp(user._id.toString(), "login_2fa");
      try {
        await sendOtpEmail(user.email, code, "login_2fa");
      } catch (emailError) {
        console.error("✗ Failed to send 2FA login OTP email:", emailError.message);
        return res.status(502).json({
          status: "error",
          message: "Could not send the login code right now. Please try again shortly.",
        });
      }

      return res.status(200).json({
        status: "success",
        message: "A login code has been sent to your email.",
        requiresTwoFactor: true,
        userId: user._id,
      });
    }

    const token = generateToken(user);

    res.status(200).json({
      status: "success",
      message: "Login successful",
      token,
      user: userResponseShape(user),
    });
  } catch (error) {
    res.status(500).json({
      status: "error",
      message: "Error logging in: " + error.message,
    });
  }
});

// Completes a 2FA login: password was already verified in /login,
// this only checks the emailed code and issues the token.
router.post("/verify-login-otp", authLimits.verifyFlood, authLimits.verifyCode, async (req, res) => {
  try {
    const { userId, code } = req.body;
    if (!userId || !code) {
      return res.status(400).json({ status: "error", message: "userId and code are required" });
    }
    if (!isObjectIdString(userId) || !isOtpCode(code)) {
      return res.status(400).json({ status: "error", message: "Invalid or expired code" });
    }

    const user = await User.findById(userId);
    // An id that leads nowhere, or an account that is deleted, removed or unverified, looks exactly like a wrong code.
    if (!user || user.deletedAt || user.removedAt || user.isVerified === false) {
      return res.status(400).json({ status: "error", message: "Invalid or expired code" });
    }

    const isValid = await verifyOtp(userId, "login_2fa", code);
    if (!isValid) {
      return res.status(400).json({ status: "error", message: "Invalid or expired code" });
    }

    const token = generateToken(user);

    res.status(200).json({
      status: "success",
      message: "Login successful",
      token,
      user: userResponseShape(user),
    });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error completing login: " + error.message });
  }
});

// Requests a password change: caller must already be logged in AND
// re-supply their current password (not just hold a valid token) —
// this prevents an unattended, already-authenticated session from
// being used by someone else to silently change the password. On
// success, sends an OTP to the account's own email; the actual
// password is NOT changed until /confirm-password-change verifies it.
router.post("/request-password-change", authMiddleware, authLimits.passwordChange, async (req, res) => {
  try {
    const { currentPassword, newPassword, confirmNewPassword } = req.body;

    if (!currentPassword || !newPassword || !confirmNewPassword) {
      return res.status(400).json({
        status: "error",
        message: "currentPassword, newPassword, and confirmNewPassword are required",
      });
    }

    if (newPassword !== confirmNewPassword) {
      return res.status(400).json({ status: "error", message: "New passwords do not match" });
    }

    {
      const policy = checkPassword(newPassword, { email: req.user && req.user.email });
      if (!policy.ok) return res.status(400).json({ status: "error", message: policy.message });
    }

    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ status: "error", message: "User not found" });
    }

    const isCurrentPasswordValid = await bcryptjs.compare(currentPassword, user.password);
    if (!isCurrentPasswordValid) {
      return res.status(400).json({ status: "error", message: "Current password is incorrect" });
    }

    // The new password is hashed and stashed on the user document now
    // (not saved as the active password yet) so /confirm-password-change
    // doesn't need the client to resend it alongside the OTP - the
    // client only needs to send the code back.
    user.pendingPasswordHash = await bcryptjs.hash(newPassword, 10);
    await user.save();

    const code = await createOtp(user._id.toString(), "password_change");
    try {
      await sendOtpEmail(user.email, code, "password_change");
    } catch (emailError) {
      console.error("✗ Failed to send password-change OTP email:", emailError.message);
      return res.status(502).json({
        status: "error",
        message: "Could not send the confirmation email right now. Please try again shortly.",
      });
    }

    res.status(200).json({
      status: "success",
      message: "A confirmation code has been sent to your email.",
    });
  } catch (error) {
    res.status(500).json({
      status: "error",
      message: "Error requesting password change: " + error.message,
    });
  }
});

// Confirms a password change: verifies the OTP, then promotes the
// pendingPasswordHash (set in /request-password-change) to the
// user's actual password. Requires the same authenticated session
// that started the request.
router.post("/confirm-password-change", authMiddleware, authLimits.passwordChange, async (req, res) => {
  try {
    const { code } = req.body;
    if (!code) {
      return res.status(400).json({ status: "error", message: "code is required" });
    }

    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ status: "error", message: "User not found" });
    }

    if (!user.pendingPasswordHash) {
      return res.status(400).json({
        status: "error",
        message: "No password change is currently pending. Please start again.",
      });
    }

    const isValid = await verifyOtp(user._id.toString(), "password_change", code);
    if (!isValid) {
      return res.status(400).json({ status: "error", message: "Invalid or expired code" });
    }

    user.password = user.pendingPasswordHash;
    user.pendingPasswordHash = undefined;
    // A changed password ends every session, including this one (the app signs the person out and they sign in with
    // the new password). Before, a stolen session survived a password change.
    user.tokenVersion = (user.tokenVersion || 0) + 1;
    await user.save();
    dropSockets(user._id);

    // Tell the owner by email (best effort), so a change they did not make cannot go unnoticed.
    notifyPasswordChanged({ user, send: sendNoticeEmail });

    res.status(200).json({ status: "success", message: "Password changed. Please sign in again with your new password.", signedOut: true });
  } catch (error) {
    res.status(500).json({
      status: "error",
      message: "Error confirming password change: " + error.message,
    });
  }
});


// Starts a password reset for a logged-out user. Deliberately does
// NOT reveal whether the email exists — the response is identical
// either way, so this endpoint can't be used to enumerate registered
// accounts. If the email does belong to an account, an OTP is sent;
// if not, nothing happens, but the client sees the same success
// message regardless.
// Sign out of every device: raises the account's tokenVersion, so every token issued before now is refused.
router.post("/logout-all", authMiddleware, authLimits.passwordChange, async (req, res) => {
  try {
    const result = await logoutEverywhere({ User }, req.user.id);
    if (!result.ok) return res.status(404).json({ status: "error", message: "Account not found" });
    dropSockets(req.user.id);
    return res.status(200).json({ status: "success", message: "You have been signed out of all devices." });
  } catch (error) {
    return res.status(500).json({ status: "error", message: "Error signing out: " + error.message });
  }
});

router.post("/forgot-password", authLimits.sendCodeIp, authLimits.sendCode, async (req, res) => {
  try {
    const { email } = req.body;

    if (!email) {
      return res.status(400).json({ status: "error", message: "Email is required" });
    }
    if (typeof email !== "string") {
      return res.status(400).json({ status: "error", message: "Invalid request." });
    }

    const genericResponse = {
      status: "success",
      message: "If an account exists for that email, a reset code has been sent.",
    };

    const user = await findByEmail(email);
    if (!user) {
      // Same response as the success case — do not reveal non-existence.
      return res.status(200).json(genericResponse);
    }

    const code = await createOtp(user._id.toString(), "password_reset");
    try {
      await sendOtpEmail(user.email, code, "password_reset");
    } catch (emailError) {
      console.error("✗ Failed to send password-reset OTP email:", emailError.message);
      // Still return the generic response — do not leak that this
      // specific email's send failed, which would itself reveal the
      // email exists. The user can retry; if it keeps failing that's
      // an operational issue to catch via server logs, not a signal
      // to hand back to an unauthenticated caller.
    }

    res.status(200).json(genericResponse);
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error processing request: " + error.message });
  }
});

// Completes a password reset: verifies the OTP against the email
// (not a userId, since the caller is logged out and was never given
// one), then sets the new password directly. Also bumps tokenVersion
// so any existing sessions for this account are invalidated — this
// is the one password-change flow that should log out other
// sessions, since it exists specifically to recover from a
// potentially-compromised or lost-access account.
router.post("/reset-password", authLimits.resetFlood, authLimits.resetPassword, async (req, res) => {
  try {
    const { email, code, newPassword, confirmNewPassword } = req.body;

    if (!email || !code || !newPassword || !confirmNewPassword) {
      return res.status(400).json({
        status: "error",
        message: "email, code, newPassword, and confirmNewPassword are required",
      });
    }
    if ([email, code, newPassword, confirmNewPassword].some((v) => typeof v !== "string")) {
      return res.status(400).json({ status: "error", message: "Invalid request." });
    }

    if (newPassword !== confirmNewPassword) {
      return res.status(400).json({ status: "error", message: "New passwords do not match" });
    }

    {
      const policy = checkPassword(newPassword, { email });
      if (!policy.ok) return res.status(400).json({ status: "error", message: policy.message });
    }

    const user = await findByEmail(email);
    if (!user) {
      // A wrong/expired code and a nonexistent email should look the
      // same to the caller, for the same enumeration-prevention
      // reason as /forgot-password above.
      return res.status(400).json({ status: "error", message: "Invalid or expired code" });
    }

    const isValid = await verifyOtp(user._id.toString(), "password_reset", code);
    if (!isValid) {
      return res.status(400).json({ status: "error", message: "Invalid or expired code" });
    }

    user.password = await bcryptjs.hash(newPassword, 10);
    user.tokenVersion = (user.tokenVersion || 0) + 1;
    await user.save();
    dropSockets(user._id);
    notifyPasswordChanged({ user, send: sendNoticeEmail });

    res.status(200).json({
      status: "success",
      message: "Password reset successfully. Please log in with your new password.",
    });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error resetting password: " + error.message });
  }
});

router.VALID_ROLES = VALID_ROLES;

module.exports = router;
