"use strict";

// One call to Gemini's chat endpoint that quietly retries the short-lived failures Google itself says are temporary
// ("high demand", rate spikes, brief outages) before giving up. Network and sleeping are injected so it is tested without
// the internet. Returns { ok:true, data } or { ok:false, status, errText }; it never throws.

const ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";
const RETRYABLE = new Set([429, 500, 502, 503, 504]);

async function chatWithRetry({
  key,
  body,
  fetchImpl = (...a) => fetch(...a),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  delaysMs = [700, 1600], // pauses before the 2nd and 3rd attempts
  timeoutMs = 20000,
  endpoint = ENDPOINT,
}) {
  let last = { ok: false, status: 0, errText: "no attempt made" };
  for (let attempt = 0; attempt <= delaysMs.length; attempt += 1) {
    if (attempt > 0) await sleep(delaysMs[attempt - 1]);
    try {
      const res = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        return { ok: true, data };
      }
      const errText = await res.text().catch(() => "");
      last = { ok: false, status: res.status, errText };
      if (!RETRYABLE.has(res.status)) return last; // e.g. a bad key will not fix itself
    } catch (error) {
      last = { ok: false, status: 0, errText: String((error && error.message) || error) };
    }
  }
  return last;
}

module.exports = { chatWithRetry, ENDPOINT, RETRYABLE };
