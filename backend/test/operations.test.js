import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../src/db.js";
import { migrate, verifySchema } from "../src/migrate.js";
import { loadConfig } from "../src/config.js";
import { RateLimiter } from "../src/security.js";
import { createApplication } from "../src/app.js";
import { fixture, series, socket } from "./helpers.js";
import { expire } from "../src/expiry.js";
import { Domain } from "../src/domain.js";
const production = {
  APP_ENV: "production",
  SECRET_KEY: "3f7b1d9e2c6a4b8f0e5d7c1a9b3f6e2d8c4a1b7f0e5d9c3a",
  DATABASE_URL:
    "postgresql://arrow:secret@db.example/arrowmatch?sslmode=verify-full",
  APP_BASE_URL: "https://arrowmatch.com",
  CORS_ORIGINS: "https://arrowmatch.com",
  SMTP_HOST: "smtp.arrowmatch.com",
  EMAIL_FROM: "noreply@arrowmatch.com",
};

test("hosting DB variables use TLS, encoded credentials, and an explicit schema", () => {
  const env = { ...production, APP_ENV: undefined, NODE_ENV: "production", DATABASE_URL: undefined,
    DB_HOST: "db.arrowmatch.com", DB_PORT: "5432", DB_NAME: "arrowmatch_app",
    DB_USER: " arrowmatch_app ", DB_PASSWORD: "p@ss:/#?%word", DB_SCHEMA: "match" };
  const config = loadConfig(env);
  const url = new URL(config.DATABASE_URL);
  assert.equal(config.APP_ENV, "production");
  assert.equal(url.hostname, env.DB_HOST);
  assert.equal(decodeURIComponent(url.password), env.DB_PASSWORD);
  assert.equal(url.username, "arrowmatch_app");
  assert.throws(() => loadConfig({ ...env, DB_USER: " " }), /DB_USER/);
  assert.equal(url.pathname, "/arrowmatch_app");
  assert.equal(url.searchParams.get("sslmode"), "verify-full");
  assert.equal(url.searchParams.get("options"), "-c search_path=match");
  for (const DB_SCHEMA of ["match,public", "match;DROP SCHEMA public", "UPPER"])
    assert.throws(() => loadConfig({ ...env, DB_SCHEMA }), /DB_SCHEMA/);
  for (const DB_PASSWORD of ["", "<pass>"])
    assert.throws(() => loadConfig({ ...env, DB_PASSWORD }), /DB_PASSWORD/);
  assert.throws(() => loadConfig({ ...env, DB_PORT: "5432x" }), /DB_PORT/);
  assert.equal(loadConfig({ ...production, DB_HOST: "ignored" }).DATABASE_URL, production.DATABASE_URL);
  assert.equal(loadConfig({ ...production, NODE_ENV: "test" }).APP_ENV, "production");
});

test("safe production settings and same-origin mode are accepted", () => {
  assert.equal(loadConfig(production).APP_ENV, "production");
  assert.deepEqual(
    loadConfig({ ...production, CORS_ORIGINS: "" }).CORS_ORIGINS,
    [],
  );
});

