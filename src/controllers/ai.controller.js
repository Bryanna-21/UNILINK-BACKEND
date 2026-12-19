const AiUsage = require("../models/AiUsage");
const { chatWithRetry } = require("../services/geminiChat");

// Daily cap per user. Chosen conservatively since this is a real,
// billed API - easy to raise later once real usage patterns are known.
// Not configurable via request body (that would let a client raise its
// own limit), only via this constant.
const DAILY_LIMIT = 30;

const SYSTEM_PROMPT =
  "You are UNILINK AI, a study assistant for university students in Kenya using the " +
  "UniLink platform. Help with summarizing academic material, explaining concepts, " +
  "generating quiz questions, making flashcards, planning assignments, and study " +
  "scheduling. Keep answers focused on academic/study help. If asked something " +
  "clearly unrelated to studying or the platform, politely redirect. Keep responses " +
  "concise and readable on a mobile screen - avoid long unbroken paragraphs.";

function todayKeyUTC() {
  return new Date().toISOString().slice(0, 10); // "YYYY-MM-DD"
}

exports.ask = async (req, res) => {
  try {
    const { message, history } = req.body;

    if (!message || !message.trim()) {
      return res.status(400).json({ status: "error", message: "message is required" });
    }

    if (!process.env.GEMINI_API_KEY) {
      // Fail clearly rather than silently - if this ever shows up in
      // production it means the env var wasn't set, not a transient error.
      console.error("✗ GEMINI_API_KEY is not set - cannot serve AI requests");
      return res.status(503).json({
        status: "error",
        message: "AI assistant is not configured on the server yet.",
      });
    }

    // Atomic upsert-and-increment avoids a read-then-write race where
    // two concurrent requests from the same user could both pass a
    // separate "check the count" step before either increments it.
    const dateKey = todayKeyUTC();
    const usage = await AiUsage.findOneAndUpdate(
      { userId: req.user.id, dateKey },
      { $inc: { count: 1 } },
      { upsert: true, new: true }
    );

    if (usage.count > DAILY_LIMIT) {
      return res.status(429).json({
        status: "error",
        message: `You've reached today's limit of ${DAILY_LIMIT} AI requests. Try again tomorrow.`,
      });
    }

    // history is optional: an array of { role: "user"|"assistant", content: string }
    // from the mobile client's own visible chat log. Capped and
    // sanitized here rather than trusted wholesale from the client.
    const trimmedHistory = Array.isArray(history)
      ? history
          .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
          .slice(-10)
          .map((m) => ({ role: m.role, content: m.content.slice(0, 2000) }))
      : [];

    const messages = [
      { role: "system", content: SYSTEM_PROMPT },
      ...trimmedHistory,
      { role: "user", content: message.trim().slice(0, 2000) },
    ];

    // Gemini's OpenAI-compatibility layer (Google's own documented endpoint) accepts the standard chat-completions
    // request and response shape. Short-lived failures Google calls temporary ("high demand") are retried quietly.
    const result = await chatWithRetry({
      key: process.env.GEMINI_API_KEY,
      body: { model: "gemini-3.6-flash", messages, max_tokens: 600, temperature: 0.5 },
    });

    // A request that fails on Google's side must not use up the student's daily allowance.
    const refund = () => AiUsage.updateOne({ userId: req.user.id, dateKey }, { $inc: { count: -1 } }).catch(() => {});

    if (!result.ok) {
      console.error("✗ Gemini request failed:", result.status, result.errText);
      await refund();
      return res.status(502).json({
        status: "error",
        userSafe: true,
        message: "The AI assistant is busy right now. Please try again in a moment.",
      });
    }

    const reply = result.data?.choices?.[0]?.message?.content;

    if (!reply) {
      await refund();
      return res.status(502).json({
        status: "error",
        userSafe: true,
        message: "The AI assistant returned an unexpected response. Please try again.",
      });
    }

    res.status(200).json({
      status: "success",
      data: { reply, remainingToday: Math.max(DAILY_LIMIT - usage.count, 0) },
    });
  } catch (error) {
    res.status(500).json({ status: "error", message: "Error contacting AI assistant: " + error.message });
  }
};
