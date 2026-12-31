"use strict";
// DRAFT. Not reviewed by a lawyer.
const s = (title, ...paragraphs) => ({ title, paragraphs });
module.exports = {
  version: "0.1", status: "draft", title: "UniLink Terms of Service",
  sections: [
    s("Who may use UniLink", "Students and staff of universities and colleges. You must be 18 or older, or have a parent or guardian's consent."),
    s("Your account", "Give accurate details, keep your password private and tell us if someone else uses your account."),
    s("Your content", "You keep ownership of what you post. You allow UniLink to store and show it to the people you share it with. Post only what you have the right to share."),
    s("Rules", "Follow the Community Standards. No harassment, impersonation, cheating, illegal content or attempts to break the service. We may remove content or suspend accounts, and you may appeal."),
    s("Emergencies", "UniLink is not an emergency service and alerts may fail or be delayed. In danger, call the emergency services directly."),
    s("Fees and refunds", "UniLink currently charges nothing and takes no payments, so there is nothing to refund. Deals in the marketplace are between users."),
    s("Cookies and storage", "UniLink uses no advertising or analytics cookies. It stores your sign-in session and settings on your device so the service works."),
    s("Service and liability", "UniLink is provided as is and may be interrupted. Nothing here removes rights you have under Kenyan law."),
    s("Leaving", "You can delete your account in Settings. The Privacy Notice explains what is erased and what stays."),
    s("Law", "These terms are governed by the law of Kenya."),
  ],
};
