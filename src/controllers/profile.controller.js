const mongoose = require("mongoose");
const Follow = require("../models/Follow");
const Post = require("../models/Post");
const bcryptjs = require("bcryptjs");
const crypto = require("crypto");
const Portfolio = require("../models/Portfolio");
const Achievement = require("../models/Achievement");
const User = require("../models/User");
const postAccess = require("../services/postAccess.service");
const University = require("../models/University");
const universityLock = require("../utils/universityLock.rules");
const academicProfile = require("../utils/academicProfile.rules");
const Course = require("../models/Course");
const Feedback = require("../models/Feedback");
const { uploadBufferToCloudinary } = require("../config/cloudinary");
const { dropSockets } = require("../services/realtime.service");

exports.getMyPortfolio = async (req, res) => {
  try {
    let portfolio = await Portfolio.findOne({ userId: req.user.id });
    if (!portfolio) {
      // Auto-create an empty portfolio on first fetch rather than
      // returning 404 — a new user genuinely just hasn't filled
      // anything in yet, this isn't an error state.
      portfolio = await Portfolio.create({ userId: req.user.id });
    }
    res.status(200).json({ status: "success", data: portfolio });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error fetching portfolio: " + error.message });
  }
};

exports.updateMyPortfolio = async (req, res) => {
  try {
    const { skills, languages, projects, volunteerHours } = req.body;
    const update = { updatedAt: new Date() };
    if (skills !== undefined) update.skills = skills;
    if (languages !== undefined) update.languages = languages;
    if (projects !== undefined) update.projects = projects;
    if (volunteerHours !== undefined) update.volunteerHours = volunteerHours;

    const portfolio = await Portfolio.findOneAndUpdate(
      { userId: req.user.id },
      { $set: update },
      { new: true, upsert: true }
    );
    res.status(200).json({ status: "success", data: portfolio });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error updating portfolio: " + error.message });
  }
};

exports.uploadResume = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ status: "error", message: "No file provided" });
    }
    const result = await uploadBufferToCloudinary(req.file.buffer, "unilink/resumes", "raw");
    const portfolio = await Portfolio.findOneAndUpdate(
      { userId: req.user.id },
      { $set: { resumeUrl: result.secure_url, updatedAt: new Date() } },
      { new: true, upsert: true }
    );
    res.status(200).json({ status: "success", data: portfolio });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error uploading resume: " + error.message });
  }
};

exports.addCertificate = async (req, res) => {
  try {
    const { title, issuer } = req.body;
    if (!title) {
      return res.status(400).json({ status: "error", message: "title is required" });
    }
    let fileUrl;
    if (req.file) {
      const result = await uploadBufferToCloudinary(req.file.buffer, "unilink/certificates", "raw");
      fileUrl = result.secure_url;
    }
    const portfolio = await Portfolio.findOneAndUpdate(
      { userId: req.user.id },
      { $push: { certificates: { title, issuer, fileUrl, issuedAt: new Date() } } },
      { new: true, upsert: true }
    );
    res.status(200).json({ status: "success", data: portfolio });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error adding certificate: " + error.message });
  }
};

exports.getAchievementsForUser = async (req, res) => {
  try {
    const userId = req.params.userId || req.user.id;
    if (String(userId) !== String(req.user.id) && !(await postAccess.canViewUser(req.user.id, userId))) {
      return res.status(404).json({ status: "error", message: "User not found" });
    }
    const achievements = await Achievement.find({ userId }).sort({ awardedAt: -1 });
    res.status(200).json({ status: "success", count: achievements.length, data: achievements });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error fetching achievements: " + error.message });
  }
};

// Minimal, non-sensitive user lookup — used to resolve a display name
// for a conversation partner in Messages, and now also the public
// profile view reached by tapping a post author's or commenter's
// name. Selects name/role/avatarUrl/bio — never email, password,
// universityId, or status. avatarUrl and bio were added tonight
// alongside the new public-profile screen; both are the same
// exposure tier as name itself (already visible on every post) and
// were already user-controlled, public-facing fields the user chose
// to set via Edit Profile — not a new privacy surface. Any
// authenticated user can look up this same information about any
// other user, which is the same exposure level as seeing someone's
// name and avatar on a post or in a shared course roster.
exports.getUserSummary = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.userId)) {
      return res.status(400).json({ status: "error", message: "Invalid user id" });
    }
    const user = await User.findById(req.params.userId).select("name role avatarUrl bio username");
    if (!user) {
      return res.status(404).json({ status: "error", message: "User not found" });
    }
    // This lookup is open across the platform by design (Messages resolves names with it), but a block
    // still hides the person.
    if (!(await postAccess.canViewUser(req.user.id, req.params.userId, { scopeUniversity: false }))) {
      return res.status(404).json({ status: "error", message: "User not found" });
    }

    const userId = String(user._id);
    const visibleFilter = await postAccess.visibleFilter(req.user.id);

    const [postsCount, followersCount, followingCount] = await Promise.all([
      // Profile posts are the user's normal/main-feed posts.
      // Community posts remain membership-gated and are not exposed
      // through the public profile count.
      // Only the posts this viewer may see: a post can be for followers, friends or chosen people only.
      Post.countDocuments(visibleFilter ? { userId, communityId: null, $and: [visibleFilter] } : { userId, communityId: null }),
      Follow.countDocuments({ followingId: userId }),
      Follow.countDocuments({ followerId: userId }),
    ]);

    res.status(200).json({
      status: "success",
      data: {
        _id: user._id,
        name: user.name,
        role: user.role,
        avatarUrl: user.avatarUrl,
        bio: user.bio,
        username: user.username,
        postsCount,
        followersCount,
        followingCount,
      },
    });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error fetching user summary: " + error.message });
  }
};