test("production without mail requires explicit password recovery disablement", () => {
  const env = { ...production, SMTP_HOST: "", EMAIL_FROM: "", PASSWORD_RESET_ENABLED: "false" };
  assert.equal(loadConfig(env).PASSWORD_RESET_ENABLED, false);
  assert.throws(() => loadConfig({ ...env, PASSWORD_RESET_ENABLED: "true" }), /SMTP_HOST.*EMAIL_FROM/);
  assert.throws(() => loadConfig({ ...env, SECRET_KEY: "weak" }), /SECRET_KEY/);
  assert.throws(() => loadConfig({ ...env, APP_BASE_URL: "http://localhost" }), /APP_BASE_URL/);
  assert.throws(() => loadConfig({ ...env, PASSWORD_RESET_ENABLED: "invalid" }), /PASSWORD_RESET_ENABLED/);
});
for (const [key, value] of [
  ["SECRET_KEY", "a".repeat(48)],
  ["DATABASE_URL", "sqlite:///:memory:"],
  ["DATABASE_URL", "postgresql://arrow:secret@db.example/arrowmatch"],
  ["DEBUG", "true"],
  ["APP_BASE_URL", "http://localhost:8000"],
  ["CORS_ORIGINS", "https://arrowmatch.com/"],
  ["CORS_ORIGINS", "*"],
  ["SMTP_HOST", ""],
  ["SMTP_USE_TLS", "false"],
  ["EMAIL_FROM", "noreply@arrowmatch.local"],
  ["SMTP_USERNAME", "arrow"],
  ["ACCESS_TOKEN_EXPIRE_MINUTES", "0"],
  ["BOT_WAIT_SECONDS", "-1"],
])
  test(`production rejects ${key}=${value}`, () =>
    assert.throws(
      () => loadConfig({ ...production, [key]: value }),
      new RegExp(key === "DATABASE_URL" ? "DATABASE_URL" : key),
    ));

test("rate-limit store has fixed capacity and expired buckets are removed", () => {
  const c = loadConfig({
      APP_ENV: "test",
      AUTH_RATE_LIMIT: "1",
      AUTH_RATE_WINDOW: "1",
    }),
    r = new RateLimiter(c, 2);
  for (const ip of ["1", "2", "3", "4"]) r.check(ip);
  assert.equal(r.buckets.size, 2);
  r.buckets.set("auth:old", [Date.now() - 2000]);
  r.check("fresh");
  assert.equal(r.buckets.has("auth:old"), false);
});

test("fresh database migration is idempotent and verifies indexes, columns, and foreign keys", async () => {
  const db = await openDatabase("sqlite:///:memory:");
  try {
    await migrate(db);
    await migrate(db);
    await verifySchema(db);
    assert.equal(
      (await db.get("SELECT version FROM node_migrations")).version,
      1,
    );
    await db.run("DROP INDEX ix_mp_match_user");
    await assert.rejects(verifySchema(db), /index/);
  } finally {
    await db.close();
  }
});

test("legacy version-5 database is adopted without altering existing rows or password hashes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "arrowmatch-adopt-")),
    path = join(dir, "legacy.db");
  const schema = JSON.parse(
    await readFile(new URL("../src/schema-v5.json", import.meta.url), "utf8"),
  );
  const raw = new DatabaseSync(path);
  for (const sql of schema.sqlite) raw.exec(sql);
  raw.exec(
    "INSERT INTO schema_version VALUES (1,5); INSERT INTO users (id,email,hashed_password,is_guest) VALUES ('legacy','legacy@arrowmatch.com','existing-hash',0)",
  );
  raw.close();
  const db = await openDatabase(`sqlite:///${path}`);
  try {
    await migrate(db);
    const user = await db.get("SELECT * FROM users");
    assert.equal(user.hashed_password, "existing-hash");
    assert.equal(user.id, "legacy");
  } finally {
    await db.close();
    await rm(dir, { recursive: true });
  }
});

