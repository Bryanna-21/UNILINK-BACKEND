const test = require("node:test");
const assert = require("node:assert/strict");
const { buildConfig, flag, cleanVersion, cleanUrl } = require("../src/utils/config.rules");

test("defaults: onboarding and enrolment on, calls and documents off", () => {
  const c = buildConfig({});
  assert.deepEqual(c.features, { onboarding: true, unitEnrolment: true, calls: false, documents: false });
  assert.equal(c.limits.maxUnits, 15);
});

test("switches parse the usual spellings, case-insensitively", () => {
  for (const off of ["false", "FALSE", "0", "off", "no", " No "]) assert.equal(flag(off, true), false, off);
  for (const on of ["true", "1", "on", "yes", "anything"]) assert.equal(flag(on, false), true, on);
  assert.equal(flag(undefined, true), true);
  assert.equal(flag("", false), false, "empty falls back to the default");
});

test("env overrides reach the config, and nothing but flags and limits is exposed", () => {
  const c = buildConfig({ FEATURE_ONBOARDING: "false", FEATURE_CALLS: "true", SECRET: "x", JWT_SECRET: "y" });
  assert.equal(c.features.onboarding, false);
  assert.equal(c.features.calls, true);
  assert.deepEqual(Object.keys(c).sort(), ["app", "comingSoon", "features", "limits", "version"]);
  assert.ok(!JSON.stringify(c).includes("SECRET"));
});

test("app update settings: unset means no prompt, valid values pass through", () => {
  assert.deepEqual(buildConfig({}).app, { latestVersion: null, minVersion: null, downloadUrl: null, message: null });
  const c = buildConfig({
    APP_LATEST_VERSION: " 0.2.0 ",
    APP_MIN_VERSION: "0.1",
    APP_DOWNLOAD_URL: "https://example.com/unilink.apk",
    APP_UPDATE_MESSAGE: " New emergency features ",
  });
  assert.deepEqual(c.app, {
    latestVersion: "0.2.0",
    minVersion: "0.1",
    downloadUrl: "https://example.com/unilink.apk",
    message: "New emergency features",
  });
});

test("app update settings: malformed versions and non-https links are dropped", () => {
  for (const bad of ["v1.0", "1.0.0-beta", "latest", "1..2", ""]) assert.equal(cleanVersion(bad), null, bad);
  for (const bad of ["http://example.com/a.apk", "javascript:alert(1)", "intent://x", "example.com/a.apk", "https://a b"]) {
    assert.equal(cleanUrl(bad), null, bad);
  }
  assert.equal(buildConfig({ APP_DOWNLOAD_URL: "http://example.com/a.apk" }).app.downloadUrl, null);
});

test("app update message is capped", () => {
  assert.equal(buildConfig({ APP_UPDATE_MESSAGE: "x".repeat(500) }).app.message.length, 200);
});

// ── "Coming soon" ──
const { DEFAULT_COMING_SOON, cleanComingSoon } = require("../src/utils/config.rules");

test("coming soon: unset gives the default list, every item complete and with no invented dates", () => {
  const list = buildConfig({}).comingSoon;
  assert.equal(list.length, DEFAULT_COMING_SOON.length);
  for (const item of list) {
    assert.match(item.key, /^[a-z0-9-]{1,32}$/);
    assert.ok(item.title && item.description && item.icon);
    assert.equal(item.eta, null);
  }
  assert.equal(new Set(list.map((i) => i.key)).size, list.length);
});

test("coming soon: the setting replaces the list; [] hides it; a typo or a non-list falls back to the default", () => {
  const one = JSON.stringify([{ key: "calls", title: "Calls", description: "Soon.", icon: "call", eta: "Next term" }]);
  assert.deepEqual(buildConfig({ COMING_SOON_JSON: one }).comingSoon, [{ key: "calls", title: "Calls", description: "Soon.", icon: "call", eta: "Next term" }]);
  assert.deepEqual(buildConfig({ COMING_SOON_JSON: "[]" }).comingSoon, []);
  for (const bad of ["not json", "{\"a\":1}", "\"text\"", "null", "5"]) assert.equal(buildConfig({ COMING_SOON_JSON: bad }).comingSoon.length, DEFAULT_COMING_SOON.length, bad);
  assert.equal(buildConfig({ COMING_SOON_JSON: "   " }).comingSoon.length, DEFAULT_COMING_SOON.length);
});

test("coming soon: text is plain and capped, items without a title or a usable key are cleaned or dropped, and there are at most 12", () => {
  const long = "x".repeat(500);
  const out = cleanComingSoon([
    { title: "A\u0000B\nC", description: long, icon: "Bad Icon!", eta: long, key: "../x" },
    { title: "   " },
    { description: "no title" },
    "a string",
    null,
    [1],
    { key: "same", title: "One" },
    { key: "same", title: "Two" },
  ]);
  assert.equal(out.length, 2);
  assert.equal(out[0].title, "A B C");
  assert.equal(out[0].description.length, 200);
  assert.equal(out[0].eta.length, 30);
  assert.equal(out[0].icon, "sparkles");
  assert.match(out[0].key, /^[a-z0-9-]+$/);
  assert.equal(out[1].key, "same");
  assert.equal(cleanComingSoon(Array.from({ length: 40 }, (_, i) => ({ key: "k" + i, title: "T" + i }))).length, 12);
  assert.deepEqual(cleanComingSoon("nope"), []);
});

test("coming soon: markup is kept as harmless text, never interpreted by the server", () => {
  const [item] = cleanComingSoon([{ title: "<img src=x onerror=alert(1)>", description: "<script>x</script>" }]);
  assert.equal(item.title, "<img src=x onerror=alert(1)>");
  assert.ok(JSON.stringify(buildConfig({ COMING_SOON_JSON: JSON.stringify([{ title: "t" }]) })).includes("comingSoon"));
});
