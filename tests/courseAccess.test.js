const test = require("node:test");
const assert = require("node:assert");
const { createCourseStaffGuard } = require("../src/middleware/courseStaff.middleware");

const guard = createCourseStaffGuard({ Course: { findById: async () => ({ lecturerId: "L1", universityId: "U1" }) } })("course");
async function run(user) {
  let code = 200;
  const res = { status(c) { code = c; return this; }, json() {} };
  await guard({ user, params: { courseId: "c" } }, res, () => {});
  return code;
}

test("only the course's lecturer or that university's admin gets through", async () => {
  assert.equal(await run({ role: "lecturer", id: "L1" }), 200);
  assert.equal(await run({ role: "lecturer", id: "L2" }), 403);
  assert.equal(await run({ role: "admin", id: "A", universityId: "U1" }), 200);
  assert.equal(await run({ role: "admin", id: "A", universityId: "U2" }), 403);
});
