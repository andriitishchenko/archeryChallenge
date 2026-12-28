import assert from "node:assert/strict";
import { createServer, connect } from "node:net";
import test from "node:test";
import nodemailer from "nodemailer";
import { loadConfig } from "../src/config.js";
import { openDatabase } from "../src/db.js";
import { Domain } from "../src/domain.js";
import { expire } from "../src/expiry.js";
import { migrate, verifySchema } from "../src/migrate.js";
import { sendResetEmail } from "../src/security.js";
import { fixture, profile, series, socket, tick } from "./helpers.js";

const post = (f, path, user, body, status = 200) =>
  f.request(path, { method: "POST", user, body, status });
const setBody = (set_number, arrows, tiebreak_round) => ({
  set_number,
  arrows,
  tiebreak_round,
});
async function setsToShootOff(f, m) {
  for (let set = 1; set <= 5; set++)
    for (const user of [m.first, m.second])
      await post(f, `/api/matches/${m.id}/set`, user, setBody(set, [9, 9, 9]));
}

test("total: a shoot-off arrow from a closed round cannot enter the next round", async (t) => {
  const f = await fixture(t),
    m = await f.match(),
    path = `/api/matches/${m.id}/score`;
  await post(f, path, m.first, series(8, 8, 8));
  const tied = await post(f, path, m.second, series(8, 8, 8));
  assert.equal(tied.tiebreak_round, 1);
  const status = () => f.request(`/api/matches/${m.id}/status`, { user: m.first });
  assert.equal((await status()).tiebreak_round, 1);
  const arrow = { ...series(9), tiebreak_round: 1 };
  await post(f, path, m.first, arrow);
  // The same arrow in the same round is a safe retry.
  assert.equal((await post(f, path, m.first, arrow)).tiebreak_waiting, true);
  assert.equal((await post(f, path, m.second, arrow)).tiebreak_round, 2);
  await post(f, path, m.first, arrow, 409);
  const next = await status();
  assert.equal(next.my_submitted, false);
  assert.equal(next.tiebreak_round, 2);
  await post(f, path, m.first, { ...series(9), tiebreak_round: 2 });
  await post(f, path, m.second, series(8));
  assert.equal((await status()).result, "win");
  assert.equal((await status()).tiebreak_round, null);
});

test("sets: a shoot-off arrow from a closed round cannot enter the next round", async (t) => {
  const f = await fixture(t),
    m = await f.match("sets"),
    path = `/api/matches/${m.id}/set`;
  await setsToShootOff(f, m);
  const ws = await socket(f, m.first);
  assert.equal((await ws.next("set_tiebreak_started")).tiebreak_round, 1);
  await post(f, path, m.first, setBody(0, [9], 1));
  const tied = await post(f, path, m.second, setBody(0, [9], 1));
  assert.equal(tied.tiebreak_round, 2);
  assert.equal((await ws.next("set_tiebreak_started")).tiebreak_round, 2);
  await post(f, path, m.first, setBody(0, [9], 1), 409);
  const status = await f.request(`/api/matches/${m.id}/status`, { user: m.first });
  assert.equal(status.my_submitted, false);
  assert.equal(status.tiebreak_round, 2);
  await post(f, path, m.first, setBody(0, [10], 2));
  assert.equal(
    (await post(f, path, m.second, setBody(0, [9]))).match_complete,
    true,
  );
  ws.close();
});

test("a retry of the tied base series returns the shoot-off and cannot change the score", async (t) => {
  const f = await fixture(t),
    m = await f.match(),
    path = `/api/matches/${m.id}/score`;
  await post(f, path, m.first, series(8, 9, 10));
  const tied = await post(f, path, m.second, series(9, 9, 9));
  const retry = await post(f, path, m.second, series(9, 9, 9));
  assert.equal(retry.tiebreak_required, true);
  assert.equal(retry.tiebreak_waiting, false);
  assert.equal(retry.tiebreak_match_id, tied.tiebreak_match_id);
  await post(f, path, m.second, series(9, 9, 10), 409);
  await post(f, path, m.second, series(7));
  assert.equal(
    (await post(f, path, m.second, series(9, 9, 9))).tiebreak_waiting,
    true,
  );
});

