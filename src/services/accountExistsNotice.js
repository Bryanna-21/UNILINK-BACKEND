"use strict";

// "Registration never reveals whether an email is taken": when someone registers an address that already has an account,
// the website and the app get exactly the same answer as for a new account. The real information goes by email, to the
// address's owner, who is the only person entitled to it. `send(toEmail, subject, body)` is injected (the real one is
// sendNoticeEmail in utils/otp.util.js). Best effort: a failure is logged and never reaches the caller, and one address
// is written to at most once an hour, so the form cannot be used to flood somebody's inbox.

const ONE_HOUR = 60 * 60 * 1000;
const lastSent = new Map();

function sweep(now) {
  for (const [email, at] of lastSent) if (now - at > ONE_HOUR) lastSent.delete(email);
}

function copyFor(user) {
  const first = user && user.name ? ` ${String(user.name).split(" ")[0]}` : "";
  if (user && user.isVerified) {
    return {
      subject: "Someone tried to register with your UniLink email",
      body:
        `Hello${first},\n\n` +
        `Someone just tried to create a UniLink account with this email address. You already have an account, so nothing was created and nothing changed.\n\n` +
        `If it was you, sign in with your email and password, or choose "Forgot password" on the sign-in screen if you cannot remember it.\n` +
        `If it was not you, you can ignore this message: your account is safe.`,
    };
  }
  return {
    subject: "Finish setting up your UniLink account",
    body:
      `Hello${first},\n\n` +
      `You started creating a UniLink account with this email address but did not finish verifying it.\n\n` +
      `Sign in with your email and password and we will send you a new code. If it was not you, you can ignore this message.`,
  };
}

async function notifyAccountExists({ user, send, log = console, now = Date.now(), cache = lastSent }) {
  if (!user || !user.email || typeof send !== "function") return false;
  const key = String(user.email).toLowerCase();
  sweep(now);
  if (cache.has(key) && now - cache.get(key) < ONE_HOUR) return false;
  cache.set(key, now);
  const { subject, body } = copyFor(user);
  try {
    await send(user.email, subject, body);
    return true;
  } catch (err) {
    log.error(`[security] could not send the account-exists notice: ${err && err.message}`);
    return false;
  }
}

module.exports = { notifyAccountExists, copyFor, ONE_HOUR };
