import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, series, socket } from "./helpers.js";
import { Domain } from "../src/domain.js";

async function tiedTotal(f, m) {
  for (const user of [m.first, m.second])
    await f.request(`/api/matches/${m.id}/score`, {
      method: "POST",
      user,
      body: series(8, 8, 8),
    });
  return (await f.request(`/api/matches/${m.id}/status`, { user: m.first }))
    .tiebreak_match_id;
}

test("service challenges cannot bypass rematch acceptance or create extra shoot-off matches", async (t) => {
  const f = await fixture(t),
    m = await f.match(),
    outsider = await f.guest();
  const childId = await tiedTotal(f, m),
    child = await f.db.get("SELECT challenge_id FROM matches WHERE id=?", [
      childId,
    ]);
  for (const user of [m.second, outsider])
    await f.request(`/api/challenges/${child.challenge_id}/join`, {
      method: "POST",
      user,
      status: 409,
    });
  await f.request(`/api/matches/${m.id}/forfeit`, {
    method: "POST",
    user: m.first,
  });
  const rematch = await f.request(`/api/matches/${m.id}/rematch`, {
    method: "POST",
    user: m.first,
  });
  for (const user of [m.second, outsider])
    await f.request(`/api/challenges/${rematch.new_challenge_id}/join`, {
      method: "POST",
      user,
      status: 409,
    });
  assert.equal(
    Number(
      (
        await f.db.get(
          "SELECT COUNT(*) AS n FROM matches WHERE challenge_id=?",
          [rematch.new_challenge_id],
        )
      ).n,
    ),
    1,
  );
});

test("deleting a child challenge cannot add child results to history or achievement counts", async (t) => {
  const f = await fixture(t),
    m = await f.match(),
    childId = await tiedTotal(f, m);
  await f.request(`/api/matches/${childId}/score`, {
    method: "POST",
    user: m.first,
    body: series(10),
  });
  await f.request(`/api/matches/${childId}/score`, {
    method: "POST",
    user: m.second,
    body: series(8),
  });
  const child = await f.db.get("SELECT challenge_id FROM matches WHERE id=?", [
    childId,
  ]);
  await f.request(`/api/challenges/${child.challenge_id}`, {
    method: "DELETE",
    user: m.first,
    status: 204,
  });
  assert.equal((await f.request("/api/history", { user: m.first })).length, 1);
});

test("identical pending-set retry preserves activity timestamp and sends no duplicate notices", async (t) => {
  const f = await fixture(t),
    m = await f.match("sets"),
    body = { set_number: 1, arrows: [8, 8, 8] };
  await f.request(`/api/matches/${m.id}/set`, {
    method: "POST",
    user: m.first,
    body,
  });
  await f.db.run(
    "UPDATE match_participants SET submitted_at='2020-01-01 00:00:00' WHERE match_id=? AND user_id=?",
    [m.id, m.first.user_id],
  );
  f.realtime.pending.clear();
  await f.request(`/api/matches/${m.id}/set`, {
    method: "POST",
    user: m.first,
    body,
  });
  const row = await f.db.get(
    "SELECT submitted_at FROM match_participants WHERE match_id=? AND user_id=?",
    [m.id, m.first.user_id],
  );
  assert.ok(String(row.submitted_at).startsWith("2020-01-01"));
  assert.equal(f.realtime.pending.size, 0);
});

test("ready equal total shoot-off pair resets the same child instead of creating a grandchild", async (t) => {
  const f = await fixture(t),
    m = await f.match(),
    childId = await tiedTotal(f, m);
  await f.db.transaction(async (tx) => {
    for (const p of await tx.all(
      "SELECT id FROM match_participants WHERE match_id=?",
      [childId],
    )) {
      await tx.insert("arrow_scores", {
        participant_id: p.id,
        arrow_index: 0,
        value: 9,
        set_number: null,
      });
      await tx.update("match_participants", p.id, {
        final_score: 9,
        submitted_at: "2020-01-01 00:00:00",
      });
    }
  });
  const status = await f.request(`/api/matches/${childId}/status`, {
    user: m.first,
  });
  assert.equal(status.status, "active");
  assert.equal(status.my_submitted, false);
  assert.equal(
    Number(
      (
        await f.db.get(
          "SELECT COUNT(*) AS n FROM matches WHERE parent_match_id=?",
          [childId],
        )
      ).n,
    ),
    0,
  );
});

