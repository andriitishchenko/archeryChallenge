import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, socket, tick, series } from "./helpers.js";
import { validArrow, sanitizeFilters } from "../src/validation.js";

test("preview validation rejects booleans, invalid scores and indices, and oversized snapshots", () => {
  for (const msg of [
    { match_id: "m", arrow_index: 360, value: 8 },
    { match_id: "m", arrow_index: 0, value: 11 },
    { match_id: "m", arrow_index: true, value: 8 },
    { match_id: "m", arrow_index: 0, value: true },
    { match_id: "m", arrows: Array(361).fill(8) },
    { match_id: "../bad", arrows: [8] },
  ])
    assert.equal(validArrow(msg), false);
  assert.equal(
    validArrow({ match_id: "m", arrows: [8, null], value: null }),
    true,
  );
  assert.equal(
    validArrow({ match_id: "m", arrow_index: 0, value: null }),
    true,
  );
  assert.deepEqual(sanitizeFilters({ skill: ["Beginner"] }), {
    skill: ["Beginner"],
  });
  assert.equal(sanitizeFilters({ skill: "Beginner" }), null);
  assert.equal(sanitizeFilters({ bow: ["admin"] }), null);
});

test("live arrows route only to opponent, recover without registry, and accept snapshot clears", async (t) => {
  const f = await fixture(t),
    m = await f.match(),
    outsider = await f.guest();
  const first = await socket(f, m.first),
    second = await socket(f, m.second),
    third = await socket(f, outsider);
  third.send({ type: "arrow", match_id: m.id, arrow_index: 0, value: 10 });
  await tick();
  assert.equal(
    second.messages.some((e) => e.type === "opp_arrow"),
    false,
  );
  first.send({
    type: "arrow",
    match_id: m.id,
    arrow_index: 0,
    value: 8,
    arrows: [8, null, null],
  });
  assert.deepEqual((await second.next("opp_arrow")).arrows, [8, null, null]);
  first.send({
    type: "arrow",
    match_id: m.id,
    arrow_index: 0,
    value: null,
    arrows: [null, null, null],
  });
  assert.equal((await second.next("opp_arrow")).value, null);
  first.ws.send("{");
  first.ws.send("[]");
  first.send({ type: "unknown" });
  first.send({ type: "arrow", match_id: m.id, arrow_index: 360, value: 8 });
  first.send({ type: "ping" });
  await first.next("pong");
  first.close();
  await second.next("opponent_disconnected");
  second.close();
  third.close();
});

test("offline notifications are bounded and delivered on reconnect", async (t) => {
  const f = await fixture(t),
    u = await f.guest();
  for (let i = 0; i < 70; i++)
    f.realtime.notify(u.user_id, { type: "test_notice", i });
  assert.equal(f.realtime.pending.get(u.user_id).length, 50);
  const ws = await socket(f, u);
  assert.equal((await ws.next("test_notice")).i, 0);
  assert.equal(ws.messages.filter((e) => e.type === "test_notice").length, 49);
  assert.equal(f.realtime.pending.has(u.user_id), false);
  ws.close();
});

test("replacing a socket keeps the current session and matchmaking queue", async (t) => {
  const f = await fixture(t),
    u = await f.guest();
  const old = await socket(f, u),
    current = await socket(f, u);
  await tick();
  current.send({ type: "ping" });
  await current.next("pong");
  assert.equal(f.realtime.sockets.size, 1);
  assert.equal(old.ws.readyState, 3);
  current.close();
});

test("matchmaking ignores forged profiles, rejects malformed filters, and cancels fallback", async (t) => {
  const f = await fixture(t),
    u = await f.guest("Persisted", { bow_type: "Compound" }),
    ws = await socket(f, u);
  ws.send({ type: "mm_find", filters: { skill: "admin" } });
  await ws.next("mm_error");
  ws.send({
    type: "mm_find",
    filters: {},
    profile: { name: "Forged", bow_type: "Recurve" },
  });
  await ws.next("mm_status");
  assert.equal(f.realtime.queue.get(u.user_id).profile.name, "Persisted");
  ws.send({ type: "mm_cancel" });
  await ws.next("mm_cancelled");
  assert.equal(f.realtime.timers.size, 0);
  ws.send({ type: "mm_find", filters: {} });
  await ws.next("mm_status");
  ws.send({ type: "mm_find", filters: {} });
  await ws.next("mm_status");
  assert.equal(f.realtime.timers.size, 1);
  const fallback = await ws.next("mm_matched");
  assert.equal(fallback.is_bot, true);
  assert.equal(fallback.opponent.bow_type, "Compound");
  assert.equal(
    Number((await f.db.get("SELECT COUNT(*) AS n FROM matches")).n),
    0,
  );
  assert.equal(f.realtime.queue.size, 0);
  ws.close();
});

