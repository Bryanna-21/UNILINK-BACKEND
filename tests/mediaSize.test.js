"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { displaySize } = require("../src/utils/mediaSize");
const Post = require("../src/models/Post");

test("a normal landscape or portrait upload keeps its size", () => {
  assert.deepEqual(displaySize({ width: 1920, height: 1080 }), { width: 1920, height: 1080 });
  assert.deepEqual(displaySize({ width: 1080, height: 1920 }), { width: 1080, height: 1920 });
  assert.deepEqual(displaySize({ width: 1080, height: 1920, rotation: 0 }), { width: 1080, height: 1920 });
});

test("a phone's portrait clip (landscape frame, turned a quarter) is reported as portrait", () => {
  assert.deepEqual(displaySize({ width: 1920, height: 1080, rotation: 90 }), { width: 1080, height: 1920 });
  assert.deepEqual(displaySize({ width: 1920, height: 1080, rotation: 270 }), { width: 1080, height: 1920 });
  assert.deepEqual(displaySize({ width: 1920, height: 1080, rotation: -90 }), { width: 1080, height: 1920 });
});

test("a size that is already portrait is not swapped back, whoever applied the rotation", () => {
  assert.deepEqual(displaySize({ width: 1080, height: 1920, rotation: 90 }), { width: 1080, height: 1920 });
});

test("a half turn does not change the shape", () => {
  assert.deepEqual(displaySize({ width: 1920, height: 1080, rotation: 180 }), { width: 1920, height: 1080 });
});

test("missing or nonsense sizes are recorded as unknown, never as a wrong shape", () => {
  for (const bad of [undefined, null, {}, { width: 0, height: 10 }, { width: 10 }, { width: "x", height: 5 }, { width: -4, height: 5 }, { width: NaN, height: 5 }]) {
    assert.deepEqual(displaySize(bad), { width: null, height: null }, JSON.stringify(bad));
  }
});

test("a post's media can store the shape", () => {
  const media = Post.schema.path("media").schema;
  assert.ok(media.path("width"), "width");
  assert.ok(media.path("height"), "height");
  const post = new Post({ userId: "u", title: "t", content: "c", media: [{ url: "https://x/y.mp4", type: "video", publicId: "p", width: 1080, height: 1920 }] });
  assert.equal(post.media[0].width, 1080);
  assert.equal(post.media[0].height, 1920);
  const older = new Post({ userId: "u", title: "t", content: "c", media: [{ url: "https://x/y.mp4", type: "video", publicId: "p" }] });
  assert.equal(older.media[0].width, null, "older posts have no recorded shape");
});