test("original rematch IDs resolve their own proposal when the same pair has multiple proposals", async (t) => {
  const f = await fixture(t),
    first = await f.guest("First"),
    second = await f.guest("Second");
  const a = await f.match("total", { first, second }),
    b = await f.match("total", { first, second });
  for (const m of [a, b])
    await f.request(`/api/matches/${m.id}/forfeit`, {
      method: "POST",
      user: first,
    });
  const old = await f.request(`/api/matches/${a.id}/rematch`, {
    method: "POST",
    user: first,
  });
  const recent = await f.request(`/api/matches/${b.id}/rematch`, {
    method: "POST",
    user: first,
  });
  await f.db.update("matches", old.new_match_id, {
    created_at: "2020-01-01 00:00:00",
  });
  const accepted = await f.request(`/api/matches/${a.id}/rematch/accept`, {
    method: "POST",
    user: second,
  });
  assert.equal(accepted.new_match_id, old.new_match_id);
  assert.equal(
    (
      await f.request(`/api/matches/${recent.new_match_id}/status`, {
        user: second,
      })
    ).status,
    "waiting",
  );
});

test("historical streak follows match completion order rather than submission order", async (t) => {
  const f = await fixture(t),
    u = await f.guest(),
    v = await f.guest();
  await f.db.transaction(async (tx) => {
    const d = new Domain(tx);
    for (let i = 0; i < 6; i++) {
      const ch = await d.newChallenge(u.user_id, {
        match_type: "live",
        discipline: "target",
        scoring: "sets",
        distance: "30m",
        arrow_count: null,
        is_active: false,
      });
      const m = await d.newMatch(ch, [u.user_id, v.user_id]);
      await d.finish(m, i === 2 ? v.user_id : u.user_id);
      await tx.update("matches", m.id, {
        completed_at: `2020-01-0${i + 1} 00:00:00`,
      });
      for (const p of m.participants)
        await tx.update("match_participants", p.id, {
          submitted_at:
            i === 2 ? "2019-01-01 00:00:00" : `2021-01-0${i + 1} 00:00:00`,
        });
    }
  });
  assert.equal(
    (await f.request("/api/achievements", { user: u })).find(
      (a) => a.id === "streak_5",
    ).earned,
    false,
  );
});

test("pending total shoot-off status reports child submission flags and the recorded own arrow", async (t) => {
  const f = await fixture(t),
    m = await f.match(),
    childId = await tiedTotal(f, m);
  await f.request(`/api/matches/${childId}/score`, {
    method: "POST",
    user: m.first,
    body: series(9),
  });
  const status = await f.request(`/api/matches/${m.id}/status`, {
    user: m.first,
  });
  assert.equal(status.my_submitted, true);
  assert.equal(status.opp_submitted, false);
  assert.equal(status.tiebreak_my_arrow, 9);
  assert.equal(status.tiebreak_opp_arrow, null);
  assert.equal(status.opp_score, 24);
});

test("email normalization, case-only duplicate guard, and Unicode password length", async (t) => {
  const f = await fixture(t);
  const u = await f.request("/api/auth/register", {
    method: "POST",
    body: { email: "Archer@ARROWMATCH.COM", password: "password123" },
  });
  assert.equal(
    (
      await f.request("/api/auth/login", {
        method: "POST",
        body: { email: "Archer@arrowmatch.com", password: "password123" },
      })
    ).user_id,
    u.user_id,
  );
  await f.request("/api/auth/register", {
    method: "POST",
    body: { email: "archer@arrowmatch.com", password: "password123" },
    status: 400,
  });
  await f.request("/api/auth/register", {
    method: "POST",
    body: { email: "short@arrowmatch.com", password: "😀😀😀😀" },
    status: 422,
  });
});

test("bcrypt keeps a valid replacement character at the exact UTF-8 byte limit", async () => {
  const { trimPassword } = await import("../src/security.js");
  assert.equal(
    trimPassword("a".repeat(69) + "\uFFFD" + "extra"),
    "a".repeat(69) + "\uFFFD",
  );
});

test("cancel one of several rematches resets only its own source match", async (t) => {
  const f = await fixture(t),
    first = await f.guest(),
    second = await f.guest();
  const a = await f.match("total", { first, second }),
    b = await f.match("total", { first, second });
  for (const m of [a, b])
    await f.request(`/api/matches/${m.id}/forfeit`, {
      method: "POST",
      user: first,
    });
  const old = await f.request(`/api/matches/${a.id}/rematch`, {
    method: "POST",
    user: first,
  });
  await f.request(`/api/matches/${b.id}/rematch`, {
    method: "POST",
    user: first,
  });
  await f.request(`/api/matches/${old.new_match_id}/rematch/cancel`, {
    method: "POST",
    user: first,
  });
  assert.equal(
    (await f.db.get("SELECT rematch_status FROM matches WHERE id=?", [a.id]))
      .rematch_status,
    null,
  );
  assert.equal(
    (await f.db.get("SELECT rematch_status FROM matches WHERE id=?", [b.id]))
      .rematch_status,
    "proposed",
  );
});

