import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, socket, series } from "./helpers.js";
import { Domain } from "../src/domain.js";
const challenge = {
  match_type: "live",
  scoring: "total",
  distance: "30m",
  arrow_count: 3,
};

test("public/private discovery, all filters, own list, and public invite resolution", async (t) => {
  const f = await fixture(t),
    creator = await f.guest("Creator", {
      gender: "Female",
      bow_type: "Compound",
      skill_level: "Master",
    }),
    viewer = await f.guest("Viewer");
  const ws = await socket(f, viewer);
  const ch = await f.request("/api/challenges", {
    method: "POST",
    user: creator,
    body: challenge,
  });
  assert.equal((await ws.next("new_challenge")).challenge.id, ch.id);
  const privateCh = await f.request("/api/challenges", {
    method: "POST",
    user: creator,
    body: { ...challenge, is_private: true },
  });
  assert.equal(
    (await f.request("/api/challenges", { user: creator })).length,
    0,
  );
  assert.equal(
    (await f.request("/api/challenges/mine", { user: creator })).length,
    2,
  );
  assert.equal(
    (await f.request("/api/challenges", { user: viewer })).length,
    1,
  );
  for (const q of [
    "skill=Master",
    "gender=Female",
    "bow=Compound",
    "dist=30m",
    "country=Portugal",
    "skill=Beginner&skill=Master",
  ])
    assert.equal(
      (await f.request(`/api/challenges?${q}`, { user: viewer })).length,
      1,
    );
  for (const q of [
    "skill=Beginner",
    "gender=Male",
    "bow=Barebow",
    "dist=50m",
    "country=Spain",
  ])
    assert.equal(
      (await f.request(`/api/challenges?${q}`, { user: viewer })).length,
      0,
    );
  assert.equal(
    (await f.request(`/api/challenges/${privateCh.id}`)).is_private,
    true,
  );
  await f.request("/api/challenges?limit=101", { user: viewer, status: 422 });
  assert.deepEqual(
    await f.request("/api/challenges?limit=0", { user: viewer }),
    [],
  );
  ws.close();
});

for (const [name, body, status] of [
  ["distance", { distance: "2m" }, 400],
  ["small arrow count", { arrow_count: 2 }, 400],
  ["large arrow count", { arrow_count: 361 }, 400],
  ["missing deadline", { match_type: "scheduled" }, 400],
  ["long invitation", { invite_message: "x".repeat(201) }, 400],
  ["unknown scoring", { scoring: "bad" }, 422],
  ["invalid deadline", { deadline: "yesterday" }, 422],
])
  test(`challenge rejects ${name}`, async (t) => {
    const f = await fixture(t),
      u = await f.guest();
    await f.request("/api/challenges", {
      method: "POST",
      user: u,
      body: { ...challenge, ...body },
      status,
    });
  });

test("join guards, concurrent join, deletion guards, and completed challenge removal", async (t) => {
  const f = await fixture(t),
    u = await f.guest(),
    v = await f.guest(),
    w = await f.guest(),
    blank = await f.request("/api/guest", { method: "POST" });
  const ch = await f.request("/api/challenges", {
    method: "POST",
    user: u,
    body: challenge,
  });
  await f.request(`/api/challenges/${ch.id}/join`, {
    method: "POST",
    user: blank,
    status: 400,
  });
  await f.request(`/api/challenges/${ch.id}/join`, {
    method: "POST",
    user: u,
    status: 400,
  });
  await f.request(`/api/challenges/${ch.id}`, {
    method: "DELETE",
    user: v,
    status: 403,
  });
  const responses = await Promise.all(
    [v, w].map((user) =>
      fetch(f.base + `/api/challenges/${ch.id}/join`, {
        method: "POST",
        headers: { Authorization: `Bearer ${user.access_token}` },
      }),
    ),
  );
  assert.deepEqual(responses.map((r) => r.status).sort(), [200, 400]);
  const good = responses.find((r) => r.status === 200),
    m = await good.json(),
    opponent = responses[0].status === 200 ? v : w;
  await f.request(`/api/challenges/${ch.id}`, {
    method: "DELETE",
    user: u,
    status: 400,
  });
  await f.request(`/api/matches/${m.match_id}/forfeit`, {
    method: "POST",
    user: opponent,
  });
  await f.request(`/api/challenges/${ch.id}`, {
    method: "DELETE",
    user: u,
    status: 204,
  });
  // A played challenge is hidden, but its settings stay for ratings and rematches.
  assert.equal(
    (await f.request(`/api/matches/${m.match_id}`, { user: u })).challenge_id,
    ch.id,
  );
  assert.equal(
    (await f.request(`/api/challenges/${ch.id}`)).is_active,
    false,
  );
  assert.deepEqual(await f.request("/api/challenges/mine", { user: u }), []);
  const open = await f.request("/api/challenges", {
    method: "POST",
    user: u,
    body: challenge,
  });
  await f.request(`/api/challenges/${open.id}`, {
    method: "DELETE",
    user: u,
    status: 204,
  });
  await f.request(`/api/challenges/${open.id}`, { status: 404 });
});