for (const defect of [
  "old-version",
  "missing-version",
  "column-drift",
  "foreign-key-drift",
  "future-node-version",
  "future-alembic-version",
])
  test(`incompatible database ${defect} fails without changing user rows`, async () => {
    const db = await openDatabase("sqlite:///:memory:");
    try {
      await migrate(db);
      await db.insert("users", { id: "preserved" });
      if (defect === "old-version")
        await db.run("UPDATE schema_version SET version=4");
      if (defect === "missing-version")
        await db.run("DROP TABLE schema_version");
      if (defect === "column-drift")
        await db.run("ALTER TABLE users ADD COLUMN unexpected TEXT");
      if (defect === "foreign-key-drift") {
        await db.run("DROP TABLE password_reset_tokens");
        await db.run(
          "CREATE TABLE password_reset_tokens (id INTEGER NOT NULL PRIMARY KEY,user_id VARCHAR NOT NULL,token_hash VARCHAR(64) NOT NULL,created_at DATETIME NOT NULL,expires_at DATETIME NOT NULL,used_at DATETIME)",
        );
      }
      if (defect === "future-node-version")
        await db.run("INSERT INTO node_migrations VALUES (999)");
      if (defect === "future-alembic-version") {
        await db.run("CREATE TABLE alembic_version (version_num VARCHAR)");
        await db.run("INSERT INTO alembic_version VALUES ('future')");
      }
      await assert.rejects(migrate(db));
      assert.equal((await db.get("SELECT id FROM users")).id, "preserved");
    } finally {
      await db.close();
    }
  });

test("database persistence and socket routing recover after full server restart", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "arrowmatch-restart-"));
  t.after(() => rm(dir, { recursive: true }));
  const c = loadConfig({
    APP_ENV: "test",
    DATABASE_URL: `sqlite:///${join(dir, "persistent.db")}`,
    GUEST_RATE_LIMIT: "100",
  });
  let a = await createApplication({ config: c, background: false });
  let base = await a.listen(0);
  const req = async (path, u, body) => {
    const r = await fetch(base + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(u ? { Authorization: `Bearer ${u.access_token}` } : {}),
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(r.status, 200);
    return r.json();
  };
  try {
    const u = await req("/api/guest", null, {}),
      v = await req("/api/guest", null, {});
    const m = await a.db.transaction(async (tx) => {
      const d = new Domain(tx);
      const ch = await d.newChallenge(u.user_id, {
        match_type: "live",
        discipline: "target",
        scoring: "total",
        distance: "30m",
        arrow_count: 3,
      });
      return d.newMatch(ch, [u.user_id, v.user_id]);
    });
    await req(`/api/matches/${m.id}/score`, u, series(8, 8, 8));
    await a.close();
    a = await createApplication({ config: c, background: false });
    base = await a.listen(0);
    assert.equal(
      (await req(`/api/matches/${m.id}/status`, u)).my_submitted,
      true,
    );
    const one = await socket({ base }, u),
      two = await socket({ base }, v);
    one.send({ type: "arrow", match_id: m.id, arrow_index: 0, value: 9 });
    await two.next("opp_arrow");
    await req(`/api/matches/${m.id}/score`, v, series(9, 9, 9));
    assert.equal((await req(`/api/matches/${m.id}/status`, v)).result, "win");
    one.close();
    two.close();
  } finally {
    await a.close();
  }
});

test("expiry removes overdue challenges and sends public and private notifications", async (t) => {
  const f = await fixture(t),
    u = await f.guest();
  for (const is_private of [true, false])
    await f.request("/api/challenges", {
      method: "POST",
      user: u,
      body: {
        match_type: "scheduled",
        scoring: "sets",
        distance: "30m",
        deadline: "2099-01-01T00:00:00Z",
        is_private,
      },
    });
  await expire(f.db, f.config, f.realtime, Date.parse("2099-01-02T00:00:00Z"));
  assert.equal(
    (await f.request("/api/challenges/mine", { user: u })).length,
    0,
  );
  assert.equal(
    f.realtime.pending
      .get(u.user_id)
      .filter((e) => e.type === "challenge_expired").length,
    2,
  );
});