test("password reset revokes old access/refresh tokens and socket while legacy sessions work before reset", async (t) => {
  const { socket } = await import("./helpers.js"),
    { default: jwt } = await import("jsonwebtoken");
  const f = await fixture(t),
    u = await f.request("/api/auth/register", {
      method: "POST",
      body: { email: "revoked@arrowmatch.com", password: "original123" },
    });
  const legacy = {
    ...u,
    access_token: jwt.sign(
      { sub: u.user_id, type: "access" },
      f.config.SECRET_KEY,
      { expiresIn: 3600 },
    ),
  };
  await f.request("/api/auth/me", { user: legacy });
  const ws = await socket(f, u),
    closed = new Promise((resolve) => ws.ws.once("close", resolve));
  await f.request("/api/auth/forgot-password", {
    method: "POST",
    body: { email: "revoked@arrowmatch.com" },
  });
  await f.request("/api/auth/forgot-password", {
    method: "POST",
    body: { email: "revoked@arrowmatch.com" },
  });
  await f.request("/api/auth/me", { user: legacy });
  const token = new URL(f.mail.at(-1).url).hash.slice("#reset_token=".length);
  await f.request("/api/auth/reset-password", {
    method: "POST",
    body: { token, password: "replacement123" },
  });
  assert.equal(await closed, 4001);
  await f.request("/api/auth/me", { user: u, status: 401 });
  await f.request("/api/auth/me", { user: legacy, status: 401 });
  await f.request("/api/auth/refresh", {
    method: "POST",
    body: { refresh_token: u.refresh_token },
    status: 401,
  });
  const fresh = await f.request("/api/auth/login", {
    method: "POST",
    body: { email: "revoked@arrowmatch.com", password: "replacement123" },
  });
  await f.request("/api/auth/me", { user: fresh });
  const connected = await socket(f, fresh);
  connected.close();
});

test("rate limits use the client address only behind a configured proxy", async (t) => {
  const guest = (f, ip, status) =>
    f.request("/api/guest", { method: "POST", status, headers: { "X-Forwarded-For": ip } });
  const proxied = await fixture(t, { GUEST_RATE_LIMIT: "1", TRUST_PROXY_HOPS: "1" });
  await guest(proxied, "192.0.2.1", 200);
  await guest(proxied, "192.0.2.2", 200);
  await guest(proxied, "192.0.2.1", 429);
  // A client value before the proxy value cannot select another bucket.
  await guest(proxied, "203.0.113.9, 192.0.2.1", 429);
  const direct = await fixture(t, { GUEST_RATE_LIMIT: "1" });
  await guest(direct, "192.0.2.1", 200);
  await guest(direct, "192.0.2.2", 429);
});

test("previews and disconnect notices cannot displace offline results", async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 72; i++)
    f.realtime.notify("u", { type: "opp_arrow", match_id: "m", arrow_index: i, value: 9, arrows: [i] });
  for (let i = 0; i < 72; i++) f.realtime.notify("u", { type: "opponent_disconnected", match_id: "m" });
  assert.equal(f.realtime.pending.get("u").length, 2);
  assert.deepEqual(f.realtime.pending.get("u")[0].arrows, [71]);
  for (let i = 0; i < 72; i++) f.realtime.notify("v", { type: "opp_arrow", match_id: "m", arrow_index: i, value: 9 });
  f.realtime.notify("v", { type: "match_complete", match_id: "m" });
  const queue = f.realtime.pending.get("v");
  assert.equal(queue.length, 50);
  assert.equal(queue.at(-1).type, "match_complete");
});

test("a searcher at the match limit does not cancel another user's search", async (t) => {
  const f = await fixture(t),
    full = await f.guest("Full"),
    free = await f.guest("Free"),
    late = await f.guest("Late");
  for (let i = 0; i < 10; i++) await f.match("total", { first: full, second: await f.guest() });
  const a = await socket(f, free),
    b = await socket(f, full),
    c = await socket(f, late);
  a.send({ type: "mm_find", filters: {} });
  await a.next("mm_status");
  b.send({ type: "mm_find", filters: {} });
  await b.next("mm_status");
  c.send({ type: "mm_find", filters: {} });
  const [first, second] = await Promise.all([a.next("mm_matched"), c.next("mm_matched")]);
  assert.equal(first.is_bot, false);
  assert.equal(first.match_id, second.match_id);
  assert.equal((await b.next("mm_matched")).is_bot, true);
  for (const s of [a, b, c]) assert.equal(s.messages.some((m) => m.type === "mm_error"), false);
});

test("scheduled deadlines must be in the future and malformed paths are client errors", async (t) => {
  const f = await fixture(t),
    u = await f.guest();
  const create = (deadline, status) =>
    f.request("/api/challenges", {
      method: "POST",
      user: u,
      status,
      body: { match_type: "scheduled", scoring: "sets", distance: "18m", deadline },
    });
  await create(new Date(Date.now() - 1000).toISOString(), 400);
  await create(new Date(Date.now() + 60000).toISOString(), 200);
  await f.request("/api/challenges/%E0", { status: 400 });
});
