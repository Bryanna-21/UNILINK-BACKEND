"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { parseFeedback, parseContext, referenceCode, parseStatusUpdate, parseListQuery, MAX_MESSAGE, MIN_MESSAGE } = require("../src/utils/feedback.rules");

const ok = (over = {}) => ({ category: "bug", message: "The feed freezes when I open a video.", ...over });

test("a good report is accepted and cleaned", () => {
  const r = parseFeedback(ok({ category: " BUG ", message: "  It freezes\r\nwhen I scroll.  ", context: { platform: "Android", appVersion: "0.2.0", screen: "campus/feed", userAgent: "Pixel 7" } }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.value, { category: "bug", message: "It freezes\nwhen I scroll.", context: { platform: "android", appVersion: "0.2.0", screen: "campus/feed", userAgent: "Pixel 7" } });
});

test("category: only bug, idea or other", () => {
  for (const category of ["idea", "other", "bug"]) assert.equal(parseFeedback(ok({ category })).ok, true, category);
  for (const category of ["", "feature", undefined, null, 5, { $ne: null }, ["bug"]]) assert.equal(parseFeedback(ok({ category })).ok, false, String(JSON.stringify(category)));
});

test("message: 10 to 2000 characters of text; length is counted after trimming", () => {
  assert.equal(parseFeedback(ok({ message: "123456789" })).ok, false);
  assert.equal(parseFeedback(ok({ message: "1234567890" })).ok, true);
  assert.equal(parseFeedback(ok({ message: "   short   " })).ok, false);
  assert.equal(parseFeedback(ok({ message: "x".repeat(MAX_MESSAGE) })).ok, true);
  assert.equal(parseFeedback(ok({ message: "x".repeat(MAX_MESSAGE + 1) })).ok, false);
  for (const message of [undefined, null, 12345678901, ["long enough text"], { $ne: "x" }, { a: "long enough text" }]) assert.equal(parseFeedback(ok({ message })).ok, false);
  assert.ok(MIN_MESSAGE === 10);
});

test("a body that is not an object is refused", () => {
  for (const body of [undefined, null, "text", 5, [], [ok()]]) assert.equal(parseFeedback(body).ok, false);
});

test("HTML is kept as plain text: not removed, not escaped, not executed (clients show it as text)", () => {
  const html = "<img src=x onerror=alert(1)> and <script>steal()</script> please fix";
  const r = parseFeedback(ok({ message: html }));
  assert.equal(r.ok, true);
  assert.equal(r.value.message, html);
  assert.equal(JSON.parse(JSON.stringify({ m: r.value.message })).m, html, "it survives JSON exactly as typed");
});

test("control characters are removed but line breaks stay", () => {
  const r = parseFeedback(ok({ message: "line one\u0000\u0007\nline two\u202Ehere\u0085" }));
  assert.equal(r.value.message.includes("\u0000"), false);
  assert.equal(r.value.message.includes("\u0007"), false);
  assert.ok(r.value.message.includes("\n"));
});

test("context: only what the app adds is kept; unknown keys and odd values are dropped", () => {
  assert.deepEqual(parseContext({ platform: "ios", appVersion: "1.2.3-beta", screen: "settings/report-problem", userAgent: "UniLink/1.2.3", password: "x", token: "y", $ne: 1 }), {
    platform: "ios", appVersion: "1.2.3-beta", screen: "settings/report-problem", userAgent: "UniLink/1.2.3",
  });
  assert.deepEqual(parseContext({ platform: "symbian", appVersion: "<b>1</b>", screen: "x".repeat(200), userAgent: 5 }), { platform: "", appVersion: "", screen: "", userAgent: "" });
  for (const raw of [undefined, null, "x", 5, []]) assert.deepEqual(parseContext(raw), { platform: "", appVersion: "", screen: "", userAgent: "" });
  assert.equal(parseContext({ userAgent: "a".repeat(500) }).userAgent.length, 200);
  assert.deepEqual(Object.keys(parseFeedback(ok({ extra: "x", userId: "someone-else", status: "closed", universityId: "u" })).value).sort(), ["category", "context", "message"], "nothing else a client sends is kept");
});

test("reference codes are readable, well-formed and different each time", () => {
  const codes = new Set(Array.from({ length: 500 }, () => referenceCode()));
  assert.equal(codes.size, 500);
  for (const c of codes) assert.match(c, /^FB-[23456789A-HJ-NP-Z]{8}$/);
  assert.equal(referenceCode(() => Buffer.from([0, 1, 2, 3, 4, 5, 6, 7])), "FB-23456789");
});

test("status update: new, seen or closed, any case; nothing else", () => {
  assert.deepEqual(parseStatusUpdate({ status: " Closed " }), { ok: true, status: "closed" });
  for (const body of [undefined, null, {}, { status: "done" }, { status: ["new"] }, { status: { $ne: 1 } }, "closed"]) assert.equal(parseStatusUpdate(body).ok, false);
});

test("list query: status defaults to all, page and limit are clamped, a bad status is refused", () => {
  assert.deepEqual(parseListQuery({}), { ok: true, status: "all", page: 1, limit: 25 });
  assert.deepEqual(parseListQuery({ status: "NEW", page: "3", limit: "10" }), { ok: true, status: "new", page: 3, limit: 10 });
  assert.equal(parseListQuery({ limit: "9999" }).limit, 50);
  assert.equal(parseListQuery({ limit: "-4", page: "0" }).limit, 1);
  assert.equal(parseListQuery({ page: "0" }).page, 1);
  assert.equal(parseListQuery({ page: "abc", limit: "abc" }).limit, 25);
  for (const status of ["open", ["new", "seen"], { $ne: "x" }]) assert.equal(parseListQuery({ status }).ok, false);
  assert.equal(parseListQuery(undefined).ok, true);
});