for (const mode of ["total", "sets"])
  for (const submitted of [false, true])
    test(`${mode} expiry ${submitted ? "forfeits pending player" : "draws inactive match"}`, async (t) => {
      const f = await fixture(t),
        m = await f.match(mode);
      if (submitted)
        await f.request(
          `/api/matches/${m.id}/${mode === "sets" ? "set" : "score"}`,
          {
            method: "POST",
            user: m.first,
            body:
              mode === "sets"
                ? { set_number: 1, arrows: [8, 8, 8] }
                : series(8, 8, 8),
          },
        );
      await expire(
        f.db,
        f.config,
        f.realtime,
        Date.now() + (f.config.MATCH_INACTIVITY_SECONDS + 2) * 1000,
      );
      const s = await f.request(`/api/matches/${m.id}/status`, {
        user: m.second,
      });
      assert.equal(s.status, "complete");
      assert.equal(s.result, submitted ? "loss" : "draw");
    });

test("set expiry waits from latest completed set and observes pending current set", async (t) => {
  const f = await fixture(t),
    m = await f.match("sets");
  await f.db.update("matches", m.id, { created_at: "2000-01-01 00:00:00" });
  for (const user of [m.first, m.second])
    await f.request(`/api/matches/${m.id}/set`, {
      method: "POST",
      user,
      body: { set_number: 1, arrows: [8, 8, 8] },
    });
  await expire(f.db, f.config, f.realtime);
  assert.equal(
    (await f.request(`/api/matches/${m.id}/status`, { user: m.first })).status,
    "active",
  );
  await f.request(`/api/matches/${m.id}/set`, {
    method: "POST",
    user: m.first,
    body: { set_number: 2, arrows: [9, 9, 9] },
  });
  await expire(
    f.db,
    f.config,
    f.realtime,
    Date.now() + (f.config.MATCH_INACTIVITY_SECONDS + 2) * 1000,
  );
  assert.equal(
    (await f.request(`/api/matches/${m.id}/status`, { user: m.second })).result,
    "loss",
  );
});

test("child tiebreak expiry resolves parent and preserves base score", async (t) => {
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
  await expire(
    f.db,
    f.config,
    f.realtime,
    Date.now() + (f.config.MATCH_INACTIVITY_SECONDS + 2) * 1000,
  );
  const s = await f.request(`/api/matches/${m.id}/status`, { user: m.first });
  assert.equal(s.status, "complete");
  assert.equal(s.result, "win");
  assert.equal(s.my_score, 24);
});

if (process.env.TEST_POSTGRES_URL)
  for (const defect of [
    "foreign-key",
    "primary-key",
    "enum-label",
    "varchar-length",
  ])
    test(`PostgreSQL rejects ${defect} drift and preserves rows`, async (t) => {
      const f = await fixture(t),
        u = await f.guest();
      if (defect === "foreign-key")
        await f.db.run(
          "ALTER TABLE password_reset_tokens DROP CONSTRAINT password_reset_tokens_user_id_fkey",
        );
      if (defect === "primary-key")
        await f.db.run(
          "ALTER TABLE schema_version DROP CONSTRAINT schema_version_pkey",
        );
      if (defect === "enum-label")
        await f.db.run(
          "ALTER TYPE genderenum RENAME VALUE 'male' TO 'unexpected'",
        );
      if (defect === "varchar-length")
        await f.db.run(
          "ALTER TABLE profiles ALTER COLUMN name TYPE VARCHAR(128)",
        );
      await assert.rejects(migrate(f.db));
      assert.equal(
        (await f.db.get("SELECT id FROM users WHERE id=?", [u.user_id])).id,
        u.user_id,
      );
    });

test("debug API reference serves local assets and field contract", async (t) => {
  const f = await fixture(t, { DEBUG: "true" });
  for (const path of [
    "/docs",
    "/redoc",
    "/api-doc-assets/swagger-ui-bundle.js",
  ])
    assert.equal((await fetch(f.base + path)).status, 200);
  const schema = await f.request("/openapi.json");
  assert.ok(schema.paths["/api/matches/{match_id}/score"]);
  assert.ok(schema.paths["/api/matches/{match_id}/rematch/cancel"]);
});

