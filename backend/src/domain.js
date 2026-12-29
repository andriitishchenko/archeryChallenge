import { randomUUID } from "node:crypto";
import { decode, now } from "./db.js";
import { fail } from "./validation.js";
export const MAX_OPEN_CHALLENGES = 20;
export class Domain {
  constructor(db, events = []) {
    this.db = db;
    this.events = events;
  }
  notify(uid, event) {
    this.events.push({ uid, event });
  }
  broadcast(event) {
    this.events.push({ broadcast: true, event });
  }
  async name(uid, fallback = "Opponent") {
    return (await this.profile(uid))?.name || fallback;
  }
  async profile(uid) {
    return decode(
      await this.db.get("SELECT * FROM profiles WHERE user_id=?", [uid]),
    );
  }
  async challenge(id) {
    const row = decode(
      await this.db.get("SELECT * FROM challenges WHERE id=?", [id]),
    );
    if (!row) fail(404, "Challenge not found");
    return row;
  }
  async challengeOut(ch, extra = {}) {
    const p = await this.profile(ch.creator_id);
    return {
      id: ch.id,
      creator_id: ch.creator_id,
      creator_name: p?.name || "Opponent",
      creator_gender: p?.gender || "",
      creator_age: p?.age || "",
      creator_bow_type: p?.bow_type || "",
      creator_skill_level: p?.skill_level || "",
      creator_country: p?.country || "",
      match_type: ch.match_type,
      discipline: ch.discipline,
      scoring: ch.scoring,
      distance: ch.distance,
      arrow_count: ch.arrow_count,
      invite_message: ch.invite_message,
      deadline: ch.deadline,
      is_private: ch.is_private,
      is_active: ch.is_active,
      created_at: ch.created_at,
      match_id: null,
      opponent_name: null,
      opponent_id: null,
      is_creator: null,
      tiebreak_required: false,
      tiebreak_match_id: null,
      rematch_pending: false,
      is_rematch: false,
      ...extra,
    };
  }
  async newChallenge(uid, data) {
    return decode(
      await this.db.insert("challenges", {
        id: randomUUID(),
        creator_id: uid,
        parent_id: null,
        challenge_kind: "normal",
        invite_message: null,
        deadline: null,
        is_private: false,
        is_active: true,
        created_at: now(),
        ...data,
      }),
    );
  }
  async atCapacity(uid, exclude = "") {
    const row = await this.db.get(
      // A proposed rematch uses only a slot of its proposer until it is accepted.
      "SELECT COUNT(DISTINCT m.id) AS count FROM matches m JOIN match_participants p ON p.match_id=m.id WHERE p.user_id=? AND (m.status='active' OR (m.status='waiting' AND p.is_creator=?)) AND m.parent_match_id IS NULL AND m.id!=?",
      [uid, true, exclude],
    );
    return Number(row.count) >= 10;
  }
  async capacity(ids, exclude = "") {
    for (const uid of new Set(ids)) {
      if (await this.atCapacity(uid, exclude))
        fail(409, "Active match limit reached: maximum 10 matches per user");
    }
  }
  async challengeCapacity(uid) {
    const row = await this.db.get(
      "SELECT COUNT(*) AS count FROM challenges WHERE creator_id=? AND is_active=? AND challenge_kind='normal'",
      [uid, true],
    );
    if (Number(row.count) >= MAX_OPEN_CHALLENGES)
      fail(
        409,
        `Open challenge limit reached: maximum ${MAX_OPEN_CHALLENGES} challenges per user`,
      );
  }
  async newMatch(ch, ids, data = {}) {
    const m = await this.db.insert("matches", {
      id: randomUUID(),
      challenge_id: ch.id,
      parent_match_id: null,
      status: "active",
      created_at: now(),
      last_activity_at: now(),
      rematch_of_match_id: null,
      completed_at: null,
      first_to_act: ids[0],
      rematch_status: null,
      rematch_proposed_by: null,
      ...data,
    });
    for (const uid of ids)
      await this.db.insert("match_participants", {
        match_id: m.id,
        user_id: uid,
        is_creator: uid === ch.creator_id,
        is_bot: false,
        final_score: null,
        result: "pending",
        submitted_at: null,
      });
    return this.match(m.id);
  }
  async match(id, uid) {
    const m = decode(
      await this.db.get("SELECT * FROM matches WHERE id=?", [id]),
    );
    if (!m) fail(404, "Match not found");
    m.participants = (
      await this.db.all(
        "SELECT * FROM match_participants WHERE match_id=? ORDER BY id",
        [id],
      )
    ).map(decode);
    m.challenge = m.challenge_id ? await this.challenge(m.challenge_id) : null;
    if (uid && !m.participants.some((p) => p.user_id === uid))
      fail(403, "You are not part of this match");
    return m;
  }
  pair(m, uid) {
    return [
      m.participants.find((p) => p.user_id === uid),
      m.participants.find((p) => p.user_id !== uid),
    ];
  }
  async notifyAll(m, event) {
    for (const p of m.participants)
      if (!p.is_bot) this.notify(p.user_id, event);
  }
  async child(m) {
    const row = await this.db.get(
      "SELECT m.id FROM matches m JOIN challenges c ON c.id=m.challenge_id WHERE m.parent_match_id=? AND c.challenge_kind='tiebreak' ORDER BY m.created_at DESC LIMIT 1",
      [m.id],
    );
    return row ? this.match(row.id) : null;
  }
  async tiebreak(m) {
    let child = await this.child(m);
    if (child) return child;
    const c = m.challenge;
    const ch = await this.newChallenge(
      c?.creator_id || m.participants[0].user_id,
      {
        parent_id: c?.id || null,
        challenge_kind: "tiebreak",
        match_type: c?.match_type || "live",
        discipline: c?.discipline || "target",
        scoring: "total",
        distance: c?.distance || "30m",
        arrow_count: 1,
        is_private: true,
      },
    );
    child = await this.newMatch(
      ch,
      m.participants.map((p) => p.user_id),
      { parent_match_id: m.id, first_to_act: m.first_to_act },
    );
    await this.notifyTiebreak(m, child);
    return child;
  }
  async notifyTiebreak(parent, child) {
    for (const p of parent.participants)
      if (!p.is_bot) {
        const [, opp] = this.pair(parent, p.user_id);
        this.notify(p.user_id, {
          type: "tiebreak_started",
          parent_match_id: parent.id,
          match_id: child.id,
          challenge_id: child.challenge_id,
          challenge_kind: "tiebreak",
          arrow_count: 1,
          tiebreak_round: child.tiebreak_round,
          scoring: "total",
          distance: child.challenge?.distance || "30m",
          opponent_name: opp ? await this.name(opp.user_id) : "Opponent",
        });
      }
  }
  // Close a tied shoot-off round. A late retry of its arrow must not enter the next round.
  async nextRound(m) {
    m.tiebreak_round++;
    await this.db.update("matches", m.id, { tiebreak_round: m.tiebreak_round });
  }
  checkRound(m, round) {
    if (round != null && round !== m.tiebreak_round)
      fail(409, "This shoot-off round is already closed");
  }
  async finish(m, winnerId) {
    if (
      (await this.db.get("SELECT status FROM matches WHERE id=?", [m.id]))
        ?.status === "complete"
    )
      return;
    await this.db.update("matches", m.id, {
      status: "complete",
      completed_at: now(),
    });
    for (const p of m.participants)
      await this.db.update("match_participants", p.id, {
        result:
          winnerId == null ? "draw" : p.user_id === winnerId ? "win" : "loss",
      });
    if (m.parent_match_id) {
      const parent = await this.match(m.parent_match_id);
      if (parent.status !== "complete") await this.finish(parent, winnerId);
    } else
      await this.notifyAll(m, {
        type: "match_complete",
        match_id: m.id,
        ...(winnerId ? { winner_id: winnerId } : {}),
      });
  }
  async arrows(p, set) {
    if (!p) return [];
    return this.db.all(
      `SELECT * FROM arrow_scores WHERE participant_id=?${set === undefined ? "" : set === null ? " AND set_number IS NULL" : " AND set_number=?"} ORDER BY arrow_index`,
      set == null ? [p.id] : [p.id, set],
    );
  }
  async setMaps(m) {
    const maps = [];
    for (const p of m.participants) {
      const map = {};
      for (const row of await this.arrows(p))
        if (row.set_number != null)
          map[row.set_number] = (map[row.set_number] || 0) + row.value;
      maps.push(map);
    }
    return maps;
  }
  setPoints(maps) {
    const points = [0, 0];
    for (const sn of Object.keys(maps[0] || {})
      .map(Number)
      .filter((n) => n > 0)
      .sort((a, b) => a - b)) {
      const a = maps[0][sn],
        b = maps[1]?.[sn];
      if (b == null) continue;
      if (a > b) points[0] += 2;
      else if (b > a) points[1] += 2;
      else {
        points[0]++;
        points[1]++;
      }
    }
    return points;
  }
  async submitScore(id, uid, body) {
    let m = await this.match(id, uid);
    const child = await this.child(m);
    if (child && child.status !== "complete") {
      const base = await this.arrows(this.pair(m, uid)[0], null);
      m = await this.match(child.id, uid);
      // The response to the tied base series was lost. Return its stored outcome.
      if (body.arrows.length > 1 && body.arrows.length === base.length) {
        const sent = new Map(body.arrows.map((a) => [a.arrow_index, a.value]));
        if (base.some((a) => sent.get(a.arrow_index) !== a.value))
          fail(409, "Submitted score cannot be changed");
        const [mine, theirs] = this.pair(m, uid);
        return {
          status: "submitted",
          match_complete: false,
          tiebreak_required: true,
          tiebreak_waiting: Boolean(mine.submitted_at),
          both_submitted: Boolean(mine.submitted_at && theirs?.submitted_at),
          tiebreak_match_id: m.id,
          tiebreak_round: m.tiebreak_round,
        };
      }
    }
    const [me, opp] = this.pair(m, uid),
      c = m.challenge;
    if (m.status === "complete")
      return {
        status: "already_complete",
        match_complete: true,
        tiebreak_required: false,
      };
    if (m.status !== "active") fail(409, "Match is not active");
    if (c?.discipline !== "target" && c)
      fail(501, `Discipline '${c.discipline}' not yet implemented`);
    if (c && c.scoring !== "total") fail(400, "This match uses set scoring");
    if (c?.challenge_kind === "tiebreak") this.checkRound(m, body.tiebreak_round);
    const expected = c?.arrow_count || body.arrows.length;
    if (body.arrows.length !== expected)
      fail(400, `Expected ${expected} arrows, got ${body.arrows.length}`);
    const sorted = [...body.arrows].sort(
      (a, b) => a.arrow_index - b.arrow_index,
    );
    if (sorted.some((a, i) => a.arrow_index !== i))
      fail(
        400,
        `Arrow indices must cover the configured series 0–${expected - 1}`,
      );
    const newSubmission = !me.submitted_at;
    if (me.submitted_at) {
      const saved = await this.arrows(me, null);
      if (
        JSON.stringify(saved.map((a) => a.value)) !==
        JSON.stringify(sorted.map((a) => a.value))
      )
        fail(409, "Submitted score cannot be changed");
    } else {
      await this.db.run("DELETE FROM arrow_scores WHERE participant_id=?", [
        me.id,
      ]);
      for (const arrow of sorted)
        await this.db.insert("arrow_scores", {
          participant_id: me.id,
          arrow_index: arrow.arrow_index,
          value: arrow.value,
          set_number: null,
        });
      me.final_score = sorted.reduce((sum, a) => sum + a.value, 0);
      me.submitted_at = now();
      await this.db.update("match_participants", me.id, {
        final_score: me.final_score,
        submitted_at: me.submitted_at,
      });
    }
    if (newSubmission)
      await this.db.update("matches", m.id, { last_activity_at: now() });
    const publicId = m.parent_match_id || m.id;
    if (opp && newSubmission) {
      this.notify(opp.user_id, {
        type: "opponent_score_submitted",
        match_id: publicId,
        opponent_name: await this.name(uid),
      });
      this.notify(opp.user_id, { type: "opp_score_done", match_id: publicId });
    }
    const both = Boolean(opp?.submitted_at);
    if (c?.challenge_kind === "tiebreak") {
      if (!both)
        return {
          status: "submitted",
          match_complete: false,
          tiebreak_required: true,
          tiebreak_waiting: true,
          both_submitted: false,
          tiebreak_match_id: m.id,
          tiebreak_round: m.tiebreak_round,
        };
      if (me.final_score === opp.final_score) {
        for (const p of m.participants) {
          await this.db.update("match_participants", p.id, {
            final_score: null,
            submitted_at: null,
          });
          await this.db.run("DELETE FROM arrow_scores WHERE participant_id=?", [
            p.id,
          ]);
        }
        await this.nextRound(m);
        await this.notifyTiebreak(await this.match(m.parent_match_id), m);
        return {
          status: "submitted",
          match_complete: false,
          tiebreak_required: true,
          tiebreak_waiting: false,
          both_submitted: true,
          tiebreak_round_tied: true,
          tiebreak_match_id: m.id,
          tiebreak_round: m.tiebreak_round,
        };
      }
      await this.finish(
        m,
        me.final_score > opp.final_score ? uid : opp.user_id,
      );
      return {
        status: "submitted",
        match_complete: true,
        tiebreak_required: false,
        tiebreak_waiting: false,
        both_submitted: true,
        tiebreak_match_id: null,
      };
    }
    if (both && me.final_score === opp.final_score) {
      const tb = await this.tiebreak(m);
      return {
        status: "submitted",
        match_complete: false,
        tiebreak_required: true,
        tiebreak_match_id: tb.id,
        tiebreak_round: tb.tiebreak_round,
      };
    }
    if (both)
      await this.finish(
        m,
        me.final_score > opp.final_score ? uid : opp.user_id,
      );
    return {
      status: "submitted",
      match_complete: both,
      tiebreak_required: false,
      tiebreak_match_id: null,
    };
  }
  async submitSet(id, uid, body) {
    let m = await this.match(id, uid);
    const [me, opp] = this.pair(m, uid),
      c = m.challenge;
    const result = {
      set_number: body.set_number,
      both_submitted: false,
      my_set_total: body.arrows.reduce((a, b) => a + b, 0),
      opp_set_total: null,
      set_winner: null,
      my_set_points: me.final_score || 0,
      opp_set_points: opp?.final_score || 0,
      match_complete: false,
      match_winner: null,
      match_result: null,
      tiebreak_required: false,
      next_first_to_act: m.first_to_act,
      judge_status: "",
      tiebreak_round: null,
    };
    if (m.status === "complete")
      return {
        ...result,
        both_submitted: true,
        match_complete: true,
        next_first_to_act: null,
        match_winner:
          me.result === "win" ? "me" : me.result === "loss" ? "opponent" : null,
        match_result:
          me.result === "win" ? "me" : me.result === "loss" ? "opponent" : null,
        judge_status: "Match already completed.",
      };
    if (m.status !== "active") fail(409, "Match is not active");
    if (c && c.discipline !== "target")
      fail(501, `Discipline '${c.discipline}' not yet implemented`);
    if (c?.scoring !== "sets") fail(400, "This match does not use set scoring");
    const maps = await this.setMaps(m);
    const tb = me.final_score === 5 && opp?.final_score === 5;
    const resolved = Object.keys(maps[0])
      .map(Number)
      .filter((n) => n > 0 && maps[1]?.[n] != null);
    const sn = tb ? 0 : Math.max(0, ...resolved) + 1;
    // An identical retry of an already resolved set returns its stored outcome.
    const old = body.set_number > 0 && resolved.includes(body.set_number);
    if (body.set_number !== sn && !old)
      fail(
        422,
        tb
          ? "Sudden-death arrows must use set_number=0"
          : `Expected current set ${sn}`,
      );
    if (tb && !old) this.checkRound(m, body.tiebreak_round);
    const count = tb && !old ? 1 : 3;
    if (body.arrows.length !== count)
      fail(422, `Expected ${count} arrows, got ${body.arrows.length}`);
    const saved = await this.arrows(me, body.set_number);
    if (
      saved.length &&
      JSON.stringify(saved.map((a) => a.value)) !== JSON.stringify(body.arrows)
    )
      fail(
        409,
        tb
          ? "Submitted tiebreak arrow cannot be changed"
          : "Submitted set cannot be changed",
      );
    if (!saved.length)
      for (const [i, value] of body.arrows.entries())
        await this.db.insert("arrow_scores", {
          participant_id: me.id,
          arrow_index: body.set_number * 10 + i,
          value,
          set_number: body.set_number,
        });
    if (!old && !saved.length) {
      await this.db.update("match_participants", me.id, {
        submitted_at: now(),
      });
      await this.db.update("matches", m.id, { last_activity_at: now() });
    }
    const theirs = await this.arrows(opp, body.set_number);
    const oppName = opp ? await this.name(opp.user_id) : "Opponent";
    if (!theirs.length) {
      if (opp && !saved.length) {
        this.notify(opp.user_id, {
          type: "opponent_score_submitted",
          match_id: m.id,
          opponent_name: await this.name(uid),
        });
        this.notify(opp.user_id, {
          type: tb ? "opp_tiebreak_done" : "opp_set_done",
          match_id: m.id,
          set_number: body.set_number,
          set_total: result.my_set_total,
        });
      }
      return {
        ...result,
        tiebreak_required: tb,
        tiebreak_round: tb ? m.tiebreak_round : null,
        judge_status: `${tb ? "Tiebreak" : `Set ${sn}`}: your arrows recorded — waiting for ${oppName}…`,
      };
    }
    const myTotal = result.my_set_total,
      oppTotal = theirs.reduce((a, b) => a + b.value, 0);
    const winner =
      myTotal > oppTotal ? "me" : myTotal < oppTotal ? "opponent" : "draw";
    const nextFirst =
      winner === "me"
        ? opp.user_id
        : winner === "opponent"
          ? uid
          : m.first_to_act;
    let nextPoints;
    if (tb && !old) {
      nextPoints =
        myTotal === oppTotal ? [5, 5] : winner === "me" ? [6, 5] : [5, 6];
      if (winner === "draw") {
        await this.nextRound(m);
        for (const p of m.participants)
          await this.db.run(
            "DELETE FROM arrow_scores WHERE participant_id=? AND set_number=0",
            [p.id],
          );
      }
    } else {
      const updated = this.setPoints(await this.setMaps(m));
      nextPoints =
        m.participants[0].user_id === uid ? updated : updated.reverse();
    }
    const sudden = nextPoints[0] === nextPoints[1] && nextPoints[0] >= 5;
    const complete = Math.max(...nextPoints) >= 6 && !sudden;
    if (!old) {
      await this.db.update("match_participants", me.id, {
        final_score: nextPoints[0],
      });
      if (opp)
        await this.db.update("match_participants", opp.id, {
          final_score: nextPoints[1],
        });
      await this.db.update("matches", m.id, { first_to_act: nextFirst });
      if (complete)
        await this.finish(m, nextPoints[0] > nextPoints[1] ? uid : opp.user_id);
      else
        await this.notifyAll(m, {
          type: sudden ? "set_tiebreak_started" : "set_resolved",
          match_id: m.id,
          set_number: body.set_number,
          scores: {
            [uid]: { total: myTotal, pts: nextPoints[0] },
            [opp.user_id]: { total: oppTotal, pts: nextPoints[1] },
          },
          winner_id:
            winner === "me" ? uid : winner === "opponent" ? opp.user_id : null,
          next_first: nextFirst,
          ...(sudden ? { tiebreak_round: m.tiebreak_round } : {}),
          ...(tb && winner === "draw" ? { round_tied: true } : {}),
        });
    }
    return {
      ...result,
      both_submitted: true,
      opp_set_total: oppTotal,
      set_winner: winner,
      my_set_points: nextPoints[0],
      opp_set_points: nextPoints[1],
      match_complete: complete,
      match_winner: complete
        ? nextPoints[0] > nextPoints[1]
          ? "me"
          : "opponent"
        : null,
      match_result: complete
        ? nextPoints[0] > nextPoints[1]
          ? "me"
          : "opponent"
        : null,
      tiebreak_required: sudden,
      tiebreak_round: sudden ? m.tiebreak_round : null,
      next_first_to_act: complete ? null : nextFirst,
      judge_status: complete
        ? "Match complete."
        : sudden
          ? "Scores tied at 5:5 — sudden-death! Shoot one arrow each."
          : `Set ${body.set_number} resolved. Next set: ${nextFirst === uid ? "You" : oppName} shoots first.`,
    };
  }
  async reconcile(m) {
    if (
      m.status !== "active" ||
      m.challenge?.scoring !== "sets" ||
      m.participants.length !== 2
    )
      return m;
    const maps = await this.setMaps(m),
      pts = this.setPoints(maps);
    const [a, b] = m.participants;
    if (
      pts[0] === 5 &&
      pts[1] === 5 &&
      maps[0][0] != null &&
      maps[1][0] != null
    ) {
      if (maps[0][0] === maps[1][0]) {
        await this.nextRound(m);
        for (const p of m.participants)
          await this.db.run(
            "DELETE FROM arrow_scores WHERE participant_id=? AND set_number=0",
            [p.id],
          );
        await this.notifyAll(m, {
          type: "set_tiebreak_started",
          match_id: m.id,
          set_number: 0,
          round_tied: true,
          tiebreak_round: m.tiebreak_round,
          next_first: m.first_to_act,
        });
      } else {
        const winner = maps[0][0] > maps[1][0] ? a : b;
        await this.db.update("match_participants", winner.id, {
          final_score: 6,
        });
        await this.finish(m, winner.user_id);
      }
    } else if (a.final_score !== pts[0] || b.final_score !== pts[1]) {
      for (const [i, p] of m.participants.entries())
        await this.db.update("match_participants", p.id, {
          final_score: pts[i],
        });
      const resolved = Object.keys(maps[0])
        .map(Number)
        .filter((n) => n > 0 && maps[1][n] != null)
        .sort((a, b) => a - b);
      let first = m.first_to_act;
      for (const sn of resolved)
        if (maps[0][sn] !== maps[1][sn])
          first = maps[0][sn] > maps[1][sn] ? b.user_id : a.user_id;
      await this.db.update("matches", m.id, { first_to_act: first });
      if (Math.max(...pts) >= 6 && pts[0] !== pts[1])
        await this.finish(m, pts[0] > pts[1] ? a.user_id : b.user_id);
    }
    return this.match(m.id);
  }
  async reconcileTotal(m) {
    if (m.status !== "active" || m.challenge?.scoring !== "total") return m;
    const child = await this.child(m);
    if (child) {
      if (child.status === "active") await this.reconcileTotal(child);
      const ready = await this.match(child.id);
      if (ready.status === "complete")
        await this.finish(
          m,
          ready.participants.find((p) => p.result === "win")?.user_id ?? null,
        );
      return this.match(m.id);
    }
    const human = m.participants.filter((p) => !p.is_bot);
    if (human.length !== 2 || !human.every((p) => p.submitted_at)) return m;
    if (human[0].final_score !== human[1].final_score) {
      await this.finish(
        m,
        human[0].final_score > human[1].final_score
          ? human[0].user_id
          : human[1].user_id,
      );
    } else if (m.challenge.challenge_kind === "tiebreak") {
      for (const p of human) {
        await this.db.update("match_participants", p.id, {
          submitted_at: null,
          final_score: null,
        });
        await this.db.run("DELETE FROM arrow_scores WHERE participant_id=?", [
          p.id,
        ]);
      }
      await this.nextRound(m);
      await this.db.update("matches", m.id, { last_activity_at: now() });
      if (m.parent_match_id)
        await this.notifyTiebreak(await this.match(m.parent_match_id), m);
    } else await this.tiebreak(m);
    return this.match(m.id);
  }
  async status(id, uid) {
    let m = await this.reconcile(
      await this.reconcileTotal(await this.match(id, uid)),
    );
    let [me, opp] = this.pair(m, uid);
    const scoring = m.challenge?.scoring || "total";
    const waiting = m.status === "waiting";
    let child = await this.child(m);
    const tbRequired =
      child != null && child.status !== "complete" && m.status !== "complete";
    const maps = await this.setMaps(m),
      myIdx = m.participants.findIndex((p) => p.user_id === uid),
      myMap = maps[myIdx] || {},
      oppMap = maps[1 - myIdx] || {};
    const pts = this.setPoints(maps),
      myPts = pts[myIdx] || 0,
      oppPts = pts[1 - myIdx] || 0;
    const setTb =
      scoring === "sets" &&
      ((myPts === 5 && oppPts === 5) || myMap[0] != null || oppMap[0] != null);
    const sets =
      scoring === "sets"
        ? [...new Set([...Object.keys(myMap), ...Object.keys(oppMap)])]
            .map(Number)
            .filter((n) => n > 0)
            .sort((a, b) => a - b)
            .map((sn) => ({
              set_number: sn,
              my_total: myMap[sn] ?? null,
              opp_total: oppMap[sn] ?? null,
              winner:
                myMap[sn] == null || oppMap[sn] == null
                  ? null
                  : myMap[sn] > oppMap[sn]
                    ? "me"
                    : myMap[sn] < oppMap[sn]
                      ? "opponent"
                      : "draw",
            }))
        : [];
    const current =
      Math.max(
        0,
        ...sets.filter((s) => s.winner != null).map((s) => s.set_number),
      ) + 1;
    const [tbMe, tbOpp] = child ? this.pair(child, uid) : [null, null];
    const myTb = setTb
      ? ((await this.arrows(me, 0))[0]?.value ?? null)
      : (tbMe?.final_score ?? null);
    const oppTb = setTb
      ? ((await this.arrows(opp, 0))[0]?.value ?? null)
      : (tbOpp?.final_score ?? null);
    const theirRows =
      scoring === "sets" ? await this.arrows(opp, setTb ? 0 : current) : [];
    const mineRows =
      scoring === "sets" ? await this.arrows(me, setTb ? 0 : current) : [];
    const mySubmitted = waiting
      ? false
      : tbRequired
        ? Boolean(tbMe?.submitted_at)
        : scoring === "sets"
          ? mineRows.length > 0
          : Boolean(me.submitted_at);
    const oppSubmitted =
      !waiting &&
      (tbRequired
        ? Boolean(tbOpp?.submitted_at)
        : scoring === "sets"
          ? theirRows.length > 0
          : Boolean(opp?.submitted_at));
    const oppName = opp ? await this.name(opp.user_id) : "Opponent";
    let judge = "Shoot your arrows, then submit your score.";
    if (waiting) judge = "Waiting for opponent to join…";
    else if (m.status === "complete")
      judge =
        me.result === "win"
          ? "Match complete — You win! 🏆"
          : me.result === "loss"
            ? `Match complete — ${oppName} wins.`
            : "Match complete — Draw!";
    else if (tbRequired || setTb)
      judge = "Scores tied — sudden-death! Shoot one arrow each. Highest wins.";
    else if (scoring === "sets")
      judge = `Set ${current} [${me.final_score || 0}:${opp?.final_score || 0}] — ${m.first_to_act === uid ? "You shoot" : `${oppName} shoots`} first.`;
    else if (mySubmitted) judge = `Score submitted — waiting for ${oppName}…`;
    return {
      id: m.id,
      status: m.status,
      scoring: tbRequired ? "tiebreak" : scoring,
      my_score: scoring === "total" ? me.final_score : null,
      opp_score:
        scoring === "total" && (opp?.submitted_at || m.status === "complete")
          ? (opp?.final_score ?? null)
          : null,
      my_submitted: mySubmitted,
      opp_submitted: oppSubmitted,
      tiebreak_my_arrow: myTb,
      tiebreak_opp_arrow: oppTb,
      result: me.result === "pending" ? null : me.result,
      my_set_points:
        scoring === "sets"
          ? m.status === "complete" && setTb
            ? (me.final_score ?? myPts)
            : myPts
          : me.final_score || 0,
      opp_set_points:
        scoring === "sets"
          ? m.status === "complete" && setTb
            ? (opp?.final_score ?? oppPts)
            : oppPts
          : opp?.final_score || 0,
      current_set: current,
      sets,
      first_to_act: waiting ? null : m.first_to_act,
      judge_status: judge,
      opp_current_set_arrows:
        scoring === "sets" && !setTb && theirRows.length
          ? [0, 1, 2].map(
              (i) =>
                theirRows.find((a) => a.arrow_index % 10 === i)?.value ?? null,
            )
          : null,
      tiebreak_match_id: tbRequired ? child.id : null,
      set_tiebreak: setTb,
      tiebreak_round: tbRequired
        ? child.tiebreak_round
        : setTb && m.status !== "complete"
          ? m.tiebreak_round
          : null,
    };
  }
  async active(uid) {
    const rows = await this.db.all(
      "SELECT m.id FROM matches m JOIN match_participants p ON p.match_id=m.id WHERE p.user_id=? AND p.is_bot=? AND m.status!='complete' AND m.parent_match_id IS NULL ORDER BY m.created_at DESC",
      [uid, false],
    );
    const result = [];
    for (const row of rows) {
      const s = await this.status(row.id, uid),
        m = await this.match(row.id, uid),
        [me, opp] = this.pair(m, uid),
        c = m.challenge;
      if (m.status === "complete" || !opp) continue;
      result.push({
        match_id: m.id,
        challenge_id: m.challenge_id,
        opponent_name: await this.name(opp.user_id),
        opponent_id: opp.user_id,
        scoring: c?.scoring || "total",
        distance: c?.distance || "30m",
        arrow_count: c?.arrow_count ?? (c?.scoring === "sets" ? null : 18),
        match_type: c?.match_type || "live",
        discipline: c?.discipline || "target",
        is_creator: me.is_creator,
        first_to_act: m.first_to_act,
        challenge_kind: c?.challenge_kind || "normal",
        parent_match_id: null,
        tiebreak_required: s.scoring === "tiebreak" || s.set_tiebreak,
        tiebreak_match_id: s.tiebreak_match_id,
      });
    }
    return result;
  }
  async dashboard(uid) {
    const result = [],
      seen = new Set();
    for (const row of await this.active(uid)) {
      const m = await this.match(row.match_id),
        c = m.challenge;
      if (!c || seen.has(c.id)) continue;
      seen.add(c.id);
      const {
        match_id,
        opponent_name,
        opponent_id,
        is_creator,
        tiebreak_required,
        tiebreak_match_id,
      } = row;
      result.push(
        await this.challengeOut(c, {
          match_id,
          opponent_name,
          opponent_id,
          is_creator,
          tiebreak_required,
          tiebreak_match_id,
          rematch_pending:
            c.challenge_kind === "rematch" && m.status === "waiting",
          is_rematch: c.challenge_kind === "rematch" && m.status === "waiting",
        }),
      );
    }
    const waiting = await this.db.all(
      "SELECT * FROM challenges WHERE creator_id=? AND challenge_kind='normal' AND is_active=? ORDER BY created_at DESC",
      [uid, true],
    );
    for (const ch of waiting.map(decode))
      if (!seen.has(ch.id) && (await this.profile(uid)))
        result.push(await this.challengeOut(ch));
    return result;
  }
  async forfeit(id, uid) {
    let m = await this.match(id, uid);
    if (m.status === "complete") fail(400, "Match already completed");
    if (m.status !== "active") fail(409, "Match is not active");
    const [, opp] = this.pair(m, uid),
      child = await this.child(m);
    if (child && child.status !== "complete")
      await this.finish(child, opp?.user_id);
    else await this.finish(m, opp?.user_id);
    if (opp)
      this.notify(opp.user_id, {
        type: "opponent_forfeited",
        match_id: m.parent_match_id || m.id,
        opponent_name: await this.name(uid),
      });
    return { status: "forfeited", match_id: id };
  }
  async rematch(id, uid, action) {
    let m = await this.match(id, uid);
    if (!action) {
      // A shoot-off child has one arrow. Only its main match can have a rematch.
      if (m.parent_match_id) fail(409, "Use the main match for a rematch");
      if (m.status !== "complete") fail(400, "Match is not complete yet");
      const [, opp] = this.pair(m, uid),
        c = m.challenge;
      if (!opp) fail(400, "No opponent to rematch");
      if (m.rematch_status === "proposed")
        fail(400, "Rematch already proposed");
      if (!c) fail(400, "Cannot rematch — original challenge config missing");
      await this.capacity([uid, opp.user_id]);
      const ch = await this.newChallenge(uid, {
        challenge_kind: "rematch",
        match_type: "live",
        discipline: c.discipline,
        scoring: c.scoring,
        distance: c.distance,
        arrow_count: c.arrow_count,
        is_private: true,
      });
      const next = await this.newMatch(ch, [uid, opp.user_id], {
        status: "waiting",
        rematch_of_match_id: m.id,
      });
      await this.db.update("matches", m.id, {
        rematch_status: "proposed",
        rematch_proposed_by: uid,
      });
      this.notify(opp.user_id, {
        type: "rematch_proposed",
        match_id: next.id,
        original_match_id: m.id,
        challenge_id: ch.id,
        proposed_by: await this.name(uid),
        scoring: c.scoring,
        distance: c.distance,
        arrow_count: c.arrow_count,
        match_type: ch.match_type,
      });
      return {
        status: "proposed",
        new_match_id: next.id,
        new_challenge_id: ch.id,
      };
    }
    // Resolve original IDs, including an accepted rematch that later completed.
    if (m.status === "complete" || m.challenge?.challenge_kind !== "rematch") {
      const ids = m.participants
        .map((p) => p.user_id)
        .sort()
        .join();
      const candidates = await this.db.all(
        "SELECT m.id FROM matches m JOIN challenges c ON c.id=m.challenge_id WHERE m.status='waiting' AND c.challenge_kind='rematch' ORDER BY m.created_at DESC",
      );
      const linked = [],
        legacy = [];
      for (const row of candidates) {
        const n = await this.match(row.id);
        if (
          n.participants
            .map((p) => p.user_id)
            .sort()
            .join() === ids
        ) {
          if (n.rematch_of_match_id === m.id) linked.push(n);
          else if (!n.rematch_of_match_id) legacy.push(n);
        }
      }
      let found = linked[0];
      if (linked.length > 1) fail(409, "Ambiguous rematch proposal");
      if (!found && legacy.length) {
        const originals = await this.proposalSources(legacy[0]);
        if (
          legacy.length !== 1 ||
          originals.length !== 1 ||
          originals[0].id !== m.id
        )
          fail(409, "Ambiguous legacy rematch proposal");
        found = legacy[0];
        await this.db.update("matches", found.id, {
          rematch_of_match_id: m.id,
        });
        found.rematch_of_match_id = m.id;
      }
      if (!found) fail(400, "Not a pending rematch");
      m = found;
    }
    const [me, opp] = this.pair(m, uid),
      c = m.challenge;
    if (!me) fail(403, "Not your match");
    if (m.status !== "waiting") fail(400, "Rematch is not pending");
    if (action === "cancel" ? !me.is_creator : me.is_creator)
      fail(
        403,
        action === "cancel"
          ? "Only the proposer can cancel this rematch"
          : `The proposer cannot ${action} their own rematch`,
      );
    const payload = {
      match_id: m.id,
      challenge_id: c.id,
      scoring: c.scoring,
      distance: c.distance,
      arrow_count: c.arrow_count,
      match_type: c.match_type,
    };
    if (action === "accept") {
      await this.capacity([uid, opp.user_id], m.id);
      await this.db.update("matches", m.id, { status: "active" });
      await this.db.update("challenges", c.id, { is_active: false });
      this.notify(opp.user_id, {
        type: "rematch_accepted",
        opponent_name: await this.name(uid),
        ...payload,
      });
      this.notify(uid, {
        type: "match_ready",
        opponent_name: await this.name(opp.user_id),
        ...payload,
      });
      return {
        status: "accepted",
        new_match_id: m.id,
        new_challenge_id: c.id,
        opponent_name: await this.name(opp.user_id),
        scoring: c.scoring,
        distance: c.distance,
        arrow_count: c.arrow_count,
        match_type: c.match_type,
      };
    }
    let sourceId = m.rematch_of_match_id;
    if (!sourceId) {
      const sources = await this.proposalSources(m);
      if (sources.length > 1) fail(409, "Ambiguous legacy rematch proposal");
      sourceId = sources[0]?.id;
    }
    if (sourceId)
      await this.db.update("matches", sourceId, {
        rematch_status: null,
        rematch_proposed_by: null,
      });
    for (const p of m.participants) {
      await this.db.run("DELETE FROM arrow_scores WHERE participant_id=?", [
        p.id,
      ]);
      await this.db.run("DELETE FROM match_participants WHERE id=?", [p.id]);
    }
    await this.db.run("DELETE FROM matches WHERE id=?", [m.id]);
    await this.db.run("DELETE FROM challenges WHERE id=?", [c.id]);
    if (opp)
      this.notify(opp.user_id, {
        type: action === "cancel" ? "rematch_cancelled" : "rematch_declined",
        match_id: m.id,
        [action === "cancel" ? "cancelled_by" : "declined_by"]:
          await this.name(uid),
      });
    return { status: action === "cancel" ? "cancelled" : "declined" };
  }
  async proposalSources(rematch) {
    const proposer = rematch.participants.find((p) => p.is_creator)?.user_id;
    const ids = rematch.participants
      .map((p) => p.user_id)
      .sort()
      .join();
    const sources = [];
    for (const row of await this.db.all(
      "SELECT id FROM matches WHERE status='complete' AND rematch_status='proposed' AND rematch_proposed_by=?",
      [proposer],
    )) {
      const original = await this.match(row.id);
      if (
        original.participants
          .map((p) => p.user_id)
          .sort()
          .join() === ids
      )
        sources.push(original);
    }
    return sources;
  }
}
