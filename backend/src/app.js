import express from "express";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { backendDir, loadConfig } from "./config.js";
import { openDatabase, decode, encode, enums, now } from "./db.js";
import { migrate, verifySchema } from "./migrate.js";
import { Domain } from "./domain.js";
import { Realtime } from "./realtime.js";
import { expire } from "./expiry.js";
import { schemas, parse, rejectNul, fail, HttpError } from "./validation.js";
import {
  currentUser,
  tokens,
  tokenUser,
  hashPassword,
  verifyPassword,
  unknownUserHash,
  RateLimiter,
  createReset,
  sendResetEmail,
  resetHash,
  acceptsToken,
} from "./security.js";
import { ranking, history, achievements } from "./stats.js";

const DISTANCES = ["18m", "25m", "30m", "50m", "60m", "70m", "90m"];

export async function createApplication({
  config = loadConfig(),
  database,
  mailer = sendResetEmail,
  background = true,
} = {}) {
  const c = config,
    db = database || (await openDatabase(c.DATABASE_URL));
  try {
    await migrate(db);
    await verifySchema(db);
  } catch (error) {
    if (!database) await db.close();
    throw error;
  }
  const app = express(),
    server = createServer(app),
    realtime = new Realtime(server, db, c),
    limiter = new RateLimiter(c);
  app.disable("x-powered-by");
  // Zero hops ignores forwarding headers. A hosting proxy needs its exact hop count.
  app.set("trust proxy", c.TRUST_PROXY_HOPS || false);
  app.use((req, res, next) => {
    res.set({
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    });
    if (c.CORS_ORIGINS.includes(req.headers.origin)) {
      res.set({
        "Access-Control-Allow-Origin": req.headers.origin,
        "Access-Control-Allow-Credentials": "true",
        "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS",
        "Access-Control-Allow-Headers": "Authorization,Content-Type",
      });
      res.vary("Origin");
    }
    if (req.method === "OPTIONS") {
      res.sendStatus(204);
      return;
    }
    next();
  });
  app.use(express.json({ limit: "128kb" }));
  const route = (
    method,
    path,
    auth,
    handler,
    { rate = false, status = 200, prepare } = {},
  ) =>
    app[method](path, async (req, res, next) => {
      try {
        if (rate)
          limiter.check(req.ip, req.path === "/api/guest");
        rejectNul(req.params);
        // Slow work, such as password hashing, must not hold the serial queue.
        const prepared = await prepare?.(req);
        const events = [];
        // Keep reads and writes in the same serial transaction boundary.
        const result = await db.transaction(async (tx) => {
          const user = auth
            ? await currentUser(req, tx, c, auth === "optional")
            : null;
          return handler({
            req,
            user,
            tx,
            d: new Domain(tx, events),
            prepared,
          });
        });
        realtime.dispatch(events);
        res.status(status);
        if (status === 204) res.end();
        else res.json(result);
      } catch (error) {
        next(error);
      }
    });
  route("get", "/health", false, async ({ tx }) => {
    await tx.get("SELECT 1");
    return { status: "ok", version: c.VERSION };
  });
  route(
    "post",
    "/api/guest",
    false,
    async ({ tx }) => {
      const user = await tx.insert("users", {
        id: `AM-${Date.now().toString(36).toUpperCase()}-${randomBytes(6).toString("hex").toUpperCase()}`,
        email: null,
        hashed_password: null,
        is_guest: true,
        created_at: now(),
        last_seen: now(),
      });
      const { is_guest, ...result } = tokens(user, c);
      return result;
    },
    { rate: true },
  );
  route(
    "post",
    "/api/auth/register",
    "optional",
    async ({ user, tx, prepared: { body, hash } }) => {
      if (
        await tx.get("SELECT id FROM users WHERE LOWER(email)=LOWER(?)", [
          body.email,
        ])
      )
        fail(400, "Email already registered");
      let target;
      if (body.existing_user_id) {
        if (!user)
          fail(401, "Authenticate as the guest session to link an account");
        if (user.id !== body.existing_user_id)
          fail(403, "Guest session does not match the requested user");
        if (!user.is_guest || user.email || user.hashed_password)
          fail(400, "Only an unregistered guest can be upgraded");
        target = {
          ...user,
          email: body.email,
          hashed_password: hash,
          is_guest: false,
        };
        await tx.update("users", user.id, {
          email: target.email,
          hashed_password: target.hashed_password,
          is_guest: false,
          last_seen: now(),
        });
      } else
        target = await tx.insert("users", {
          id: `AM-${Date.now().toString(36).toUpperCase()}-${randomBytes(6).toString("hex").toUpperCase()}`,
          email: body.email,
          hashed_password: hash,
          is_guest: false,
          created_at: now(),
          last_seen: now(),
        });
      return tokens(target, c);
    },
    {
      rate: true,
      prepare: async (req) => {
        const body = parse(schemas.register, req.body);
        return { body, hash: await hashPassword(body.password) };
      },
    },
  );
  route(
    "post",
    "/api/auth/login",
    false,
    async ({ tx, prepared }) => {
      const user = await tx.get("SELECT * FROM users WHERE id=?", [
        prepared.id,
      ]);
      // The password can change between the check and this transaction.
      if (user?.hashed_password !== prepared.hash)
        fail(401, "Invalid credentials");
      await tx.update("users", user.id, { last_seen: now() });
      return tokens(user, c);
    },
    {
      rate: true,
      prepare: async (req) => {
        const body = parse(schemas.login, req.body);
        const user = await db.transaction(
          async (tx) =>
            (await tx.get("SELECT * FROM users WHERE email=?", [body.email])) ||
            (await tx.get("SELECT * FROM users WHERE LOWER(email)=LOWER(?)", [
              body.email,
            ])),
        );
        // Unknown accounts take the same time as known accounts.
        const valid = await verifyPassword(
          body.password,
          user?.hashed_password || unknownUserHash,
        );
        if (!valid || !user?.hashed_password) fail(401, "Invalid credentials");
        return { id: user.id, hash: user.hashed_password };
      },
    },
  );
  // The response does not wait for the account search or the email. Its time must
  // not show if an account exists. The email leaves after the transaction commits.
  let recovery = Promise.resolve();
  const recover = async (email) => {
    try {
      const reset = await db.transaction(async (tx) => {
        const user = await tx.get("SELECT * FROM users WHERE LOWER(email)=?", [
          email.toLowerCase(),
        ]);
        if (!user || user.is_guest || !user.hashed_password) return null;
        return { email: user.email, url: await createReset(tx, user, c) };
      });
      if (reset) await mailer(reset.email, reset.url, c);
    } catch (error) {
      console.error(`Password recovery failed: ${error.constructor.name}`);
    }
  };
  app.post("/api/auth/forgot-password", async (req, res, next) => {
    try {
      if (!c.PASSWORD_RESET_ENABLED) fail(503, "Password recovery is unavailable");
      limiter.check(req.ip);
      const body = parse(schemas.forgot, req.body);
      res.json({
        message:
          "If an account exists for this email, a password reset link has been sent.",
      });
      recovery = Promise.all([recovery, recover(body.email)]).then(() => {});
    } catch (error) {
      next(error);
    }
  });
  route(
    "post",
    "/api/auth/reset-password",
    false,
    async ({ tx, d, prepared: { body, hash } }) => {
      const time = now();
      const reset = await tx.get(
        "SELECT * FROM password_reset_tokens WHERE token_hash=? AND used_at IS NULL AND expires_at>?",
        [resetHash(body.token), time],
      );
      if (!reset) fail(400, "Reset link is invalid or expired");
      const user = await tx.get("SELECT * FROM users WHERE id=?", [
        reset.user_id,
      ]);
      if (!user || user.is_guest || !user.email)
        fail(400, "Reset link is invalid or expired");
      await tx.update("users", user.id, {
        hashed_password: hash,
        is_guest: false,
        last_seen: time,
        credential_version: (user.credential_version ?? 0) + 1,
      });
      await tx.run(
        "UPDATE password_reset_tokens SET used_at=? WHERE user_id=? AND used_at IS NULL",
        [time, user.id],
      );
      d.events.push({ revoke: user.id });
      return { message: "Your password has been reset. You can now sign in." };
    },
    {
      rate: true,
      prepare: async (req) => {
        if (!c.PASSWORD_RESET_ENABLED)
          fail(503, "Password recovery is unavailable");
        const body = parse(schemas.reset, req.body);
        return { body, hash: await hashPassword(body.password) };
      },
    },
  );
  route("post", "/api/auth/refresh", false, async ({ req, tx }) => {
    const body = parse(schemas.refresh, req.body),
      uid = tokenUser(body.refresh_token, c, "refresh");
    if (!uid) fail(401, "Invalid refresh token");
    const user = await tx.get("SELECT * FROM users WHERE id=?", [uid]);
    if (!user) fail(404, "User not found");
    if (!(await acceptsToken(body.refresh_token, user, c, "refresh")))
      fail(401, "Invalid refresh token");
    return tokens(user, c);
  });
  route("get", "/api/auth/me", true, async ({ user }) => ({
    user_id: user.id,
    email: user.email,
    is_guest: user.is_guest,
    created_at: user.created_at,
  }));
  route("get", "/api/profile", true, async ({ user, d }) => {
    const p = await d.profile(user.id);
    if (!p) fail(404, "Profile not found");
    return p;
  });
  route("get", "/api/profile/:uid", false, async ({ req, d }) => {
    const p = await d.profile(req.params.uid);
    if (!p) fail(404, "Profile not found");
    return p;
  });
  route("put", "/api/profile", true, async ({ req, user, tx, d }) => {
    const body = parse(schemas.profile, req.body),
      data = { ...body, updated_at: now() };
    if (await d.profile(user.id))
      await tx.update("profiles", user.id, data, "user_id");
    else await tx.insert("profiles", { user_id: user.id, ...data });
    return d.profile(user.id);
  });
  route("get", "/api/challenges", true, async ({ req, user, tx, d }) => {
    const limit = queryLimit(req, 50, 100),
      filters = new URLSearchParams(req.url.split("?")[1] || "");
    const country = filters.get("country");
    rejectNul(country);
    const where = ["c.is_active=?", "c.is_private=?", "c.creator_id!=?"],
      params = [true, false, user.id];
    for (const [key, column, allowed] of [
      ["skill", "skill_level", Object.values(enums.skill_level)],
      ["gender", "gender", Object.values(enums.gender)],
      ["bow", "bow_type", Object.values(enums.bow_type)],
      ["dist", "distance", DISTANCES],
    ]) {
      if (!filters.has(key)) continue;
      // PostgreSQL rejects an unknown enum label. An unknown value matches nothing.
      const values = filters.getAll(key).filter((v) => allowed.includes(v));
      if (!values.length) return [];
      where.push(
        `${key === "dist" ? "c" : "p"}.${column} IN (${values.map(() => "?")})`,
      );
      params.push(...values.map((v) => encode({ [column]: v })[column]));
    }
    if (country) {
      where.push("p.country=?");
      params.push(country);
    }
    const rows = await tx.all(
        `SELECT c.* FROM challenges c JOIN profiles p ON p.user_id=c.creator_id WHERE ${where.join(" AND ")} ORDER BY c.created_at DESC LIMIT ?`,
        [...params, limit],
      ),
      result = [];
    for (const row of rows) result.push(await d.challengeOut(decode(row)));
    return result;
  });
  route("get", "/api/challenges/mine", true, async ({ user, tx, d }) => {
    const rows = await tx.all(
      "SELECT * FROM challenges c WHERE creator_id=? AND (is_active=? OR EXISTS (SELECT id FROM matches m WHERE m.challenge_id=c.id AND m.status!='complete')) ORDER BY created_at DESC",
      [user.id, true],
    );
    return Promise.all(rows.map((row) => d.challengeOut(decode(row))));
  });
  route("get", "/api/challenges/:id", false, async ({ req, d }) =>
    d.challengeOut(await d.challenge(req.params.id)),
  );
  route("post", "/api/challenges", true, async ({ req, user, d }) => {
    if (!(await d.profile(user.id)))
      fail(400, "Complete your profile before creating challenges");
    const body = parse(schemas.challenge, req.body);
    if (!DISTANCES.includes(body.distance)) fail(400, "Invalid distance");
    if (
      body.scoring === "total" &&
      (body.arrow_count == null ||
        body.arrow_count < 3 ||
        body.arrow_count > 360)
    )
      fail(400, "Arrow count must be 3–360 for total scoring");
    if (body.match_type === "scheduled" && !body.deadline)
      fail(400, "Deadline required for scheduled challenges");
    if (body.invite_message?.length > 200)
      fail(400, "Invite message max 200 characters");
    if (body.deadline) {
      const deadline = new Date(
        /Z$|[+-]\d\d:\d\d$/.test(body.deadline)
          ? body.deadline
          : `${body.deadline}Z`,
      );
      if (!(deadline.getTime() > Date.now()))
        fail(400, "Deadline must be in the future");
      if (deadline.getUTCFullYear() > 9999) fail(400, "Deadline is out of range");
      body.deadline = deadline.toISOString().replace("T", " ").replace("Z", "");
    }
    await d.challengeCapacity(user.id);
    const ch = await d.newChallenge(user.id, {
        ...body,
        arrow_count: body.scoring === "total" ? body.arrow_count : null,
      }),
      out = await d.challengeOut(ch);
    if (!ch.is_private) d.broadcast({ type: "new_challenge", challenge: out });
    return out;
  });
  route(
    "post",
    "/api/challenges/:id/join",
    true,
    async ({ req, user, tx, d }) => {
      if (!(await d.profile(user.id))) fail(400, "Complete your profile first");
      const ch = await d.challenge(req.params.id);
      if (ch.challenge_kind !== "normal")
        fail(409, "Use the match or rematch operation for this challenge");
      if (ch.discipline !== "target")
        fail(501, `Discipline '${ch.discipline}' is not yet implemented`);
      if (!ch.is_active) fail(400, "Challenge is no longer active");
      if (ch.creator_id === user.id)
        fail(400, "Cannot join your own challenge");
      if (ch.deadline && Date.parse(ch.deadline + "Z") < Date.now())
        fail(400, "Challenge deadline has passed");
      await d.capacity([ch.creator_id, user.id]);
      const m = await d.newMatch(ch, [ch.creator_id, user.id]);
      await tx.update("challenges", ch.id, { is_active: false });
      if (!ch.is_private)
        d.broadcast({ type: "challenge_removed", challenge_id: ch.id });
      d.notify(ch.creator_id, {
        type: "opponent_joined",
        match_id: m.id,
        opponent_name: await d.name(user.id),
        challenge_id: ch.id,
      });
      return {
        match_id: m.id,
        challenge_id: ch.id,
        message: "Joined successfully",
        scoring: ch.scoring,
        distance: ch.distance,
        arrow_count: ch.arrow_count,
        creator_name: await d.name(ch.creator_id),
        match_type: ch.match_type,
        discipline: ch.discipline,
      };
    },
  );
  route(
    "delete",
    "/api/challenges/:id",
    true,
    async ({ req, user, tx, d }) => {
      const ch = await d.challenge(req.params.id);
      if (ch.creator_id !== user.id) fail(403, "Not your challenge");
      const active = await tx.get(
        "SELECT m.id FROM matches m WHERE m.challenge_id=? AND m.status!='complete' AND (SELECT COUNT(*) FROM match_participants p WHERE p.match_id=m.id)>=2 LIMIT 1",
        [ch.id],
      );
      if (active)
        fail(400, "Cannot delete — a match is in progress. Forfeit first.");
      // Ratings and rematches of both players use the settings of a played challenge.
      const played = await tx.get(
        "SELECT id FROM matches WHERE challenge_id=? AND status='complete' LIMIT 1",
        [ch.id],
      );
      if (played) {
        await tx.update("challenges", ch.id, { is_active: false });
        return;
      }
      await tx.run(
        "UPDATE matches SET challenge_id=NULL WHERE challenge_id=?",
        [ch.id],
      );
      await tx.run("UPDATE challenges SET parent_id=NULL WHERE parent_id=?", [
        ch.id,
      ]);
      await tx.run("DELETE FROM challenges WHERE id=?", [ch.id]);
      if (!ch.is_private)
        d.broadcast({ type: "challenge_removed", challenge_id: ch.id });
    },
    { status: 204 },
  );
  route("get", "/api/matches/mine/active", true, ({ user, d }) =>
    d.active(user.id),
  );
  route("get", "/api/my-challenges", true, ({ user, d }) =>
    d.dashboard(user.id),
  );
  route("get", "/api/matches/:id/status", true, ({ req, user, d }) =>
    d.status(req.params.id, user.id),
  );
  route("get", "/api/matches/:id", true, async ({ req, user, d }) => {
    const m = await d.match(req.params.id, user.id),
      participants = [];
    for (const p of m.participants)
      participants.push({
        user_id: p.user_id,
        name: await d.name(p.user_id, "Unknown"),
        is_creator: p.is_creator,
        final_score: p.final_score,
        result: p.result,
        submitted_at: p.submitted_at,
      });
    return {
      id: m.id,
      challenge_id: m.challenge_id,
      status: m.status,
      participants,
      created_at: m.created_at,
      completed_at: m.completed_at,
    };
  });
  route("post", "/api/matches/:id/score", true, ({ req, user, d }) =>
    d.submitScore(req.params.id, user.id, parse(schemas.score, req.body)),
  );
  route("post", "/api/matches/:id/set", true, ({ req, user, d }) =>
    d.submitSet(req.params.id, user.id, parse(schemas.set, req.body)),
  );
  route("post", "/api/matches/:id/forfeit", true, ({ req, user, d }) =>
    d.forfeit(req.params.id, user.id),
  );
  route("post", "/api/matches/:id/rematch", true, async ({ req, user, d }) =>
    rematchResponse(await d.rematch(req.params.id, user.id)),
  );
  for (const action of ["accept", "decline", "cancel"])
    route(
      "post",
      `/api/matches/:id/rematch/${action}`,
      true,
      async ({ req, user, d }) =>
        rematchResponse(await d.rematch(req.params.id, user.id, action)),
    );
  route("get", "/api/history", true, ({ req, user, d }) =>
    history(d, user.id, queryLimit(req, 30, 1000)),
  );
  route("get", "/api/ranking", false, async ({ req, d }) =>
    (await ranking(d, req.query.bow_type)).slice(0, queryLimit(req, 50, 1000)),
  );
  route("get", "/api/ranking/me", true, async ({ user, d }) => {
    const row = (await ranking(d)).find((r) => r.user_id === user.id);
    if (!row)
      return {
        rank: 0,
        rating: 0,
        wins: 0,
        matches_played: 0,
        avg_score: 0,
        win_streak: 0,
      };
    const { user_id, name, bow_type, ...summary } = row;
    return summary;
  });
  route("get", "/api/achievements", true, ({ user, d }) =>
    achievements(d, user.id),
  );
  if (c.DEBUG) {
    const require = createRequire(import.meta.url),
      swaggerDir = resolve(
        require.resolve("swagger-ui-dist/package.json"),
        "..",
      );
    app.use(
      "/api-doc-assets",
      express.static(swaggerDir, { index: false, dotfiles: "deny" }),
    );
    app.get(["/docs", "/redoc"], (req, res) =>
      res
        .type("html")
        .send(
          `<!doctype html><html><head><title>ArrowMatch API</title><link rel="stylesheet" href="/api-doc-assets/swagger-ui.css"></head><body><div id="swagger-ui"></div><script src="/api-doc-assets/swagger-ui-bundle.js"></script><script>SwaggerUIBundle({url:'/openapi.json',dom_id:'#swagger-ui'});</script></body></html>`,
        ),
    );
    app.get("/openapi.json", (req, res) =>
      res.sendFile(resolve(backendDir, "src/openapi.json")),
    );
  }
  const frontend = resolve(backendDir, "../frontend");
  app.get(["/", "/index.html"], (req, res) =>
    res.sendFile(resolve(frontend, "index.html")),
  );
  app.use("/static", express.static(frontend, { dotfiles: "deny" }));
  app.use((req, res) => res.status(404).json({ detail: "Not Found" }));
  app.use((error, req, res, next) => {
    const status =
      error instanceof HttpError
        ? error.status
        : error.type === "entity.parse.failed"
          ? 400
          : error.type === "entity.too.large"
            ? 413
            : error.status >= 400 && error.status < 500
              ? error.status
            : req.path === "/health"
              ? 503
              : 500;
    if (status === 429) res.set("Retry-After", String(c.AUTH_RATE_WINDOW));
    if (status === 401) res.set("WWW-Authenticate", "Bearer");
    if (status >= 500 && !(error instanceof HttpError))
      console.error(
        `Request failed method=${req.method} path=${req.path} error=${error.constructor.name}`,
      );
    res.status(status).json({
      detail:
        status >= 500 && !(error instanceof HttpError)
          ? status === 503
            ? "Database unavailable"
            : "Internal server error"
          : (error.detail ?? error.message),
    });
  });
  let timer;
  if (background) {
    timer = setInterval(
      () =>
        expire(db, c, realtime).catch((e) =>
          console.error(`Expiry failed: ${e.constructor.name}`),
        ),
      c.EXPIRY_CHECK_INTERVAL_SECONDS * 1000,
    );
    timer.unref();
  }
  return {
    app,
    server,
    db,
    realtime,
    config: c,
    limiter,
    listen: async (port = 8000, host = "127.0.0.1") => {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, resolve);
      });
      return `http://${host}:${server.address().port}`;
    },
    recoveryIdle: () => recovery,
    close: async () => {
      clearInterval(timer);
      await recovery;
      await realtime.close();
      await new Promise((resolve, reject) =>
        server.close((e) =>
          e?.code === "ERR_SERVER_NOT_RUNNING"
            ? resolve()
            : e
              ? reject(e)
              : resolve(),
        ),
      );
      await db.close();
    },
  };
}
function queryLimit(req, fallback, max) {
  const value = req.query.limit == null ? fallback : Number(req.query.limit);
  if (!Number.isInteger(value) || value < 0 || value > max)
    fail(422, `limit must be an integer from 0 to ${max}`);
  return value;
}

function rematchResponse(result) {
  return {
    new_match_id: null,
    new_challenge_id: null,
    opponent_name: null,
    scoring: null,
    distance: null,
    arrow_count: null,
    match_type: null,
    ...result,
  };
}
