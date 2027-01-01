const test = require("node:test");
const assert = require("node:assert");
const twilio = require("twilio");
const { createStatusHandler } = require("../src/routes/twilioWebhook.routes");

process.env.TWILIO_AUTH_TOKEN = "test-token";
process.env.PUBLIC_API_URL = "https://api.example.com";

async function call(signature) {
  const saved = [];
  const body = { MessageSid: "SM1", MessageStatus: "delivered" };
  const handler = createStatusHandler({ EmergencyReport: { exists: async () => true, updateOne: async (q, u) => saved.push(u) } });
  let code;
  await handler({ body, get: () => signature(body) }, { status(c) { code = c; return this; }, end() {} });
  return { code, saved };
}

test("a signed receipt is recorded", async () => {
  const r = await call((b) => twilio.getExpectedTwilioSignature("test-token", "https://api.example.com/api/webhooks/twilio/sms-status", b));
  assert.equal(r.code, 204);
  assert.equal(r.saved[0].$set["notifiedContacts.$.deliveryStatus"], "delivered");
});

test("a forged receipt is refused", async () => {
  const r = await call(() => "forged");
  assert.equal(r.code, 403);
  assert.equal(r.saved.length, 0);
});
