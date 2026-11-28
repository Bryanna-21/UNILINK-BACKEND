"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { requiresTwoFactor, staffTwoFactorOn, requiredRoles } = require("../src/utils/staffTwoFactor");

test("administrators and superadmins need the emailed code by default; students and lecturers do not", () => {
  assert.equal(requiresTwoFactor({ role: "admin" }, {}), true);
  assert.equal(requiresTwoFactor({ role: "superadmin" }, {}), true);
  assert.equal(requiresTwoFactor({ role: "student" }, {}), false);
  assert.equal(requiresTwoFactor({ role: "lecturer" }, {}), false);
});

test("a person who switched it on themselves always needs it, whatever the setting", () => {
  assert.equal(requiresTwoFactor({ role: "student", twoFactorEnabled: true }, {}), true);
  assert.equal(requiresTwoFactor({ role: "student", twoFactorEnabled: true }, { STAFF_2FA: "off" }), true);
});

test("STAFF_2FA=off is the way back in: it removes the requirement for roles, in any spelling", () => {
  for (const v of ["off", "OFF", " false ", "0", "no"]) {
    assert.equal(staffTwoFactorOn({ STAFF_2FA: v }), false, v);
    assert.equal(requiresTwoFactor({ role: "admin" }, { STAFF_2FA: v }), false, v);
  }
  for (const v of [undefined, "on", "true", "1", "", "anything else"]) assert.equal(staffTwoFactorOn({ STAFF_2FA: v }), true, String(v));
});

test("the roles that must use it can be changed, and unknown roles are ignored", () => {
  assert.deepEqual(requiredRoles({}), ["admin", "superadmin"]);
  assert.deepEqual(requiredRoles({ STAFF_2FA_ROLES: "admin, Lecturer ,wizard" }), ["admin", "lecturer"]);
  assert.equal(requiresTwoFactor({ role: "lecturer" }, { STAFF_2FA_ROLES: "admin,superadmin,lecturer" }), true);
  assert.equal(requiresTwoFactor({ role: "superadmin" }, { STAFF_2FA_ROLES: "admin" }), false);
  assert.deepEqual(requiredRoles({ STAFF_2FA_ROLES: "  " }), ["admin", "superadmin"]);
});

test("no user, or a user with no role, never requires it by mistake", () => {
  assert.equal(requiresTwoFactor(null, {}), false);
  assert.equal(requiresTwoFactor(undefined, {}), false);
  assert.equal(requiresTwoFactor({}, {}), false);
  assert.equal(requiresTwoFactor({ role: null }, {}), false);
});
