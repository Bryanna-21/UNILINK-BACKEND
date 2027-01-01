"use strict";
const router = require("express").Router();
const twilio = require("twilio");

const FINAL = ["delivered", "undelivered", "failed"];

// Twilio calls this as a text moves from sent to delivered. Only requests signed with our token count.
function createStatusHandler({ EmergencyReport, alert = () => {}, wait = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  return async (req, res) => {
    const token = process.env.TWILIO_AUTH_TOKEN;
    const base = process.env.PUBLIC_API_URL || process.env.RENDER_EXTERNAL_URL || "";
    const url = `${base.replace(/\/$/, "")}/api/webhooks/twilio/sms-status`;
    if (!token || !twilio.validateRequest(token, req.get("x-twilio-signature") || "", url, req.body || {})) {
      return res.status(403).end();
    }
    res.status(204).end();
    const { MessageSid: sid, MessageStatus: status, ErrorCode: code } = req.body;
    if (typeof sid !== "string" || typeof status !== "string") return;
    try {
      // A receipt can beat the save of the report, so look a few times.
      for (let attempt = 0; attempt < 4; attempt += 1) {
        if (await EmergencyReport.exists({ "notifiedContacts.sid": sid })) {
          await EmergencyReport.updateOne(
            { notifiedContacts: { $elemMatch: { sid, deliveryStatus: { $nin: FINAL } } } },
            { $set: { "notifiedContacts.$.deliveryStatus": status, ...(code ? { "notifiedContacts.$.errorCode": String(code) } : {}) } }
          );
          if (status === "failed" || status === "undelivered") alert();
          return;
        }
        await wait(3000);
      }
    } catch (error) {
      console.error("SMS receipt could not be saved:", error.message);
    }
  };
}

router.post("/sms-status", (req, res) => createStatusHandler({
  EmergencyReport: require("../models/EmergencyReport"),
  alert: () => require("../middleware/notifyAdmins.middleware")({
    type: "emergency_text_failed",
    title: "An SOS text was not delivered",
    message: "A trusted contact did not receive an SOS text. Check the report and follow up.",
    link: "/reports",
  }),
})(req, res));

module.exports = router;
module.exports.createStatusHandler = createStatusHandler;