// Core identity fields (name, bio, phone) live on User, not Portfolio
// — Portfolio is deliberately scoped to career/academic extension
// data per its own header comment (skills, resume, projects), while
// this is "who you are," the same category as name/email already on
// User. Deliberately whitelisted rather than `req.body` spread
// directly onto the document: email, password, role, status, and the
// OTP/2FA fields must never be settable through this route, even if
// a client accidentally or maliciously includes them in the body.
exports.updateMyProfile = async (req, res) => {
  try {
    const { name, bio, phone, admissionNumber, universityId, courseId, programme, yearOfStudy, semester, onboardingCompleted } = req.body;
    const update = {};
    if (name !== undefined) update.name = name;
    if (bio !== undefined) update.bio = bio;
    if (phone !== undefined) update.phone = phone;

    // University is selected during academic onboarding and is used by
    // /courses/available to scope the course catalogue. It also decides what a user may see, so
    // it can only be changed by a student who has not finished academic setup (see
    // utils/universityLock.rules.js). Anything else is refused before anything is written.
    let me = null;
    if (universityId !== undefined || courseId !== undefined) {
      me = await User.findById(req.user.id).select("role universityId courseId onboardingCompletedAt programme yearOfStudy semester");
      if (!me) {
        return res.status(404).json({ status: "error", message: "User not found" });
      }
    }
    if (universityId !== undefined) {
      const decision = universityLock.decideUniversityChange(me, universityId);
      if (!decision.ok) {
        return res.status(decision.status).json({ status: "error", message: decision.message });
      }
      if (decision.change) {
        if (!(await University.exists({ _id: decision.value }))) {
          return res.status(400).json({ status: "error", message: "That university does not exist." });
        }
        update.universityId = decision.value;
        // A campus belongs to one university, so the old one no longer applies.
        update.campusId = null;
      }
    }

    // Cleaned values replace the raw ones above. The first bad field rejects the whole request.
    const unitsRules = require("../utils/units.rules");
    const checked = unitsRules.validateProfileFields({ name, bio, phone, programme, yearOfStudy, semester });
    if (!checked.ok) {
      return res.status(400).json({ status: "error", message: checked.message });
    }
    Object.assign(update, checked.update);
    if (onboardingCompleted === true) update.onboardingCompletedAt = new Date();

    // Course: the student's chosen programme, which must belong to their institution (the new one if they switch
    // in the same save). Switching institution clears the old course and programme, because both belong to the
    // old institution. Year of study and semester are left alone. See utils/academicProfile.rules.js.
    const universityChanged = update.universityId !== undefined;
    if (courseId !== undefined) {
      const wanted = typeof courseId === "string" ? courseId.trim() : courseId;
      const effectiveUniversity = universityChanged ? update.universityId : me.universityId;
      const course = typeof wanted === "string" && universityLock.isObjectId(wanted)
        ? await Course.findById(wanted).select("universityId title")
        : null;
      const choice = academicProfile.decideCourseSelection({ user: me, courseId: wanted, course, universityId: effectiveUniversity });
      if (!choice.ok) {
        return res.status(choice.status).json({ status: "error", message: choice.message });
      }
      update.courseId = choice.courseId;
      if (choice.courseId && update.programme === undefined) update.programme = course.title;
    } else if (universityChanged) {
      update.courseId = null;
      if (update.programme === undefined) update.programme = "";
    }

    // admissionNumber is a one-time, institution-issued identifier —
    // once set, it locks server-side (not just hidden in the UI) so a
    // direct API call can't rewrite it either. A student with no
    // admissionNumber yet (existing accounts predating this field) can
    // set it once; after that, this field is silently ignored rather
    // than erroring, so an unaware client resubmitting the same form
    // doesn't get a spurious failure.
    if (admissionNumber !== undefined) {
      const existing = await User.findById(req.user.id).select("admissionNumber");
      if (existing && !existing.admissionNumber) {
        update.admissionNumber = admissionNumber;
      }
    }

    const user = await User.findByIdAndUpdate(req.user.id, { $set: update }, { new: true }).select(
      "name email role universityId campusId bio phone avatarUrl coverUrl admissionNumber programme yearOfStudy semester onboardingCompletedAt courseId"
    );
    if (!user) {
      return res.status(404).json({ status: "error", message: "User not found" });
    }
    if (update.universityId !== undefined) {
      // Leaving an institution also leaves its courses, so the old institution's courses stop showing up.
      try {
        await Course.updateMany(
          { enrolledStudentIds: String(req.user.id), universityId: { $nin: [String(update.universityId), null] } },
          { $pull: { enrolledStudentIds: String(req.user.id) } }
        );
      } catch (cleanupError) {
        console.error("Could not clear old-institution enrolments:", cleanupError.message);
      }
    }
    res.status(200).json({ status: "success", data: user });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error updating profile: " + error.message });
  }
};