test("deletion of a completed challenge keeps ratings and rematches", async (t) => {
  const f = await fixture(t),
    m = await f.match();
  await post(f, `/api/matches/${m.id}/score`, m.first, series(5, 5, 5));
  await post(f, `/api/matches/${m.id}/score`, m.second, series(9, 9, 9));
  const rating = () => f.request("/api/ranking/me", { user: m.second });
  const before = await rating();
  assert.ok(before.rating > 0);
  await f.request(`/api/challenges/${m.challenge.id}`, {
    method: "DELETE",
    user: m.first,
    status: 204,
  });
  assert.deepEqual(await rating(), before);
  await post(f, `/api/matches/${m.id}/rematch`, m.second);
});

test("NUL characters and dates out of range are client errors", async (t) => {
  const f = await fixture(t),
    u = await f.guest();
  const challenge = { match_type: "live", scoring: "sets", distance: "18m" };
  await f.request("/api/profile", {
    method: "PUT",
    user: u,
    body: { ...profile, name: "A\0B" },
    status: 422,
  });
  await post(f, "/api/challenges", u, { ...challenge, invite_message: "\0" }, 422);
  await f.request("/api/challenges/a%00b", { status: 422 });
  for (const deadline of [
    "2000-01-01T00:00:00Z",
    "0000-01-01T00:00:00Z",
    "9999-12-31T23:59:59-12:00",
  ])
    await post(f, "/api/challenges", u, { ...challenge, deadline }, 400);
});

test("password work does not hold the serial queue and hides unknown accounts", async (t) => {
  const f = await fixture(t);
  const account = { email: "queue@arrowmatch.com", password: "queue-check-1" };
  await post(f, "/api/auth/register", undefined, account);
  let finished = 0;
  const logins = Array.from({ length: 4 }, () =>
    post(f, "/api/auth/login", undefined, account).then(() => finished++),
  );
  await tick();
  await f.request("/health");
  assert.ok(finished < 4);
  await Promise.all(logins);
  const time = async (email) => {
    const start = performance.now();
    await post(f, "/api/auth/login", undefined, { email, password: "wrong-value-1" }, 401);
    return performance.now() - start;
  };
  const known = await time(account.email),
    unknown = await time("nobody@arrowmatch.com");
  assert.ok(unknown > known / 4, `known ${known} ms, unknown ${unknown} ms`);
});

test("a player who reaches the limit during a search does not stop the other search", async (t) => {
  const f = await fixture(t, { BOT_WAIT_SECONDS: "2" }),
    [full, waiting, third] = [await f.guest("Full"), await f.guest("Waiting"), await f.guest("Third")];
  const a = await socket(f, full),
    b = await socket(f, waiting),
    c = await socket(f, third);
  a.send({ type: "mm_find", filters: {} });
  await a.next("mm_status");
  for (let i = 0; i < 10; i++) await f.match("sets", { first: full });
  b.send({ type: "mm_find", filters: {} });
  await b.next("mm_status");
  await tick();
  c.send({ type: "mm_find", filters: {} });
  const [mine, theirs] = await Promise.all([b.next("mm_matched"), c.next("mm_matched")]);
  assert.equal(mine.is_bot, false);
  assert.equal(mine.match_id, theirs.match_id);
  assert.equal((await a.next("mm_matched", 4000)).is_bot, true);
  assert.equal([a, b, c].some((s) => s.messages.some((e) => e.type === "mm_error")), false);
  for (const s of [a, b, c]) s.close();
});

test("a socket that does not answer a ping is closed and later events are queued", async (t) => {
  const f = await fixture(t),
    m = await f.match(),
    dead = await socket(f, m.first),
    live = await socket(f, m.second);
  dead.ws._autoPong = false;
  dead.ws._receiver.removeAllListeners("ping");
  f.realtime.checkSockets();
  await tick();
  f.realtime.checkSockets();
  await tick();
  assert.equal(f.realtime.sockets.has(m.first.user_id), false);
  assert.equal(f.realtime.sockets.has(m.second.user_id), true);
  await post(f, `/api/matches/${m.id}/score`, m.second, series(9, 9, 9));
  const back = await socket(f, m.first);
  await back.next("opponent_score_submitted");
  back.close();
  live.close();
});