test("matchmaking requires persisted profile", async (t) => {
  const f = await fixture(t),
    u = await f.request("/api/guest", { method: "POST" }),
    ws = await socket(f, u);
  ws.send({ type: "mm_find", profile: { name: "Forged" }, filters: {} });
  await ws.next("mm_error");
  assert.equal(f.realtime.queue.size, 0);
  ws.close();
});

for (const [bowA, bowB, scoring, count] of [
  ["Recurve", "Recurve", "sets", null],
  ["Compound", "Compound", "total", 15],
  ["Barebow", "Barebow", "total", 18],
  ["Recurve", "Compound", "total", 18],
])
  test(`human matchmaking persists shared ${bowA}/${bowB} rules`, async (t) => {
    const f = await fixture(t),
      u = await f.guest("First", { bow_type: bowA }),
      v = await f.guest("Second", { bow_type: bowB }),
      a = await socket(f, u),
      b = await socket(f, v);
    a.send({ type: "mm_find", filters: {} });
    await a.next("mm_status");
    b.send({ type: "mm_find", filters: {} });
    const [one, two] = await Promise.all([
      a.next("mm_matched"),
      b.next("mm_matched"),
    ]);
    assert.equal(one.match_id, two.match_id);
    assert.equal(one.is_bot, false);
    assert.equal(one.scoring, scoring);
    assert.equal(one.arrow_count, count);
    assert.equal(
      (await f.request(`/api/matches/${one.match_id}/status`, { user: u }))
        .status,
      "active",
    );
    assert.equal(
      (await f.request("/api/matches/mine/active", { user: v })).length,
      1,
    );
    a.send({
      type: "arrow",
      match_id: one.match_id,
      arrow_index: 0,
      value: 10,
    });
    await b.next("opp_arrow");
    assert.equal(f.realtime.timers.size, 0);
    a.close();
    b.close();
  });

test("matchmaking filters must accept each other", async (t) => {
  const f = await fixture(t),
    u = await f.guest("Master", { skill_level: "Master" }),
    v = await f.guest("Beginner", { skill_level: "Beginner" }),
    a = await socket(f, u),
    b = await socket(f, v);
  a.send({ type: "mm_find", filters: { skill: ["Master"] } });
  await a.next("mm_status");
  b.send({ type: "mm_find", filters: {} });
  await b.next("mm_status");
  assert.equal(f.realtime.queue.size, 2);
  a.send({ type: "mm_cancel" });
  b.send({ type: "mm_cancel" });
  await a.next("mm_cancelled");
  await b.next("mm_cancelled");
  a.close();
  b.close();
});

test("a search from a replaced socket cannot restore a stale queue entry", async (t) => {
  const f = await fixture(t),
    u = await f.guest(),
    old = await socket(f, u);
  const transaction = f.db.transaction;
  let release,
    observed,
    delayNext = true;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const started = new Promise((resolve) => {
    observed = resolve;
  });
  f.db.transaction = (fn) => {
    if (delayNext) {
      delayNext = false;
      observed();
      return gate.then(() => transaction(fn));
    }
    return transaction(fn);
  };
  old.send({ type: "mm_find", filters: {} });
  await started;
  const current = await socket(f, u);
  release();
  await tick();
  assert.equal(f.realtime.queue.size, 0);
  assert.equal(f.realtime.timers.size, 0);
  f.db.transaction = transaction;
  current.close();
});

test("country matchmaking filter is applied in both directions", async (t) => {
  const f = await fixture(t, { BOT_WAIT_SECONDS: "5" }),
    u = await f.guest("Portugal", { country: "Portugal" }),
    v = await f.guest("Spain", { country: "Spain" }),
    a = await socket(f, u),
    b = await socket(f, v);
  a.send({ type: "mm_find", filters: { country: "Portugal" } });
  await a.next("mm_status");
  b.send({ type: "mm_find", filters: {} });
  await b.next("mm_status");
  assert.equal(f.realtime.queue.size, 2);
  a.close();
  b.close();
});

test("inbound message backlog is bounded while an earlier message is pending", async (t) => {
  const f = await fixture(t),
    u = await f.guest(),
    s = await socket(f, u);
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const original = f.realtime.message.bind(f.realtime);
  f.realtime.message = async (...args) => {
    await gate;
    return original(...args);
  };
  const closed = new Promise((resolve) => s.ws.once("close", resolve));
  for (let i = 0; i < 120; i++) s.send({ type: "ping" });
  try {
    assert.equal(await closed, 1008);
  } finally {
    release();
  }
});
