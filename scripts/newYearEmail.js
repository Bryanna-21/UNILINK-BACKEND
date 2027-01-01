"use strict";
// Preview:  node scripts/newYearEmail.js
// Test one: node scripts/newYearEmail.js --send --only you@example.com
// Send:     node scripts/newYearEmail.js --send
require("dotenv").config();
const mongoose = require("mongoose");
const SibApiV3Sdk = require("sib-api-v3-sdk");
const User = require("../src/models/User");
const { sign } = require("../src/utils/unsubscribe");

const API = process.env.PUBLIC_API_URL; // e.g. https://your-backend.onrender.com
const WEB = "https://unilink-frontend.bryannamanu.workers.dev";

async function main() {
  const send = process.argv.includes("--send");
  const i = process.argv.indexOf("--only");
  const only = i > -1 ? process.argv[i + 1] : null;
  for (const k of ["MONGO_URI", "JWT_SECRET", "BREVO_API_KEY", "BREVO_SENDER_EMAIL", "PUBLIC_API_URL"]) {
    if (!process.env[k]) throw new Error(`Missing ${k} in .env`);
  }
  SibApiV3Sdk.ApiClient.instance.authentications["api-key"].apiKey = process.env.BREVO_API_KEY;
  const mail = new SibApiV3Sdk.TransactionalEmailsApi();
  await mongoose.connect(process.env.MONGO_URI);
  const filter = { status: "active", isVerified: true, deletedAt: null, removedAt: null, emailOptOut: { $ne: true } };
  if (only) filter.email = only;
  else filter.newYearEmailAt = null;
  const users = await User.find(filter).select("name email").lean();
  console.log(`${users.length} people would receive this.`);
  let sent = 0;
  for (const u of send ? users : []) {
    const stop = `${API.replace(/\/$/, "")}/api/share/unsubscribe?u=${u._id}&t=${sign(String(u._id))}`;
    try {
      await mail.sendTransacEmail({
        sender: { name: "UniLink", email: process.env.BREVO_SENDER_EMAIL },
        to: [{ email: u.email }],
        subject: "Happy New Year! Bring your people to UniLink",
        textContent: `Hello ${String(u.name || "there").split(" ")[0]},\n\nHappy New Year from UniLink. We wish you a year of good health, good grades and good company.\n\nHelp us start it well:\n\n1. Add a post. Share your notes, a question or a campus update.\n2. Invite your friends. Send them the link below.\n3. Invite your lecturers. Once they have signed up, an admin can give them lecturer access.\n\nJoin or sign in: ${WEB}\n\nSee you on UniLink,\nThe UniLink team\n\nTo stop these news emails: ${stop}\n`,
      });
      if (!only) await User.updateOne({ _id: u._id }, { $set: { newYearEmailAt: new Date() } });
      sent += 1;
    } catch (e) {
      console.error(`Stopped after ${sent} (mail service status ${e.status || "unknown"}). Run again to continue.`);
      process.exitCode = 1;
      break;
    }
  }
  console.log(send ? `Sent ${sent}.` : "Preview only. Nothing was sent.");
  await mongoose.disconnect();
}
main().catch((e) => { console.error(String(e.message).replace(/[^\s"]+@[^\s"]+/g, "[hidden]")); process.exit(1); });
