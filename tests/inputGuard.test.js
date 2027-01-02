const test = require("node:test");
const assert = require("node:assert");
const { textFields, requireObjectId } = require("../src/middleware/inputGuard.middleware");

const run = (fn, ...args) => {
  let code = 200;
  const res = { status(c) { code = c; return this; }, json() {} };
  fn(args[0], res, () => {}, args[1]);
  return code;
};

test("objects where text belongs and junk ids are refused", () => {
  assert.equal(run(textFields, { body: { title: {} } }), 400);
  assert.equal(run(textFields, { body: { title: "fine", message: null } }), 200);
  assert.equal(run(requireObjectId, {}, "zzz"), 400);
  assert.equal(run(requireObjectId, {}, "6b38253d6846f8eb43027999"), 200);
});