test("one failed match does not stop the expiry of other matches", async (t) => {
  const f = await fixture(t),
    bad = await f.match(),
    good = await f.match();
  const original = Domain.prototype.reconcileTotal;
  t.after(() => (Domain.prototype.reconcileTotal = original));
  Domain.prototype.reconcileTotal = function (m) {
    if (m.id === bad.id) throw new TypeError("broken row");
    return original.call(this, m);
  };
  t.mock.method(console, "error", () => {});
  await expire(f.db, f.config, f.realtime, Date.parse("2099-01-01T00:00:00Z"));
  const state = async (m) =>
    (await f.db.get("SELECT status FROM matches WHERE id=?", [m.id])).status;
  assert.equal(await state(good), "complete");
  assert.equal(await state(bad), "active");
});

test("reset email uses implicit TLS on port 465 and STARTTLS on other ports", async (t) => {
  const options = [];
  t.mock.method(nodemailer, "createTransport", (o) => {
    options.push(o);
    return { sendMail: async () => {}, close() {} };
  });
  for (const SMTP_PORT of ["465", "587"])
    await sendResetEmail("a@arrowmatch.com", "https://x.test", loadConfig({ APP_ENV: "test", SMTP_HOST: "mail.arrowmatch.com", SMTP_PORT }));
  assert.deepEqual(options.map((o) => o.secure), [true, false]);
});

test("a version-6 database gets the shoot-off round without data loss", async () => {
  const db = await openDatabase("sqlite:///:memory:");
  try {
    await migrate(db);
    await db.run("ALTER TABLE matches DROP COLUMN tiebreak_round");
    await db.run("UPDATE schema_version SET version=6");
    await db.run("DELETE FROM node_migrations WHERE version=3");
    await db.insert("matches", { id: "kept", status: "active" });
    await migrate(db);
    await migrate(db);
    await verifySchema(db);
    const row = await db.get("SELECT * FROM matches");
    assert.equal(row.id, "kept");
    assert.equal(row.tiebreak_round, 1);
  } finally {
    await db.close();
  }
});

const postgres = { skip: !process.env.TEST_POSTGRES_URL && "TEST_POSTGRES_URL is not set" };
test("a stopped PostgreSQL query releases the serial queue", postgres, async () => {
  const db = await openDatabase(process.env.TEST_POSTGRES_URL, { queryTimeout: 300 });
  try {
    const slow = assert.rejects(
      db.transaction((tx) => tx.all("SELECT pg_sleep(20)")),
      /timeout/,
    );
    const start = Date.now();
    const next = db.transaction((tx) => tx.get("SELECT 1 AS one"));
    await slow;
    assert.equal((await next).one, 1);
    assert.ok(Date.now() - start < 3000);
  } finally {
    await db.close();
  }
});

test("a closed idle PostgreSQL connection does not stop the server", postgres, async (t) => {
  const url = new URL(process.env.TEST_POSTGRES_URL),
    target = { port: Number(url.port || 5432), host: url.hostname },
    links = new Set();
  const proxy = createServer((client) => {
    const server = connect(target);
    for (const s of [client, server]) {
      links.add(s);
      s.on("error", () => {});
    }
    client.pipe(server).pipe(client);
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  url.hostname = "127.0.0.1";
  url.port = String(proxy.address().port);
  t.mock.method(console, "error", () => {});
  const db = await openDatabase(url.toString());
  try {
    await db.get("SELECT 1 AS one");
    for (const s of links) s.destroy();
    await tick();
    assert.equal((await db.transaction((tx) => tx.get("SELECT 1 AS one"))).one, 1);
  } finally {
    await db.close();
    proxy.close();
  }
});
