import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, series } from "./helpers.js";
import { Domain } from "../src/domain.js";
import { roundEven } from "../src/stats.js";

test("empty stats are zero and achievements are unearned", async (t) => {
  const f = await fixture(t),
    u = await f.guest();
  assert.deepEqual(await f.request("/api/ranking/me", { user: u }), {
    rank: 0,
    rating: 0,
    wins: 0,
    matches_played: 0,
    avg_score: 0,
    win_streak: 0,
  });
  assert.deepEqual(await f.request("/api/history", { user: u }), []);
  assert.deepEqual(await f.request("/api/ranking"), []);
  assert.equal(
    (await f.request("/api/achievements", { user: u })).filter((a) => a.earned)
      .length,
    0,
  );
});

test("rating awards participation, results, capped streak, score quality, and uses bow filters", async (t) => {
  const f = await fixture(t),
    m = await f.match();
  await f.request(`/api/matches/${m.id}/score`, {
    method: "POST",
    user: m.first,
    body: series(10, 10, 10),
  });
  await f.request(`/api/matches/${m.id}/score`, {
    method: "POST",
    user: m.second,
    body: series(6, 6, 6),
  });
  const ranking = await f.request("/api/ranking");
  assert.equal(ranking[0].user_id, m.first.user_id);
  assert.equal(ranking[0].rating, 145);
  assert.equal(ranking[1].rating, 25);
  const summary = await f.request("/api/ranking/me", { user: m.first });
  assert.equal(summary.wins, 1);
  assert.equal(summary.avg_score, 30);
  assert.equal(summary.win_streak, 1);
  assert.equal((await f.request("/api/ranking?bow_type=Compound")).length, 0);
  assert.equal((await f.request("/api/ranking?bow_type=Recurve")).length, 2);
  assert.equal(
    (await f.request("/api/history?limit=1", { user: m.first })).length,
    1,
  );
  assert.equal((await f.request("/api/ranking?limit=1")).length, 1);
});

test("tiebreak children are excluded from stats; rematch history is preserved", async (t) => {
  const f = await fixture(t),
    m = await f.match();
  for (const user of [m.first, m.second])
    await f.request(`/api/matches/${m.id}/score`, {
      method: "POST",
      user,
      body: series(8, 8, 8),
    });
  await f.request(`/api/matches/${m.id}/score`, {
    method: "POST",
    user: m.first,
    body: series(10),
  });
  await f.request(`/api/matches/${m.id}/score`, {
    method: "POST",
    user: m.second,
    body: series(8),
  });
  assert.equal(
    (await f.request("/api/ranking/me", { user: m.first })).matches_played,
    1,
  );
  const rematch = await f.request(`/api/matches/${m.id}/rematch`, {
    method: "POST",
    user: m.first,
  });
  await f.request(`/api/matches/${rematch.new_match_id}/rematch/accept`, {
    method: "POST",
    user: m.second,
  });
  await f.request(`/api/matches/${rematch.new_match_id}/forfeit`, {
    method: "POST",
    user: m.second,
  });
  assert.equal((await f.request("/api/history", { user: m.first })).length, 2);
  // Preserve the existing normal-challenge-only ranking rule.
  assert.equal(
    (await f.request("/api/ranking/me", { user: m.first })).matches_played,
    1,
  );
});

test("historical achievements remain after loss or draw and honor all match thresholds", async (t) => {
  const f = await fixture(t),
    u = await f.guest(),
    v = await f.guest();
  await f.db.transaction(async (tx) => {
    const d = new Domain(tx);
    for (let i = 0; i < 100; i++) {
      const ch = await d.newChallenge(u.user_id, {
        match_type: "live",
        discipline: "target",
        scoring: "sets",
        distance: "30m",
        arrow_count: null,
        is_active: false,
      });
      const m = await d.newMatch(ch, [u.user_id, v.user_id]);
      // First 25 wins, then alternating draws and losses.
      await d.finish(m, i < 25 ? u.user_id : i % 2 ? v.user_id : null);
      await tx.update("matches", m.id, {
        completed_at: `2020-01-${String(Math.floor(i / 24) + 1).padStart(2, "0")} ${String(i % 24).padStart(2, "0")}:00:00`,
      });
      for (const p of m.participants)
        await tx.update("match_participants", p.id, {
          submitted_at: `2020-01-${String(Math.floor(i / 24) + 1).padStart(2, "0")} ${String(i % 24).padStart(2, "0")}:00:00`,
        });
    }
  });
  assert.equal(
    (await f.request("/api/achievements", { user: u })).filter((a) => a.earned)
      .length,
    6,
  );
  const stats = await f.request("/api/ranking/me", { user: u });
  assert.equal(stats.win_streak, 25);
  assert.equal(stats.wins, 25);
  assert.equal(stats.matches_played, 100);
  assert.equal(stats.rating, 1000 + 2500 + 1150 + 37 * 40);
});

test("rating round-to-even preserves exact half-point compatibility", () => {
  assert.equal(roundEven(12.5), 12);
  assert.equal(roundEven(13.5), 14);
  assert.equal(roundEven(2.25, 1), 2.2);
});
