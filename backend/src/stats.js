import { decode } from "./db.js";
// Match Python's round-to-even rule for rating values at exact half points.
export function roundEven(value, digits = 0) {
  const scale = 10 ** digits,
    v = value * scale,
    floor = Math.floor(v);
  return (v - floor === 0.5 ? floor + (floor % 2) : Math.round(v)) / scale;
}
export async function ranking(domain, bow) {
  const rows = await domain.db.all(
    "SELECT p.*,c.scoring,c.arrow_count FROM match_participants p JOIN matches m ON m.id=p.match_id JOIN challenges c ON c.id=m.challenge_id WHERE p.result!='pending' AND m.status='complete' AND m.parent_match_id IS NULL AND p.is_bot=? AND c.challenge_kind='normal' ORDER BY m.completed_at,m.created_at,m.id,p.submitted_at",
    [false],
  );
  const stats = new Map();
  for (const p of rows) {
    const s = stats.get(p.user_id) || {
      rating: 0,
      wins: 0,
      matches_played: 0,
      total: 0,
      count: 0,
      current: 0,
      win_streak: 0,
    };
    stats.set(p.user_id, s);
    s.matches_played++;
    s.rating += 10;
    if (p.final_score != null) {
      s.total += p.final_score;
      s.count++;
    }
    if (p.result === "win") {
      s.wins++;
      s.current++;
      s.win_streak = Math.max(s.win_streak, s.current);
      s.rating += 100 + Math.min(s.current, 5) * 10;
    } else {
      s.current = 0;
      if (p.result === "draw") s.rating += 40;
    }
    if (p.scoring === "total" && p.arrow_count && p.final_score != null)
      s.rating += roundEven(
        Math.max(0, Math.min(1, p.final_score / (p.arrow_count * 10))) * 25,
      );
  }
  const result = [];
  for (const [uid, s] of stats) {
    const p = await domain.profile(uid);
    if (!p || (bow && p.bow_type !== bow)) continue;
    result.push({
      user_id: uid,
      name: p.name,
      bow_type: p.bow_type,
      rating: s.rating,
      wins: s.wins,
      matches_played: s.matches_played,
      avg_score: roundEven(s.count ? s.total / s.count : 0, 1),
      win_streak: s.win_streak,
    });
  }
  result.sort(
    (a, b) =>
      b.rating - a.rating ||
      b.wins - a.wins ||
      b.win_streak - a.win_streak ||
      b.avg_score - a.avg_score ||
      b.matches_played - a.matches_played ||
      (a.user_id < b.user_id ? -1 : 1),
  );
  return result.map((r, i) => ({ rank: i + 1, ...r }));
}
export async function history(domain, uid, limit) {
  const rows = await domain.db.all(
    "SELECT p.* FROM match_participants p JOIN matches m ON m.id=p.match_id LEFT JOIN challenges c ON c.id=m.challenge_id WHERE p.user_id=? AND p.result!='pending' AND m.status='complete' AND m.parent_match_id IS NULL AND (c.challenge_kind IS NULL OR c.challenge_kind!='tiebreak') ORDER BY m.completed_at DESC NULLS LAST,m.created_at DESC,m.id DESC LIMIT ?",
    [uid, limit],
  );
  const result = [];
  for (const p of rows.map(decode)) {
    const m = await domain.match(p.match_id),
      [, opp] = domain.pair(m, uid),
      c = m.challenge;
    if (!opp) continue;
    const tb =
      p.final_score != null && p.final_score === opp.final_score
        ? await domain.child(m)
        : null;
    const [a, b] = tb ? domain.pair(tb, uid) : [];
    result.push({
      match_id: m.id,
      opponent_name: await domain.name(opp.user_id, "Unknown"),
      distance: c?.distance || "—",
      scoring: c?.scoring || "total",
      arrow_count: c?.arrow_count ?? null,
      my_score: p.final_score,
      opponent_score: opp.final_score,
      tiebreak_my_arrow:
        tb?.status === "complete" ? (a?.final_score ?? null) : null,
      tiebreak_opp_arrow:
        tb?.status === "complete" ? (b?.final_score ?? null) : null,
      result: p.result,
      date: m.completed_at || p.submitted_at || m.created_at,
    });
  }
  return result;
}
export async function achievements(domain, uid) {
  const rows = await domain.db.all(
    "SELECT p.result FROM match_participants p JOIN matches m ON m.id=p.match_id LEFT JOIN challenges c ON c.id=m.challenge_id WHERE p.user_id=? AND p.result!='pending' AND m.status='complete' AND m.parent_match_id IS NULL AND (c.challenge_kind IS NULL OR c.challenge_kind!='tiebreak') ORDER BY m.completed_at DESC NULLS LAST,m.created_at DESC,m.id DESC",
    [uid],
  );
  let current = 0,
    best = 0;
  for (const p of rows) {
    current = p.result === "win" ? current + 1 : 0;
    best = Math.max(best, current);
  }
  return [
    ["streak_5", "🔥", "5 Win Streak", best >= 5],
    ["streak_10", "⚡", "10 Win Streak", best >= 10],
    ["streak_25", "👑", "25 Win Streak", best >= 25],
    ["matches_10", "🎯", "10 Matches", rows.length >= 10],
    ["matches_50", "🏹", "50 Matches", rows.length >= 50],
    ["matches_100", "🌟", "100 Matches", rows.length >= 100],
  ].map(([id, icon, label, earned]) => ({ id, icon, label, earned }));
}
