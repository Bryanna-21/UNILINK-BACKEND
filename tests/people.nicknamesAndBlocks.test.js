"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createPeopleCore } = require("../src/services/people.core");

const makeRepo = ({ users = [], blocks = [] } = {}) => {
  const db = new Map(users.map((u) => [String(u._id), u]));
  const nick = new Map(); // "owner|target" -> nickname
  return {
    nick,
    async userById(id) { return db.get(String(id)) || null; },
    async blockRows(me, others) {
      return blocks.filter((b) => (b.blockerId === me && others.includes(b.blockedId)) || (b.blockedId === me && others.includes(b.blockerId)));
    },
    async nicknamesFor(owner, targets) {
      return targets.filter((t) => nick.has(`${owner}|${t}`)).map((t) => ({ targetId: t, nickname: nick.get(`${owner}|${t}`) }));
    },
    async saveNickname(owner, target, name) { nick.set(`${owner}|${target}`, name); },
    async removeNickname(owner, target) { nick.delete(`${owner}|${target}`); },
  };
};
const core = (repo, extra = {}) => createPeopleCore({ repo, ...extra });
const U = (id, extra = {}) => ({ _id: id, name: `User ${id}`, role: "student", ...extra });

// ---------- block state ----------
test("block state keeps apart the people I blocked and the people who blocked me", async () => {
  const repo = makeRepo({ blocks: [{ blockerId: "me", blockedId: "a" }, { blockerId: "b", blockedId: "me" }, { blockerId: "x", blockedId: "y" }] });
  const { byMe, byThem } = await core(repo).blockState("me", ["a", "b", "c", "y"]);
  assert.deepEqual([...byMe], ["a"]);
  assert.deepEqual([...byThem], ["b"]);
});

test("block state with nobody to check does not touch the database", async () => {
  let called = false;
  const repo = { ...makeRepo(), async blockRows() { called = true; return []; } };
  const { byMe, byThem } = await core(repo).blockState("me", []);
  assert.equal(byMe.size + byThem.size, 0);
  assert.equal(called, false);
});

// ---------- nicknames ----------
test("a nickname is saved for me and read back as a map", async () => {
  const repo = makeRepo({ users: [U("a"), U("b")] });
  const c = core(repo);
  assert.deepEqual((await c.setNickname("me", "a", "  Mum  ")).data, { nickname: "Mum" });
  const map = await c.nicknamesFor("me", ["a", "b"]);
  assert.equal(map.get("a"), "Mum");
  assert.equal(map.has("b"), false);
});

test("nicknames are private: someone else does not see mine", async () => {
  const repo = makeRepo({ users: [U("a")] });
  const c = core(repo);
  await c.setNickname("me", "a", "Boss");
  assert.equal((await c.nicknamesFor("someone-else", ["a"])).size, 0);
});

test("an empty nickname removes it", async () => {
  const repo = makeRepo({ users: [U("a")] });
  const c = core(repo);
  await c.setNickname("me", "a", "Boss");
  const result = await c.setNickname("me", "a", "   ");
  assert.deepEqual(result.data, { nickname: null });
  assert.equal((await c.nicknamesFor("me", ["a"])).size, 0);
  assert.equal((await c.setNickname("me", "a", null)).ok, true);
});

test("nicknames are cleaned: control characters and runs of spaces go", async () => {
  const repo = makeRepo({ users: [U("a")] });
  const result = await core(repo).setNickname("me", "a", "Big\u0000 \t\n  Boss\u0007");
  assert.equal(result.data.nickname, "Big Boss");
});

test("a nickname is at most 40 characters", async () => {
  const repo = makeRepo({ users: [U("a")] });
  const c = core(repo);
  assert.equal((await c.setNickname("me", "a", "x".repeat(40))).ok, true);
  const long = await c.setNickname("me", "a", "x".repeat(41));
  assert.deepEqual([long.ok, long.status], [false, 400]);
});

test("you cannot nickname yourself, a missing person or a deleted one", async () => {
  const repo = makeRepo({ users: [U("a"), U("gone", { deletedAt: new Date() })] });
  const c = core(repo);
  assert.equal((await c.setNickname("a", "a", "me")).status, 400);
  assert.equal((await c.setNickname("me", "nobody", "x")).status, 404);
  assert.equal((await c.setNickname("me", "gone", "x")).status, 404);
});

test("setting nicknames is rate limited per person", async () => {
  const repo = makeRepo({ users: [U("a")] });
  const c = core(repo, { config: { nicknamePerMinute: 3 } });
  for (let i = 0; i < 3; i += 1) assert.equal((await c.setNickname("me", "a", `n${i}`)).ok, true);
  assert.equal((await c.setNickname("me", "a", "n4")).status, 429);
  assert.equal((await c.setNickname("someone-else", "a", "n")).ok, true, "another person is not affected");
});