// Avatar and cover share this same shape (accept one image, upload to
// Cloudinary, save the resulting URL on User) so they're implemented
// once and parameterized by field name and Cloudinary folder, rather
// than duplicating the same five lines twice.
const uploadProfileImage = (fieldName, cloudinaryFolder) => async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ status: "error", message: "No file provided" });
    }
    const result = await uploadBufferToCloudinary(req.file.buffer, cloudinaryFolder, "image");
    const user = await User.findByIdAndUpdate(
      req.user.id,
      { $set: { [fieldName]: result.secure_url } },
      { new: true }
    ).select("name email role universityId bio phone avatarUrl coverUrl");
    if (!user) {
      return res.status(404).json({ status: "error", message: "User not found" });
    }
    // Mobile's edit.tsx reads result.data.url from this response —
    // returning both the full user object AND a top-level url field
    // covers that expectation without forcing a second round-trip,
    // while still giving any other caller the complete updated user.
    res.status(200).json({ status: "success", data: { ...user.toObject(), url: result.secure_url } });
  } catch (error) {
    res.status(500).json({ status: "error", message: `Error uploading ${fieldName}: ` + error.message });
  }
};

exports.uploadAvatar = uploadProfileImage("avatarUrl", "unilink/avatars");
exports.uploadCover = uploadProfileImage("coverUrl", "unilink/covers");

// ============================================================
// TRUSTED CONTACTS
// ============================================================
// Plain embedded array on User, not a separate model or collection —
// see User.js's own comment on trustedContacts for why (a contact is
// very often not a UniLink user at all).

exports.getTrustedContacts = async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select("trustedContacts");
    res.status(200).json({ status: "success", data: user?.trustedContacts || [] });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error fetching trusted contacts: " + error.message });
  }
};

exports.addTrustedContact = async (req, res) => {
  try {
    const { name, phone, relationship } = req.body;
    if (!name || !phone) {
      return res.status(400).json({ status: "error", message: "name and phone are required" });
    }
    const user = await User.findOneAndUpdate(
      { _id: req.user.id, "trustedContacts.4": { $exists: false } }, // five at most: each SOS text costs money
      { $push: { trustedContacts: { name: name.trim(), phone: phone.trim(), relationship: (relationship || "").trim() } } },
      { new: true }
    ).select("trustedContacts");
    if (!user) {
      return res.status(409).json({ status: "error", userSafe: true, message: "You can have up to five trusted contacts." });
    }
    res.status(201).json({ status: "success", data: user.trustedContacts });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error adding trusted contact: " + error.message });
  }
};

exports.deleteTrustedContact = async (req, res) => {
  try {
    const { contactId } = req.params;
    const user = await User.findByIdAndUpdate(
      req.user.id,
      { $pull: { trustedContacts: { _id: contactId } } },
      { new: true }
    ).select("trustedContacts");
    if (!user) {
      return res.status(404).json({ status: "error", message: "User not found" });
    }
    res.status(200).json({ status: "success", data: user.trustedContacts });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error removing trusted contact: " + error.message });
  }
};

// ============================================================
// PUSH TOKEN REGISTRATION
// ============================================================
// Called once on login/app-open with the device's Expo push token
// (see mobile's src/utils/pushNotifications.ts). One token per user —
// see User.js's own comment on the single-device limitation.