test("scheduled challenge validates timezone, starts at join, rejects expired and unsupported discipline", async (t) => {
  const f = await fixture(t),
    u = await f.guest(),
    v = await f.guest();
  const scheduled = await f.request("/api/challenges", {
    method: "POST",
    user: u,
    body: {
      ...challenge,
      match_type: "scheduled",
      deadline: "2099-01-01T12:00:00+02:00",
    },
  });
  assert.ok(scheduled.deadline.startsWith("2099-01-01T10:00:00"));
  const joined = await f.request(`/api/challenges/${scheduled.id}/join`, {
    method: "POST",
    user: v,
  });
  assert.equal(
    (await f.request(`/api/matches/${joined.match_id}/status`, { user: v }))
      .status,
    "active",
  );
  const expired = await f.request("/api/challenges", {
    method: "POST",
    user: u,
    body: { ...challenge, deadline: "2099-01-01T00:00:00Z" },
  });
  await f.db.update("challenges", expired.id, {
    deadline: "2000-01-01 00:00:00",
  });
  await f.request(`/api/challenges/${expired.id}/join`, {
    method: "POST",
    user: v,
    status: 400,
  });
  for (const discipline of ["indoor", "field", "3d", "clout", "flight"]) {
    const ch = await f.request("/api/challenges", {
      method: "POST",
      user: u,
      body: { ...challenge, discipline },
    });
    assert.equal(ch.discipline, discipline);
    const error = await f.request(`/api/challenges/${ch.id}/join`, {
      method: "POST",
      user: v,
      status: 501,
    });
    assert.match(error.detail, /not yet implemented/);
  }
});

test("ten open parent matches include waiting rematches and exclude child matches", async (t) => {
  const f = await fixture(t),
    u = await f.guest(),
    v = await f.guest();
  const created = [];
  for (let i = 0; i < 9; i++)
    created.push(await f.match("total", { first: u, second: v }));
  await f.request(`/api/matches/${created[0].id}/score`, {
    method: "POST",
    user: u,
    body: series(8, 8, 8),
  });
  await f.request(`/api/matches/${created[0].id}/score`, {
    method: "POST",
    user: v,
    body: series(8, 8, 8),
  });
  await f.db.transaction((tx) => new Domain(tx).capacity([u.user_id]));
  created.push(await f.match("total", { first: u, second: v }));
  await assert.rejects(
    f.db.transaction((tx) => new Domain(tx).capacity([u.user_id])),
    (e) => e.status === 409,
  );
  const ch = await f.request("/api/challenges", {
    method: "POST",
    user: u,
    body: challenge,
  });
  await f.request(`/api/challenges/${ch.id}/join`, {
    method: "POST",
    user: v,
    status: 409,
  });
  await f.request(`/api/matches/${created[1].id}/forfeit`, {
    method: "POST",
    user: u,
  });
  const waiting = await f.request(`/api/matches/${created[1].id}/rematch`, {
    method: "POST",
    user: u,
  });
  await f.request(`/api/challenges/${ch.id}/join`, {
    method: "POST",
    user: v,
    status: 409,
  });
  await f.request(`/api/matches/${waiting.new_match_id}/rematch/accept`, {
    method: "POST",
    user: v,
  });
  await f.request(`/api/matches/${created[2].id}/forfeit`, {
    method: "POST",
    user: u,
  });
  await f.request(`/api/matches/${created[2].id}/rematch`, {
    method: "POST",
    user: u,
  });
  await f.request(`/api/matches/${created[3].id}/forfeit`, {
    method: "POST",
    user: u,
  });
  await f.request(`/api/matches/${created[3].id}/rematch`, {
    method: "POST",
    user: u,
  });
  // Each waiting rematch keeps the slot of its proposer, but not of the invited player.
  await assert.rejects(
    f.db.transaction((tx) => new Domain(tx).capacity([u.user_id])),
    (e) => e.status === 409,
  );
  await f.db.transaction((tx) => new Domain(tx).capacity([v.user_id]));
});
