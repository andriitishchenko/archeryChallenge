import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, series, socket } from "./helpers.js";
const score = (f, m, u, values, status = 200) =>
  f.request(`/api/matches/${m}/score`, {
    method: "POST",
    user: u,
    body: series(...values),
    status,
  });
const set = (f, m, u, n, values, status = 200) =>
  f.request(`/api/matches/${m}/set`, {
    method: "POST",
    user: u,
    body: { set_number: n, arrows: values },
    status,
  });
const state = (f, m, u) => f.request(`/api/matches/${m}/status`, { user: u });

test("total scoring, immutable retries, sparse indices, validation, and simultaneous finish", async (t) => {
  const f = await fixture(t),
    m = await f.match();
  const outsider = await f.guest("Outsider");
  await f.request(`/api/matches/${m.id}/status`, {
    user: outsider,
    status: 403,
  });
  await score(f, m.id, outsider, [8, 8, 8], 403);
  await set(f, m.id, m.first, 1, [8, 8, 8], 400);
  await score(f, m.id, m.first, [8], 400);
  await score(f, m.id, m.first, [11, 8, 8], 422);
  await f.request(`/api/matches/${m.id}/score`, {
    method: "POST",
    user: m.first,
    body: {
      arrows: [
        { arrow_index: 0, value: 8 },
        { arrow_index: 0, value: 8 },
        { arrow_index: 2, value: 8 },
      ],
    },
    status: 422,
  });
  await f.request(`/api/matches/${m.id}/score`, {
    method: "POST",
    user: m.first,
    body: {
      arrows: [
        { arrow_index: 1, value: 8 },
        { arrow_index: 2, value: 8 },
        { arrow_index: 3, value: 8 },
      ],
    },
    status: 400,
  });
  await score(f, m.id, m.first, [8, 8, 8]);
  await score(f, m.id, m.first, [8, 8, 8]);
  await score(f, m.id, m.first, [9, 8, 8], 409);
  assert.equal((await state(f, m.id, m.second)).opp_score, 24);
  assert.equal(
    (await score(f, m.id, m.second, [9, 9, 9])).match_complete,
    true,
  );
  assert.equal((await state(f, m.id, m.first)).result, "loss");
  assert.equal((await state(f, m.id, m.second)).result, "win");
  assert.equal(
    (await score(f, m.id, m.first, [8, 8, 8])).status,
    "already_complete",
  );
  assert.equal(
    (await f.request("/api/matches/mine/active", { user: m.first })).length,
    0,
  );
  const concurrent = await f.match();
  await Promise.all([
    score(f, concurrent.id, concurrent.first, [8, 8, 8]),
    score(f, concurrent.id, concurrent.second, [9, 9, 9]),
  ]);
  assert.equal(
    (await state(f, concurrent.id, concurrent.second)).status,
    "complete",
  );
});

test("total sudden death keeps base totals, repeats ties, locks arrows, and propagates result", async (t) => {
  const f = await fixture(t),
    m = await f.match();
  const ws = await socket(f, m.first);
  await Promise.all([
    score(f, m.id, m.first, [8, 8, 8]),
    score(f, m.id, m.second, [8, 8, 8]),
  ]);
  const event = await ws.next("tiebreak_started"),
    tb = event.match_id;
  assert.equal(
    Number(
      (
        await f.db.get(
          "SELECT COUNT(*) AS n FROM matches WHERE parent_match_id=?",
          [m.id],
        )
      ).n,
    ),
    1,
  );
  const active = await f.request("/api/matches/mine/active", { user: m.first });
  assert.equal(active.length, 1);
  assert.equal(active[0].tiebreak_match_id, tb);
  assert.equal(
    (await f.request("/api/my-challenges", { user: m.first }))[0]
      .tiebreak_match_id,
    tb,
  );
  const pending = await score(f, m.id, m.first, [9]);
  assert.equal(pending.both_submitted, false);
  await score(f, tb, m.first, [10], 409);
  assert.equal((await state(f, m.id, m.first)).my_submitted, true);
  const tied = await score(f, tb, m.second, [9]);
  assert.equal(tied.tiebreak_round_tied, true);
  assert.equal((await state(f, m.id, m.first)).my_submitted, false);
  await score(f, m.id, m.first, [10]);
  await score(f, tb, m.second, [8]);
  for (const u of [m.first, m.second]) {
    const s = await state(f, m.id, u);
    assert.equal(s.status, "complete");
    assert.equal(s.my_score, 24);
    assert.ok(s.tiebreak_my_arrow != null);
  }
  const history = await f.request("/api/history", { user: m.first });
  assert.equal(history.length, 1);
  assert.equal(history[0].tiebreak_my_arrow, 10);
  ws.close();
});

