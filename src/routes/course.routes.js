const router = require("express").Router();
const ctrl = require("../controllers/course.controller");
const unitsCtrl = require("../controllers/units.controller");
const resourcesCtrl = require("../controllers/resources.controller");
const timetableCtrl = require("../controllers/timetable.controller");
const attendanceCtrl = require("../controllers/attendance.controller");
const auth = require("../middleware/auth.middleware");
const { requireFeature } = require("../middleware/featureGuard");
const { uploadDocument } = require("../middleware/upload.middleware");

// Courses
const teaches = require("../middleware/courseStaff.middleware").createCourseStaffGuard({
  Course: require("../models/Course"),
  Assignment: require("../models/Assignment"),
  Submission: require("../models/Submission"),
  CAT: require("../models/CAT"),
});

router.param("courseId", require("../middleware/inputGuard.middleware").requireObjectId);
router.get("/", auth, unitsCtrl.list);
router.post("/", auth, ctrl.createCourse);
// /available must stay above /:id or "available" would be read as a course id.
router.get("/available", auth, unitsCtrl.available);
router.get("/:id", auth, unitsCtrl.getCourseById);
router.post("/:id/enroll", auth, unitsCtrl.enroll);
router.delete("/:id/enroll", auth, unitsCtrl.unenroll);
router.get("/:courseId/students", auth, ctrl.getStudentsForCourse);

// Units — Unit is a global catalog (superadmin-managed, see
// admin.routes.js's /admin/units); this attaches an existing catalog
// unit to a course, it does not create a new one.
// /units/catalog before /:courseId/units even though they don't
// actually collide (different second segment) — kept together for
// readability, and to avoid relying on that non-collision holding as
// routes are edited later.
router.get("/units/catalog", auth, ctrl.getUnitCatalog);
router.get("/:courseId/units", auth, ctrl.getUnitsForCourse);
router.post("/:courseId/units", auth, teaches("course"), ctrl.attachUnit);

// Assignments
router.get("/:courseId/assignments", auth, teaches("course", { members: true }), ctrl.getAssignmentsForCourse);
router.post("/:courseId/assignments", auth, teaches("course"), ctrl.createAssignment);
router.get("/assignments/:id", auth, teaches("assignmentById", { members: true }), ctrl.getAssignmentById);

// Submissions
router.post("/assignments/:assignmentId/submit", auth, ctrl.submitAssignment);
router.get("/assignments/:assignmentId/my-submission", auth, ctrl.getMySubmission);
router.get("/assignments/:assignmentId/submissions", auth, teaches("assignment"), ctrl.getSubmissionsForAssignment);
router.patch("/submissions/:id/grade", auth, teaches("submission"), ctrl.gradeSubmission);

// CATs
router.get("/:courseId/cats", auth, teaches("course", { members: true }), ctrl.getCatsForCourse);
router.post("/:courseId/cats", auth, teaches("course"), ctrl.createCat);
router.get("/cats/:id", auth, teaches("catById", { members: true }), ctrl.getCatById);

// Results
router.post("/cats/:catId/results", auth, teaches("cat"), ctrl.publishResult);
router.get("/cats/:catId/my-result", auth, ctrl.getMyResultForCat);

// Notes
router.get("/:courseId/notes", auth, teaches("course", { members: true }), resourcesCtrl.getNotesForCourse);
router.post("/:courseId/notes", auth, teaches("course"), requireFeature("uploads"), uploadDocument.single("file"), resourcesCtrl.uploadNote);

// Past Papers
router.get("/:courseId/past-papers", auth, resourcesCtrl.getPastPapersForCourse);
router.post("/:courseId/past-papers", auth, teaches("course"), requireFeature("uploads"), uploadDocument.single("file"), resourcesCtrl.uploadPastPaper);

// Timetable
router.get("/:courseId/timetable", auth, timetableCtrl.getTimetableForCourse);
router.post("/:courseId/timetable", auth, timetableCtrl.createTimetableEntry);
router.delete("/timetable/:id", auth, timetableCtrl.deleteTimetableEntry);
router.get("/:courseId/timetable/mine", auth, timetableCtrl.getMyScheduleForCourse);
router.put("/timetable/:timetableId/override", auth, timetableCtrl.setMyOverride);
router.delete("/timetable/:timetableId/override", auth, timetableCtrl.deleteMyOverride);
// Attendance
router.post("/:courseId/attendance", auth, attendanceCtrl.signAttendance);
router.get("/:courseId/attendance/mine", auth, attendanceCtrl.getMyAttendanceForCourse);
router.get("/:courseId/attendance", auth, teaches("course"), attendanceCtrl.getAttendanceForCourse);
module.exports = router;
