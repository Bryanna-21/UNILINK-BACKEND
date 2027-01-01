// Real Twilio integration, correct and ready, but inert until real
// credentials are set. Same pattern as config/cloudinary.js — a
// third-party service this backend depends on for one real feature,
// gated entirely behind env vars that don't ship with a working
// default (unlike JWT_SECRET, which has a documented insecure
// fallback for dev — there is no meaningful fallback for "send a
// real SMS").
//
// Without TWILIO_ACCOUNT_SID/TWILIO_AUTH_TOKEN/TWILIO_PHONE_NUMBER
// set, sendSOSAlert below returns { status: "not_configured" } for
// every contact rather than throwing — an SOS report must always
// succeed even if SMS can't be sent, same rationale as
// notifyAdmins.middleware.js swallowing its own failures.

let twilioClient = null;

function getTwilioClient() {
  if (twilioClient) return twilioClient;
  const { TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN } = process.env;
  if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN) return null;
  // Lazy require: the twilio package is a new dependency added for
  // this feature specifically — requiring it at module load time
  // would crash the whole server on boot for anyone running this
  // backend without it installed yet (e.g. before `npm install`
  // has been re-run after this change lands).
  const twilio = require("twilio");
  twilioClient = twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);
  return twilioClient;
}

// Sends one SMS per contact, sequentially, and returns a per-contact
// status array rather than throwing on the first failure — one
// contact having an invalid/malformed number should never prevent
// the rest from being notified.
async function sendSOSAlert({ contacts, studentName, location }) {
  const client = getTwilioClient();
  const fromNumber = process.env.TWILIO_PHONE_NUMBER;

  if (!client || !fromNumber) {
    return contacts.map((c) => ({ name: c.name, phone: c.phone, smsStatus: "not_configured" }));
  }

  const body = `UniLink SOS Alert: ${studentName} has triggered an emergency alert${location ? ` near ${location}` : ""}. Please check on them immediately.`;

  // Render sets RENDER_EXTERNAL_URL itself. Without a public address, no delivery receipts.
  const base = process.env.PUBLIC_API_URL || process.env.RENDER_EXTERNAL_URL;
  const receipts = base ? { statusCallback: `${base.replace(/\/$/, "")}/api/webhooks/twilio/sms-status` } : {};

  const results = [];
  for (const contact of contacts) {
    try {
      const sent = await client.messages.create({ body, from: fromNumber, to: contact.phone, ...receipts });
      results.push({ name: contact.name, phone: contact.phone, smsStatus: "sent", sid: sent?.sid });
    } catch (error) {
      console.error(`✗ Failed to SMS trusted contact ending ${String(contact.phone).slice(-3)}: Twilio code ${error.code || "none"}: ${String(error.message).replace(/\+?\d{7,}/g, "[number]")}`);
      results.push({ name: contact.name, phone: contact.phone, smsStatus: "failed", errorCode: error.code ? String(error.code) : undefined });
    }
  }
  return results;
}

module.exports = { sendSOSAlert };