test("set mode points, next archer, immutable retries, current-stage recovery, and win at six", async (t) => {
  const f = await fixture(t),
    m = await f.match("sets");
  await score(f, m.id, m.first, [8, 8, 8], 400);
  await set(f, m.id, m.first, 2, [8, 8, 8], 422);
  await set(f, m.id, m.first, 1, [8], 422);
  await set(f, m.id, m.first, 1, [9, 9, 9]);
  await set(f, m.id, m.first, 1, [9, 9, 9]);
  await set(f, m.id, m.first, 1, [8, 8, 8], 409);
  let s = await state(f, m.id, m.second);
  assert.deepEqual(s.opp_current_set_arrows, [9, 9, 9]);
  assert.equal(s.current_set, 1);
  assert.equal(s.opp_submitted, true);
  const resolved = await set(f, m.id, m.second, 1, [8, 8, 8]);
  assert.equal(resolved.opp_set_points, 2);
  assert.equal(resolved.next_first_to_act, m.second.user_id);
  await set(f, m.id, m.first, 1, [9, 9, 9]);
  await set(f, m.id, m.first, 1, [8, 8, 8], 409);
  for (const n of [2, 3])
    await Promise.all([
      set(f, m.id, m.first, n, [9, 9, 9]),
      set(f, m.id, m.second, n, [8, 8, 8]),
    ]);
  s = await state(f, m.id, m.first);
  assert.equal(s.status, "complete");
  assert.equal(s.my_set_points, 6);
  assert.equal(s.opp_set_points, 0);
  assert.equal(s.sets.length, 3);
});

test("five drawn sets start sudden death on parent; equal arrows repeat and winner gets sixth point", async (t) => {
  const f = await fixture(t),
    m = await f.match("sets");
  const ws = await socket(f, m.first);
  for (let n = 1; n <= 5; n++)
    await Promise.all([
      set(f, m.id, m.first, n, [8, 8, 8]),
      set(f, m.id, m.second, n, [8, 8, 8]),
    ]);
  await ws.next("set_tiebreak_started");
  let s = await state(f, m.id, m.first);
  assert.equal(s.set_tiebreak, true);
  assert.equal(s.my_set_points, 5);
  assert.equal(
    (await f.request("/api/matches/mine/active", { user: m.first }))[0]
      .tiebreak_required,
    true,
  );
  await set(f, m.id, m.first, 6, [8, 8, 8], 422);
  await set(f, m.id, m.first, 0, [9]);
  await set(f, m.id, m.first, 0, [10], 409);
  s = await state(f, m.id, m.first);
  assert.equal(s.tiebreak_my_arrow, 9);
  assert.equal(s.my_submitted, true);
  assert.equal((await set(f, m.id, m.second, 0, [9])).set_winner, "draw");
  assert.equal((await state(f, m.id, m.first)).my_submitted, false);
  await Promise.all([
    set(f, m.id, m.first, 0, [10]),
    set(f, m.id, m.second, 0, [8]),
  ]);
  s = await state(f, m.id, m.first);
  assert.equal(s.result, "win");
  assert.equal(s.my_set_points, 6);
  assert.equal(s.opp_set_points, 5);
  assert.equal(s.tiebreak_my_arrow, 10);
  assert.equal(
    Number(
      (
        await f.db.get(
          "SELECT COUNT(*) AS n FROM matches WHERE parent_match_id=?",
          [m.id],
        )
      ).n,
    ),
    0,
  );
  ws.close();
});

test("forfeit resolves child and parent, removes active cards, and notifies opponent", async (t) => {
  const f = await fixture(t),
    m = await f.match();
  const ws = await socket(f, m.second);
  await score(f, m.id, m.first, [8, 8, 8]);
  await score(f, m.id, m.second, [8, 8, 8]);
  const tb = (await state(f, m.id, m.first)).tiebreak_match_id;
  await f.request(`/api/matches/${m.id}/forfeit`, {
    method: "POST",
    user: m.first,
  });
  await ws.next("opponent_forfeited");
  assert.equal((await state(f, m.id, m.second)).result, "win");
  assert.equal((await state(f, tb, m.second)).status, "complete");
  assert.equal(
    (await f.request("/api/my-challenges", { user: m.first })).length,
    0,
  );
  await f.request(`/api/matches/${m.id}/forfeit`, {
    method: "POST",
    user: m.first,
    status: 400,
  });
  ws.close();
});

