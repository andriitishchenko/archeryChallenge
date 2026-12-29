import { WebSocketServer, WebSocket } from "ws";
import { randomUUID, randomInt } from "node:crypto";
import { tokenUser, acceptsToken } from "./security.js";
import { validArrow, sanitizeFilters } from "./validation.js";
import { Domain } from "./domain.js";
const PING_INTERVAL_MS = 30000;
// A token refresh or a short network change reconnects in this time.
const DISCONNECT_GRACE_MS = 5000;
const TRANSIENT_TYPES = new Set(["opp_arrow", "opponent_disconnected"]);
export class Realtime {
  constructor(server, db, c) {
    this.db = db;
    this.c = c;
    this.sockets = new Map();
    this.pending = new Map();
    this.queue = new Map();
    this.timers = new Map();
    this.absent = new Map();
    this.disconnectGrace = c.WS_DISCONNECT_GRACE_MS ?? DISCONNECT_GRACE_MS;
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 65536 });
    // A phone can lose its network without a close frame. A socket that does not
    // answer one ping is closed, and later events go to the offline queue.
    this.heartbeat = setInterval(
      () => this.checkSockets(),
      c.WS_PING_INTERVAL_MS ?? PING_INTERVAL_MS,
    );
    this.heartbeat.unref();
    server.on("upgrade", (req, socket, head) => {
      let url;
      try {
        url = new URL(req.url, "http://localhost");
      } catch {
        socket.destroy();
        return;
      }
      if (url.pathname !== "/ws/user") {
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) =>
        this.connect(ws, url.searchParams.get("token")),
      );
    });
  }
  checkSockets() {
    for (const ws of this.wss.clients) {
      if (ws.unanswered) {
        ws.terminate();
        continue;
      }
      ws.unanswered = true;
      ws.ping();
    }
  }
  log(action, uid, type = "") {
    console.info(`WS ${action} user=${uid} type=${type}`);
  }
  send(ws, event, uid) {
    if (ws?.readyState !== WebSocket.OPEN || ws.bufferedAmount > 1024 * 1024)
      return false;
    this.log("SEND", uid, event.type);
    ws.send(JSON.stringify(event), (error) => {
      if (error) this.log("SEND_FAILED", uid, event.type);
    });
    return true;
  }
  notify(uid, event) {
    if (this.send(this.sockets.get(uid), event, uid)) return;
    let messages = this.pending.get(uid) || [];
    // Only the newest transient notice per match has a use after reconnect.
    // Keep queue space for results and match changes.
    if (event.type === "opponent_disconnected" || (event.type === "opp_arrow" && event.arrows))
      messages = messages.filter(
        (e) => e.type !== event.type || e.match_id !== event.match_id,
      );
    if (messages.length >= 50 && !TRANSIENT_TYPES.has(event.type)) {
      const oldest = messages.findIndex((e) => TRANSIENT_TYPES.has(e.type));
      if (oldest >= 0) messages.splice(oldest, 1);
    }
    if (messages.length < 50) messages.push(event);
    if (!this.pending.has(uid) && this.pending.size >= 10000)
      this.pending.delete(this.pending.keys().next().value);
    this.pending.set(uid, messages);
    this.log("QUEUE", uid, event.type);
  }
  dispatch(events) {
    for (const { uid, event, broadcast, revoke } of events) {
      if (revoke) {
        this.leave(revoke);
        this.sockets.get(revoke)?.close(4001, "Session revoked");
        continue;
      }
      if (broadcast) {
        for (const [id, ws] of this.sockets) this.send(ws, event, id);
      } else this.notify(uid, event);
    }
  }
  async connect(ws, token) {
    ws.pause();
    ws.on("error", () => {});
    ws.on("pong", () => {
      ws.unanswered = false;
    });
    const uid = tokenUser(token, this.c);
    const exists =
      uid &&
      (await this.db
        .transaction(async (tx) => {
          const user = await tx.get("SELECT * FROM users WHERE id=?", [uid]);
          return (await acceptsToken(token, user, this.c)) ? user : null;
        })
        .catch(() => null));
    if (!exists) {
      ws.resume();
      ws.close(4001, "Unauthorized");
      return;
    }
    if (ws.readyState !== WebSocket.OPEN) return;
    // Register listeners before flushing any buffered client messages.
    const old = this.sockets.get(uid);
    this.sockets.set(uid, ws);
    this.clearAbsent(uid);
    if (old && old !== ws) old.close(4000, "Session replaced");
    this.log("CONNECT", uid);
    for (const event of this.pending.get(uid) || []) this.send(ws, event, uid);
    this.pending.delete(uid);
    let tail = Promise.resolve();
    let backlog = 0;
    ws.on("message", (raw, isBinary) => {
      if (backlog >= 100) {
        ws.close(1008, "Message backlog limit reached");
        return;
      }
      backlog++;
      tail = tail
        .then(() => this.message(ws, uid, raw, isBinary))
        .catch(() => this.log("HANDLER_FAILED", uid))
        .finally(() => {
          backlog--;
        });
    });
    ws.resume();
    ws.on("close", () => {
      if (this.sockets.get(uid) !== ws) return;
      this.sockets.delete(uid);
      this.leave(uid);
      this.log("DISCONNECT", uid);
      this.clearAbsent(uid);
      const timer = setTimeout(() => {
        this.absent.delete(uid);
        this.notifyDisconnect(uid);
      }, this.disconnectGrace);
      timer.unref();
      this.absent.set(uid, timer);
    });
  }
  clearAbsent(uid) {
    clearTimeout(this.absent.get(uid));
    this.absent.delete(uid);
  }
  notifyDisconnect(uid) {
    this.db
      .transaction(async (tx) =>
        tx.all(
          "SELECT m.id,p.user_id FROM matches m JOIN match_participants mine ON mine.match_id=m.id JOIN match_participants p ON p.match_id=m.id WHERE mine.user_id=? AND p.user_id!=? AND m.status='active'",
          [uid, uid],
        ),
      )
      .then((rows) => {
        if (!this.sockets.has(uid))
          for (const p of rows)
            this.notify(p.user_id, {
              type: "opponent_disconnected",
              match_id: p.id,
            });
      })
      .catch(() => {});
  }
  async message(ws, uid, raw, isBinary) {
    if (
      this.sockets.get(uid) !== ws ||
      ws.readyState !== WebSocket.OPEN ||
      isBinary ||
      raw.length > 65536
    )
      return;
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (
      !msg ||
      typeof msg !== "object" ||
      Array.isArray(msg) ||
      typeof msg.type !== "string" ||
      msg.type.length > 32
    )
      return;
    if (!["ping", "arrow", "mm_find", "mm_cancel"].includes(msg.type)) return;
    this.log("RECV", uid, msg.type);
    if (msg.type === "ping") this.send(ws, { type: "pong" }, uid);
    if (msg.type === "arrow" && validArrow(msg)) {
      const recipients = await this.db
        .transaction(async (tx) => {
          const d = new Domain(tx),
            m = await d.match(msg.match_id, uid);
          if (m.status !== "active") return [];
          return m.participants
            .filter((p) => p.user_id !== uid && !p.is_bot)
            .map((p) => p.user_id);
        })
        .catch(() => []);
      for (const id of recipients)
        this.notify(id, {
          type: "opp_arrow",
          match_id: msg.match_id,
          arrow_index: msg.arrow_index ?? null,
          value: msg.value ?? null,
          arrows: msg.arrows ?? null,
        });
    }
    if (msg.type === "mm_cancel") {
      this.leave(uid);
      this.send(ws, { type: "mm_cancelled" }, uid);
    }
    if (msg.type === "mm_find") {
      const { profile, full } = await this.db.transaction(async (tx) => {
        const d = new Domain(tx);
        return { profile: await d.profile(uid), full: await d.atCapacity(uid) };
      });
      if (this.sockets.get(uid) !== ws) return;
      const filters = sanitizeFilters(msg.filters ?? {});
      if (!profile || !filters) {
        this.send(
          ws,
          {
            type: "mm_error",
            message: !profile
              ? "Complete your profile before matchmaking."
              : "Matchmaking filters are invalid.",
          },
          uid,
        );
        return;
      }
      this.leave(uid);
      const mine = { ws, profile, filters, full };
      this.queue.set(uid, mine);
      this.send(
        ws,
        { type: "mm_status", message: "Searching for opponent…" },
        uid,
      );
      for (const [otherId, other] of this.queue) {
        if (
          otherId === uid ||
          // A user at the match limit gets the local bot and cannot cancel another search.
          mine.full ||
          other.full ||
          other.pairing ||
          !compatible(filters, other.profile) ||
          !compatible(other.filters, profile)
        )
          continue;
        mine.pairing = other.pairing = true;
        try {
          const match = await this.db.transaction(async (tx) => {
            const d = new Domain(tx);
            // The limit can be reached during the search. Do not stop the other search.
            mine.full = await d.atCapacity(uid);
            other.full = await d.atCapacity(otherId);
            if (mine.full || other.full) return null;
            // One of them cancelled or disconnected before this transaction.
            if (this.queue.get(uid) !== mine || this.queue.get(otherId) !== other)
              return null;
            const settings =
              profile.bow_type === other.profile.bow_type
                ? quickSettings(profile.bow_type)
                : { scoring: "total", arrow_count: 18 };
            const ch = await d.newChallenge(otherId, {
              ...settings,
              match_type: "live",
              discipline: "target",
              distance: "30m",
              is_private: true,
              is_active: false,
            });
            return d.newMatch(ch, [otherId, uid]);
          });
          if (!match) {
            mine.pairing = other.pairing = false;
            // The wait ended while this pair was checked.
            if (other.expired) this.matchBot(otherId, other);
            if (this.queue.get(uid) !== mine) return;
            continue;
          }
          this.leave(uid);
          this.leave(otherId);
          const payload = {
            type: "mm_matched",
            match_id: match.id,
            challenge_id: match.challenge_id,
            scoring: match.challenge.scoring,
            arrow_count: match.challenge.arrow_count,
            distance: match.challenge.distance,
            is_bot: false,
          };
          // The match is stored. Queue the event if a socket closed during pairing.
          this.notify(uid, { ...payload, opponent: other.profile });
          this.notify(otherId, { ...payload, opponent: profile });
        } catch (error) {
          this.leave(uid);
          this.leave(otherId);
          for (const [id, socket] of [
            [uid, ws],
            [otherId, other.ws],
          ])
            this.send(
              socket,
              {
                type: "mm_error",
                message: error.status
                  ? error.message
                  : "Could not create match",
              },
              id,
            );
        }
        return;
      }
      const timer = setTimeout(() => {
        if (this.timers.get(uid) !== timer || this.queue.get(uid) !== mine)
          return;
        if (mine.pairing) mine.expired = true;
        else this.matchBot(uid, mine);
      }, this.c.BOT_WAIT_SECONDS * 1000);
      timer.unref();
      this.timers.set(uid, timer);
    }
  }
  matchBot(uid, entry) {
    if (this.queue.get(uid) !== entry) return;
    const { ws, profile } = entry;
    this.leave(uid);
    const names = [
      "SilentNock",
      "ForestGhost",
      "IronBrace",
      "StormRelease",
      "QuietArrow",
      "TitanDraw",
      "GoldenQuill",
      "SteelWrist",
      "SwiftFlight",
      "OakStave",
      "MistBow",
      "StormArrow_7",
      "ClearEye_X",
      "AutoNock_3",
      "QuantumFlight",
      "TargetBot_Alpha",
    ];
    this.send(
      ws,
      {
        type: "mm_matched",
        match_id: randomUUID(),
        is_bot: true,
        opponent: {
          user_id: `bot-${randomUUID()}`,
          name: names[randomInt(names.length)],
          gender: randomInt(2) ? "Male" : "Female",
          age: "21–49",
          bow_type: profile.bow_type,
          skill_level: profile.skill_level,
          country: [
            "USA",
            "Germany",
            "Japan",
            "UK",
            "Australia",
            "Netherlands",
            "France",
            "South Korea",
            "Canada",
            "Italy",
            "Spain",
          ][randomInt(11)],
        },
      },
      uid,
    );
  }
  leave(uid) {
    this.queue.delete(uid);
    clearTimeout(this.timers.get(uid));
    this.timers.delete(uid);
  }
  async close() {
    clearInterval(this.heartbeat);
    for (const uid of this.timers.keys()) this.leave(uid);
    for (const ws of this.wss.clients) ws.terminate();
    await new Promise((resolve) => this.wss.close(resolve));
    // Closed sockets start these timers. The server is stopping.
    for (const uid of [...this.absent.keys()]) this.clearAbsent(uid);
  }
}
export const quickSettings = (bow) =>
  bow === "Compound"
    ? { scoring: "total", arrow_count: 15 }
    : bow === "Recurve"
      ? { scoring: "sets", arrow_count: null }
      : { scoring: "total", arrow_count: 18 };
function compatible(filters, profile) {
  return (
    Object.entries({
      skill: "skill_level",
      gender: "gender",
      bow: "bow_type",
    }).every(
      ([k, p]) => !filters[k]?.length || filters[k].includes(profile[p]),
    ) &&
    (!filters.country || filters.country === profile.country)
  );
}