test("health reports database failure without exposing internal error details", async (t) => {
  const f = await fixture(t),
    original = f.db.transaction;
  f.db.transaction = () =>
    Promise.reject(new Error("private connection details"));
  assert.deepEqual(await f.request("/health", { status: 503 }), {
    detail: "Database unavailable",
  });
  f.db.transaction = original;
});

async function legacyDatabase(t) {
  const schema = JSON.parse(
    await readFile(new URL("../src/schema-v5.json", import.meta.url), "utf8"),
  );
  let db, admin, namespace;
  if (process.env.TEST_POSTGRES_URL) {
    const { default: pg } = await import("pg"),
      { randomUUID } = await import("node:crypto");
    admin = new pg.Pool({ connectionString: process.env.TEST_POSTGRES_URL });
    namespace = `migration_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${namespace}`);
    const url = new URL(process.env.TEST_POSTGRES_URL);
    url.searchParams.set("options", `-c search_path=${namespace}`);
    db = await openDatabase(url.toString());
  } else db = await openDatabase("sqlite:///:memory:");
  t.after(async () => {
    await db.close();
    if (admin) {
      await admin.query(`DROP SCHEMA ${namespace} CASCADE`);
      await admin.end();
    }
  });
  for (const sql of schema[db.dialect]) await db.run(sql);
  await db.run("INSERT INTO schema_version (id,version) VALUES (1,5)");
  await db.run("CREATE TABLE node_migrations (version INTEGER PRIMARY KEY)");
  await db.run("INSERT INTO node_migrations VALUES (1)");
  return db;
}

test("version-5 migration preserves legacy match fields and backfills activity and credentials", async (t) => {
  const db = await legacyDatabase(t);
  await db.insert("users", {
    id: "legacy",
    email: "legacy@arrowmatch.com",
    hashed_password: "unchanged-hash",
    is_guest: false,
  });
  await db.insert("challenges", {
    id: "legacy-ch",
    creator_id: "legacy",
    challenge_kind: "normal",
    match_type: "live",
    discipline: "target",
    scoring: "total",
    distance: "30m",
    arrow_count: 3,
  });
  const old = await db.insert("matches", {
    id: "legacy-match",
    challenge_id: "legacy-ch",
    status: "active",
    created_at: "2020-01-01 00:00:00",
  });
  await db.insert("match_participants", {
    match_id: old.id,
    user_id: "legacy",
    final_score: 24,
    submitted_at: "2021-01-01 00:00:00",
  });
  await migrate(db);
  await migrate(db);
  const current = await db.get("SELECT * FROM matches WHERE id=?", [old.id]);
  for (const [key, value] of Object.entries(old))
    assert.deepEqual(current[key], value);
  assert.ok(String(current.last_activity_at).startsWith("2021-01-01"));
  assert.equal(
    (await db.get("SELECT credential_version FROM users WHERE id='legacy'"))
      .credential_version,
    0,
  );
  assert.equal(
    (await db.get("SELECT hashed_password FROM users WHERE id='legacy'"))
      .hashed_password,
    "unchanged-hash",
  );
  assert.equal((await db.get("SELECT version FROM schema_version")).version, 7);
  assert.equal((await db.get("SELECT tiebreak_round FROM matches")).tiebreak_round, 1);
});

test("a failed version-5 upgrade rolls back every added column and keeps all original rows", async (t) => {
  const db = await legacyDatabase(t);
  await db.insert("users", { id: "preserved" });
  await db.run("INSERT INTO node_migrations VALUES (999)");
  await assert.rejects(migrate(db), /Unsupported Node.js/);
  assert.equal((await db.get("SELECT version FROM schema_version")).version, 5);
  assert.equal((await db.get("SELECT id FROM users")).id, "preserved");
  const columns =
    db.dialect === "sqlite"
      ? await db.all("PRAGMA table_info(users)")
      : await db.all(
          "SELECT column_name AS name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='users'",
        );
  assert.equal(
    columns.some((c) => c.name === "credential_version"),
    false,
  );
});
