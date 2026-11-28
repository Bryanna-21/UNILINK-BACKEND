"use strict";

// Second-factor sign-in (a code emailed after the password) for the accounts that can do the most damage.
//
// Nothing in the app lets a person switch two-factor on for themselves yet, so before this every account signed in with a
// password alone, including administrators who can close other people's accounts. Now administrators and superadmins always
// need the emailed code. Settings (all optional):
//   STAFF_2FA=off            turns the requirement off (the way back in if email delivery ever fails)
//   STAFF_2FA_ROLES=a,b,c    which roles are required to use it (default: admin,superadmin)
const OFF = new Set(["off", "false", "0", "no"]);
const ROLES = ["student", "lecturer", "admin", "superadmin"];

function staffTwoFactorOn(env = process.env) {
  return !OFF.has(String(env.STAFF_2FA === undefined ? "on" : env.STAFF_2FA).trim().toLowerCase());
}

function requiredRoles(env = process.env) {
  const raw = env.STAFF_2FA_ROLES === undefined || String(env.STAFF_2FA_ROLES).trim() === "" ? "admin,superadmin" : String(env.STAFF_2FA_ROLES);
  return raw.split(",").map((r) => r.trim().toLowerCase()).filter((r) => ROLES.includes(r));
}

// True when this person must give the emailed code after the password: they switched it on themselves, or their role requires it.
function requiresTwoFactor(user, env = process.env) {
  if (!user) return false;
  if (user.twoFactorEnabled === true) return true;
  return staffTwoFactorOn(env) && requiredRoles(env).includes(String(user.role || "").toLowerCase());
}

module.exports = { requiresTwoFactor, staffTwoFactorOn, requiredRoles };