exports.registerPushToken = async (req, res) => {
  try {
    const { pushToken } = req.body;
    if (!pushToken || typeof pushToken !== "string") {
      return res.status(400).json({ status: "error", message: "pushToken is required" });
    }
    // Expo issues ONE token per device, shared by every account used on it. If another
    // account still holds this token (it logged out, or switched away), take it back:
    // otherwise their notifications, including message previews, keep arriving on a
    // phone that someone else is now using.
    await User.updateMany({ pushToken, _id: { $ne: req.user.id } }, { $set: { pushToken: null } });
    await User.findByIdAndUpdate(req.user.id, { $set: { pushToken } });
    res.status(200).json({ status: "success" });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error registering push token: " + error.message });
  }
};

// ============================================================
// USER SEARCH (by name)
// ============================================================
// GET /api/profile/search?q=<text>
// Powers "start a new message" and similar pickers. Scoped to the
// requester's own university (superadmin sees all), matching the
// isolation rule getFeed already enforces. Excludes: the requester
// themself, self-deleted accounts, unverified accounts, and
// superadmin accounts (not a messaging target). Capped at 20 and
// requires 2+ characters so it can't be used to dump the user table.
exports.searchUsers = async (req, res) => {
  try {
    const q = String(req.query.q || "").trim();
    if (q.length < 2) {
      return res.status(400).json({ status: "error", message: "Search text must be at least 2 characters" });
    }
    if (q.length > 50) {
      return res.status(400).json({ status: "error", message: "Search text is too long" });
    }

    const requester = await User.findById(req.user.id).select("universityId role");
    if (!requester) {
      return res.status(404).json({ status: "error", message: "User not found" });
    }

    // Escape regex metacharacters: q is user input going into $regex.
    const safe = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

    const filter = {
      _id: { $ne: req.user.id },
      name: { $regex: safe, $options: "i" },
      deletedAt: null,
      isVerified: true,
      role: { $ne: "superadmin" },
    };
    if (requester.role !== "superadmin") {
      filter.universityId = requester.universityId;
    }

    const users = await User.find(filter)
      .select("_id name role avatarUrl")
      .sort({ name: 1 })
      .limit(20)
      .lean();

    res.status(200).json({ status: "success", count: users.length, data: users });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error searching users: " + error.message });
  }
};

// ============================================================
// ACCOUNT DELETION (soft delete + anonymize)
// ============================================================
// DELETE /api/profile/me   body: { password }
// Requires the current password: a stolen unlocked phone or token
// must not be enough to destroy an account. The document is kept
// (so ~20 referencing collections don't dangle) but every
// identifying field is wiped, the password is replaced with an
// unguessable hash, and tokenVersion is bumped so every existing
// session dies immediately. Admins/superadmins cannot self-delete:
// that would orphan audit-log actors and the admin hierarchy.
exports.deleteMyAccount = async (req, res) => {
  try {
    const { password } = req.body || {};
    if (!password || typeof password !== "string") {
      return res.status(400).json({ status: "error", message: "Password is required to delete your account" });
    }

    const user = await User.findById(req.user.id);
    if (!user || user.deletedAt) {
      return res.status(404).json({ status: "error", message: "User not found" });
    }
    if (user.role === "admin" || user.role === "superadmin") {
      return res.status(403).json({
        status: "error",
        message: "Admin accounts cannot be self-deleted. Ask a superadmin to remove this account.",
      });
    }

    const ok = await bcryptjs.compare(password, user.password);
    if (!ok) {
      return res.status(400).json({ status: "error", message: "Incorrect password" });
    }

    // Problem reports are erased, not anonymised (what people type into them can identify them). Done first: if it
    // fails the request fails and can be repeated, so the Privacy Notice's promise is never broken quietly.
    await Feedback.deleteMany({ userId: String(user._id) });

    user.name = "Deleted User";
    user.email = `deleted+${user._id}@deleted.unilink.invalid`;
    user.password = await bcryptjs.hash(crypto.randomBytes(32).toString("hex"), 10);
    user.avatarUrl = null;
    user.coverUrl = null;
    user.bio = "";
    user.phone = "";
    user.admissionNumber = "";
    user.trustedContacts = [];
    user.pushToken = null;
    user.twoFactorEnabled = false;
    user.pendingPasswordHash = undefined;
    user.pendingResetPasswordHash = undefined;
    user.deletedAt = new Date();
    user.tokenVersion = (user.tokenVersion || 0) + 1;
    await user.save();
    dropSockets(user._id);

    res.status(200).json({ status: "success", message: "Account deleted" });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error deleting account: " + error.message });
  }
};

// DELETE /api/profile/push-token — called by the app on logout / account switch so this
// device stops receiving the leaving account's notifications.
exports.clearPushToken = async (req, res) => {
  try {
    await User.findByIdAndUpdate(req.user.id, { $set: { pushToken: null } });
    res.status(200).json({ status: "success" });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error clearing push token: " + error.message });
  }
};
