"use strict";

// The AI assistant can be served by more than one company. Google (Gemini) is the default; OpenAI is the backup, and can be
// made the first choice with AI_PRIMARY=openai when speed matters more. A provider is used only if its key is set.
// With a backup ready we do not sit and retry a struggling provider: we move to the backup at once, which is faster for the
// student. The last provider still retries short-lived failures (see geminiChat.js). Keys never leave this file or appear
// in errors. Whenever a provider is added here, the Privacy Notice must name it (a test checks this).

const { chatWithRetry, ENDPOINT: GEMINI_ENDPOINT } = require("./geminiChat");

const OPENAI_ENDPOINT = "https://api.openai.com/v1/chat/completions";
const MAX_TOKENS = 2048;

const PROVIDERS = {
  gemini: {
    endpoint: GEMINI_ENDPOINT,
    key: (env) => env.GEMINI_API_KEY,
    body: (messages, env) => ({ model: String(env?.GEMINI_MODEL || "").trim() || "gemini-3.6-flash", messages, max_tokens: MAX_TOKENS, reasoning_effort: "low" }),
  },
  openai: {
    endpoint: OPENAI_ENDPOINT,
    key: (env) => env.OPENAI_API_KEY,
    // Newer OpenAI models reject max_tokens and any custom temperature, so only the current parameter names are sent.
    // OPENAI_MODEL can name another model without a code change; "chat-latest" is OpenAI's fast ChatGPT alias.
    body: (messages, env) => ({ model: String(env.OPENAI_MODEL || "").trim() || "chat-latest", messages, max_completion_tokens: MAX_TOKENS }),
  },
};

const clean = (value) => String(value || "").trim();

// Names of the providers that have a key, best first.
function configuredProviders(env = process.env) {
  const order = clean(env.AI_PRIMARY).toLowerCase() === "openai" ? ["openai", "gemini"] : ["gemini", "openai"];
  return order.filter((name) => clean(PROVIDERS[name].key(env)) !== "");
}

// Returns { ok:true, reply, provider, failures } or { ok:false, status, failures, notConfigured? }.
// `failures` lists what went wrong on the way: { provider, status, errText }. Never throws.
async function askAi({ messages, env = process.env, fetchImpl, sleep }) {
  const names = configuredProviders(env);
  if (names.length === 0) return { ok: false, status: 503, notConfigured: true, failures: [] };

  const failures = [];
  for (let i = 0; i < names.length; i += 1) {
    const name = names[i];
    const provider = PROVIDERS[name];
    const hasBackup = i < names.length - 1;
    const result = await chatWithRetry({
      key: clean(provider.key(env)),
      endpoint: provider.endpoint,
      body: provider.body(messages, env),
      delaysMs: hasBackup ? [] : [700, 1600],
      timeoutMs: hasBackup ? 20000 : 30000,
      ...(fetchImpl ? { fetchImpl } : {}),
      ...(sleep ? { sleep } : {}),
    });
    if (result.ok) {
      const reply = result.data?.choices?.[0]?.message?.content;
      if (typeof reply === "string" && reply.trim()) return { ok: true, reply, provider: name, failures };
      failures.push({ provider: name, status: 200, errText: "empty reply" });
    } else {
      failures.push({ provider: name, status: result.status, errText: result.errText });
    }
  }
  return { ok: false, status: failures[failures.length - 1].status, failures };
}

module.exports = { askAi, configuredProviders, OPENAI_ENDPOINT };