test("rematch propose, role guards, waiting-score guards, accept by original id, and tied rematch", async (t) => {
  const f = await fixture(t),
    m = await f.match();
  await score(f, m.id, m.first, [8, 8, 8]);
  await score(f, m.id, m.second, [9, 9, 9]);
  const p = await f.request(`/api/matches/${m.id}/rematch`, {
    method: "POST",
    user: m.first,
  });
  assert.equal(p.opponent_name, null);
  assert.equal(p.scoring, null);
  assert.equal(p.match_type, null);
  await f.request(`/api/matches/${m.id}/rematch`, {
    method: "POST",
    user: m.first,
    status: 400,
  });
  await score(f, p.new_match_id, m.first, [8, 8, 8], 409);
  await set(f, p.new_match_id, m.first, 1, [8, 8, 8], 409);
  await f.request(`/api/matches/${p.new_match_id}/forfeit`, {
    method: "POST",
    user: m.first,
    status: 409,
  });
  assert.equal((await state(f, p.new_match_id, m.first)).status, "waiting");
  for (const action of ["accept", "decline"])
    await f.request(`/api/matches/${p.new_match_id}/rematch/${action}`, {
      method: "POST",
      user: m.first,
      status: 403,
    });
  await f.request(`/api/matches/${p.new_match_id}/rematch/cancel`, {
    method: "POST",
    user: m.second,
    status: 403,
  });
  assert.equal(
    (await f.request("/api/my-challenges", { user: m.second }))[0]
      .rematch_pending,
    true,
  );
  const accepted = await f.request(`/api/matches/${m.id}/rematch/accept`, {
    method: "POST",
    user: m.second,
  });
  assert.equal(accepted.new_match_id, p.new_match_id);
  assert.equal(
    (await f.request("/api/my-challenges", { user: m.second }))[0]
      .rematch_pending,
    false,
  );
  await score(f, p.new_match_id, m.first, [8, 8, 8]);
  await score(f, p.new_match_id, m.second, [8, 8, 8]);
  assert.equal((await state(f, p.new_match_id, m.second)).scoring, "tiebreak");
});

for (const action of ["decline", "cancel"])
  test(`rematch ${action} removes waiting rows and clears original proposal`, async (t) => {
    const f = await fixture(t),
      m = await f.match();
    await f.request(`/api/matches/${m.id}/forfeit`, {
      method: "POST",
      user: m.first,
    });
    const ws = await socket(f, action === "cancel" ? m.second : m.first);
    const proposed = await f.request(`/api/matches/${m.id}/rematch`, {
      method: "POST",
      user: m.first,
    });
    await f.request(`/api/matches/${m.id}/rematch/${action}`, {
      method: "POST",
      user: action === "cancel" ? m.first : m.second,
    });
    await ws.next(
      action === "cancel" ? "rematch_cancelled" : "rematch_declined",
    );
    assert.equal(
      await f.db.get("SELECT * FROM matches WHERE id=?", [
        proposed.new_match_id,
      ]),
      null,
    );
    assert.equal(
      (await f.db.get("SELECT rematch_status FROM matches WHERE id=?", [m.id]))
        .rematch_status,
      null,
    );
    await f.request(`/api/matches/${m.id}/rematch/accept`, {
      method: "POST",
      user: m.second,
      status: 400,
    });
    await f.request(`/api/matches/${m.id}/rematch`, {
      method: "POST",
      user: m.first,
    });
    ws.close();
  });

test("status reconciles persisted ordinary sets left unresolved by an earlier server", async (t) => {
  const f = await fixture(t),
    m = await f.match("sets");
  await f.db.transaction(async (tx) => {
    const participants = await tx.all(
      "SELECT * FROM match_participants WHERE match_id=? ORDER BY id",
      [m.id],
    );
    for (const [index, p] of participants.entries())
      for (let arrow = 0; arrow < 3; arrow++)
        await tx.insert("arrow_scores", {
          participant_id: p.id,
          arrow_index: 10 + arrow,
          value: index ? 7 : 9,
          set_number: 1,
        });
  });
  const s = await state(f, m.id, m.first);
  assert.equal(s.current_set, 2);
  assert.equal(s.my_set_points, 2);
  assert.equal(s.opp_set_points, 0);
  assert.equal(s.first_to_act, m.second.user_id);
  assert.equal((await state(f, m.id, m.first)).my_set_points, 2);
});

test("status reconciles ready set shoot-off pairs, repeats equal arrows, and finishes unequal arrows", async (t) => {
  const f = await fixture(t),
    m = await f.match("sets");
  let participants;
  await f.db.transaction(async (tx) => {
    participants = await tx.all(
      "SELECT * FROM match_participants WHERE match_id=? ORDER BY id",
      [m.id],
    );
    for (const p of participants) {
      for (let sn = 1; sn <= 5; sn++)
        for (let i = 0; i < 3; i++)
          await tx.insert("arrow_scores", {
            participant_id: p.id,
            arrow_index: sn * 10 + i,
            value: 8,
            set_number: sn,
          });
      await tx.update("match_participants", p.id, { final_score: 5 });
      await tx.insert("arrow_scores", {
        participant_id: p.id,
        arrow_index: 0,
        value: 9,
        set_number: 0,
      });
    }
  });
  assert.equal((await state(f, m.id, m.first)).my_submitted, false);
  assert.equal((await state(f, m.id, m.second)).status, "active");
  for (const [i, p] of participants.entries())
    await f.db.insert("arrow_scores", {
      participant_id: p.id,
      arrow_index: 0,
      value: i ? 8 : 10,
      set_number: 0,
    });
  const s = await state(f, m.id, m.first);
  assert.equal(s.status, "complete");
  assert.equal(s.result, "win");
  assert.equal(s.my_set_points, 6);
  assert.equal(s.opp_set_points, 5);
  assert.equal(s.tiebreak_my_arrow, 10);
});
