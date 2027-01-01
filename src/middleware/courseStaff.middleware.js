"use strict";
// A lecturer may act only on their own course, an admin only inside their university. Role checks stay in the controllers.
function createCourseStaffGuard({ Course, Assignment, Submission, CAT }) {
  const courseIdFrom = {
    course: async (p) => p.courseId,
    assignment: async (p) => (await Assignment.findById(p.assignmentId))?.courseId,
    submission: async (p) => {
      const s = await Submission.findById(p.id);
      return s && (await Assignment.findById(s.assignmentId))?.courseId;
    },
    cat: async (p) => (await CAT.findById(p.catId))?.courseId,
    assignmentById: async (p) => (await Assignment.findById(p.id))?.courseId,
    catById: async (p) => (await CAT.findById(p.id))?.courseId,
  };
  return (kind, { members = false } = {}) => async (req, res, next) => {
    const { role, id, universityId } = req.user;
    if (role !== "lecturer" && role !== "admin" && !(members && role === "student")) return next();
    try {
      const courseId = await courseIdFrom[kind](req.params);
      const course = courseId && (await Course.findById(courseId));
      if (!course) return res.status(404).json({ status: "error", message: "Not found" });
      const ok = role === "student"
        ? (course.enrolledStudentIds || []).map(String).includes(String(id))
        : role === "lecturer"
        ? String(course.lecturerId) === String(id)
        : Boolean(universityId) && String(course.universityId) === String(universityId);
      if (ok) return next();
      return res.status(403).json({ status: "error", message: role === "student" ? "Join this course to see its work." : "This is not your course." });
    } catch (error) {
      if (error.name === "CastError") return res.status(404).json({ status: "error", message: "Not found" });
      console.error("Course access check failed:", error.message);
      return res.status(500).json({ status: "error", message: "Could not check access." });
    }
  };
}
module.exports = { createCourseStaffGuard };
