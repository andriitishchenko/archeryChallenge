import { Domain } from "./domain.js";
import { decode } from "./db.js";
export async function expire(db, c, realtime, time = Date.now()) {
  const events = [];
  await db.transaction(async (tx) => {
    const d = new Domain(tx, events),
      cutoff = time - c.MATCH_INACTIVITY_SECONDS * 1000;
    for (const ch of (
      await tx.all(
        "SELECT * FROM challenges WHERE is_active=? AND deadline IS NOT NULL",
        [true],
      )
    ).map(decode)) {
      if (Date.parse(ch.deadline + "Z") >= time) continue;
      const active = await tx.get(
        "SELECT id FROM matches WHERE challenge_id=? AND status!='complete' LIMIT 1",
        [ch.id],
      );
      if (active) continue;
      await tx.update("challenges", ch.id, { is_active: false });
      d.notify(ch.creator_id, {
        type: "challenge_expired",
        challenge_id: ch.id,
        reason: "No opponent joined before the deadline.",
        you_lost: false,
      });
      if (!ch.is_private)
        d.broadcast({ type: "challenge_removed", challenge_id: ch.id });
    }
    // Children are processed first so expiry can propagate a result to a parent.
    for (const row of await tx.all(
      "SELECT id FROM matches WHERE status='active' ORDER BY parent_match_id DESC NULLS LAST",
    )) {
      const m = await d.reconcile(
        await d.reconcileTotal(await d.match(row.id)),
      );
      if (
        m.status !== "active" ||
        m.participants.filter((p) => !p.is_bot).length !== 2
      )
        continue;
      const child = await d.child(m);
      if (child && child.status !== "complete") continue;
      const participants = m.participants.filter((p) => !p.is_bot),
        pending = [],
        submitted = [];
      const setMode = m.challenge?.scoring === "sets";
      let latest = Date.parse((m.last_activity_at || m.created_at) + "Z");
      if (setMode) {
        const maps = await d.setMaps(m);
        const stage = participants.every((p) => p.final_score === 5)
          ? 0
          : Math.max(
              0,
              ...Object.keys(maps[0])
                .map(Number)
                .filter((n) => n > 0 && maps[1][n] != null),
            ) + 1;
        for (const p of participants) {
          if (p.submitted_at)
            latest = Math.max(latest, Date.parse(p.submitted_at + "Z"));
          ((await d.arrows(p, stage)).length ? submitted : pending).push(p);
        }
      } else
        for (const p of participants)
          (p.submitted_at ? submitted : pending).push(p);
      const stale = !submitted.length
        ? latest < cutoff
        : pending.length &&
          submitted.every((p) => Date.parse(p.submitted_at + "Z") < cutoff);
      if (!stale) continue;
      const winner = submitted.length ? submitted[0].user_id : null;
      await d.finish(m, winner);
      for (const p of participants) {
        const lost = winner != null && p.user_id !== winner;
        d.notify(p.user_id, {
          type: "challenge_expired",
          match_id: m.parent_match_id || m.id,
          you_lost: lost,
          reason:
            winner == null
              ? "Match expired due to inactivity."
              : lost
                ? "You did not submit your score in time — forfeit."
                : "Your opponent did not submit their score in time — you win!",
        });
      }
    }
  });
  realtime.dispatch(events);
}
