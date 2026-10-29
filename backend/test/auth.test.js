import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, profile, socket } from "./helpers.js";
import {
  hashPassword,
  verifyPassword,
  trimPassword,
  tokenUser,
} from "../src/security.js";
import { loadConfig } from "../src/config.js";

test("guest authentication, token types, refresh, and public profiles", async (t) => {
  const f = await fixture(t),
    u = await f.guest();
  assert.equal(
    (await f.request("/api/auth/me", { user: u })).user_id,
    u.user_id,
  );
  await f.request("/api/auth/me", { status: 401 });
  await f.request("/api/auth/me", {
    headers: { Authorization: `Bearer ${u.refresh_token}` },
    status: 401,
  });
  await f.request("/api/auth/refresh", {
    method: "POST",
    body: { refresh_token: u.access_token },
    status: 401,
  });
  assert.equal(
    (
      await f.request("/api/auth/refresh", {
        method: "POST",
        body: { refresh_token: u.refresh_token },
      })
    ).user_id,
    u.user_id,
  );
  assert.equal((await f.request(`/api/profile/${u.user_id}`)).name, "Archer");
  const invalid = await socketInvalid(f, u.refresh_token);
  assert.equal(invalid, 4001);
});
async function socketInvalid(f, token) {
  const { WebSocket } = await import("ws");
  const ws = new WebSocket(
    `${f.base.replace("http:", "ws:")}/ws/user?token=${token}`,
  );
  return new Promise((resolve) => ws.on("close", resolve));
}

test("guest upgrade keeps identity, profile, challenges, and rejects impersonation", async (t) => {
  const f = await fixture(t),
    u = await f.guest(),
    other = await f.guest();
  const body = {
    email: "archer@arrowmatch.com",
    password: "password123",
    existing_user_id: u.user_id,
  };
  await f.request("/api/auth/register", { method: "POST", body, status: 401 });
  await f.request("/api/auth/register", {
    method: "POST",
    body,
    user: other,
    status: 403,
  });
  const upgraded = await f.request("/api/auth/register", {
    method: "POST",
    body,
    user: u,
  });
  assert.equal(upgraded.user_id, u.user_id);
  assert.equal(upgraded.is_guest, false);
  assert.equal(
    (await f.request("/api/profile", { user: upgraded })).name,
    "Archer",
  );
  await f.request("/api/auth/register", {
    method: "POST",
    user: upgraded,
    body: { ...body, email: "other@arrowmatch.com" },
    status: 400,
  });
  await f.request("/api/auth/register", {
    method: "POST",
    body: { email: body.email, password: body.password },
    status: 400,
  });
  const login = await f.request("/api/auth/login", {
    method: "POST",
    body: { email: body.email, password: body.password },
  });
  assert.equal(login.user_id, u.user_id);
  await f.request("/api/auth/login", {
    method: "POST",
    body: { email: body.email, password: "wrong" },
    status: 401,
  });
});

test("profile validation, setup guard, and all enum values round trip", async (t) => {
  const f = await fixture(t),
    u = await f.request("/api/guest", { method: "POST" });
  await f.request("/api/profile", { user: u, status: 404 });
  await f.request("/api/challenges", {
    method: "POST",
    user: u,
    body: {},
    status: 400,
  });
  for (const override of [
    { name: " " },
    { name: "a".repeat(65) },
    { country: "" },
    { gender: "unknown" },
    { bow_type: "invalid" },
  ])
    await f.request("/api/profile", {
      method: "PUT",
      user: u,
      body: { ...profile, ...override },
      status: 422,
    });
  for (const age of ["Under 18", "18–20", "21–49", "50+"]) {
    const p = await f.request("/api/profile", {
      method: "PUT",
      user: u,
      body: {
        ...profile,
        name: "  Archer  ",
        age,
        gender: "Female",
        bow_type: "Barebow",
        skill_level: "Master",
      },
    });
    assert.equal(p.name, "Archer");
    assert.equal(p.age, age);
    assert.equal(p.bow_type, "Barebow");
  }
});

test("disabled recovery rejects requests without sending mail or changing reset tokens", async (t) => {
  const f = await fixture(t);
  const email = "disabled-reset@arrowmatch.com";
  const user = await f.request("/api/auth/register", { method: "POST", body: { email, password: "original123" } });
  await f.request("/api/auth/forgot-password", { method: "POST", body: { email } });
  const token = new URL(f.mail[0].url).hash.slice("#reset_token=".length);
  const rows = await f.db.all("SELECT * FROM password_reset_tokens");
  f.config.PASSWORD_RESET_ENABLED = false;
  for (const address of [email, "unknown@arrowmatch.com"])
    await f.request("/api/auth/forgot-password", { method: "POST", body: { email: address }, status: 503 });
  await f.request("/api/auth/reset-password", { method: "POST", body: { token, password: "replacement123" }, status: 503 });
  assert.equal(f.mail.length, 1);
  assert.deepEqual(await f.db.all("SELECT * FROM password_reset_tokens"), rows);
  await f.request("/api/auth/me", { user });
  await f.request("/api/auth/login", { method: "POST", body: { email, password: "original123" } });
});

test("password reset hashes tokens, invalidates older links, expires, and consumes once", async (t) => {
  const f = await fixture(t);
  const u = await f.request("/api/auth/register", {
    method: "POST",
    body: { email: "reset@arrowmatch.com", password: "original123" },
  });
  const forgot = (email) =>
    f.request("/api/auth/forgot-password", { method: "POST", body: { email } });
  const generic = await forgot("unknown@arrowmatch.com");
  assert.equal(f.mail.length, 0);
  assert.deepEqual(await forgot("RESET@arrowmatch.com"), generic);
  const raw = new URL(f.mail[0].url).hash.slice("#reset_token=".length);
  const row = await f.db.get("SELECT * FROM password_reset_tokens");
  assert.notEqual(row.token_hash, raw);
  assert.equal(row.token_hash.length, 64);
  assert.equal(new URL(f.mail[0].url).search, "");
  await forgot("reset@arrowmatch.com");
  const token = new URL(f.mail[1].url).hash.slice("#reset_token=".length);
  await f.request("/api/auth/reset-password", {
    method: "POST",
    body: { token: raw, password: "replacement123" },
    status: 400,
  });
  await f.request("/api/auth/reset-password", {
    method: "POST",
    body: { token, password: "replacement123" },
  });
  await f.request("/api/auth/reset-password", {
    method: "POST",
    body: { token, password: "replacement123" },
    status: 400,
  });
  await f.request("/api/auth/login", {
    method: "POST",
    body: { email: "reset@arrowmatch.com", password: "original123" },
    status: 401,
  });
  assert.equal(
    (
      await f.request("/api/auth/login", {
        method: "POST",
        body: { email: "reset@arrowmatch.com", password: "replacement123" },
      })
    ).user_id,
    u.user_id,
  );
  await forgot("reset@arrowmatch.com");
  const expired = new URL(f.mail[2].url).hash.slice("#reset_token=".length);
  await f.db.run(
    "UPDATE password_reset_tokens SET expires_at='2000-01-01 00:00:00'",
  );
  await f.request("/api/auth/reset-password", {
    method: "POST",
    body: { token: expired, password: "another123" },
    status: 400,
  });
});

test("bcrypt Unicode truncation and legacy hash compatibility", async () => {
  const password = "é".repeat(37),
    hash = await hashPassword(password);
  assert.equal(Buffer.byteLength(trimPassword(password)), 72);
  assert.ok(await verifyPassword(password, hash));
  assert.ok(await verifyPassword("é".repeat(36) + "x", hash));
  assert.equal(await verifyPassword("wrong", hash), false);
  assert.equal(Buffer.byteLength(trimPassword("a".repeat(71) + "é")), 71);
});

test("rate limiting ignores forwarded headers, separates guest bucket, and returns retry header", async (t) => {
  const f = await fixture(t, { AUTH_RATE_LIMIT: "1", GUEST_RATE_LIMIT: "2" });
  await f.request("/api/auth/login", {
    method: "POST",
    body: { email: "a@arrowmatch.com", password: "wrong" },
    status: 401,
  });
  await f.request("/api/auth/login", {
    method: "POST",
    body: { email: "a@arrowmatch.com", password: "wrong" },
    headers: { "X-Forwarded-For": "10.1.1.2", "X-Real-IP": "10.1.1.3" },
    status: 429,
  });
  await f.request("/api/guest", { method: "POST" });
  await f.request("/api/guest", { method: "POST" });
  const response = await fetch(f.base + "/api/guest", { method: "POST" });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("retry-after"), "900");
});

test("request validation and security headers", async (t) => {
  const f = await fixture(t);
  const response = await fetch(f.base + "/health");
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal((await response.json()).status, "ok");
  await f.request("/api/auth/register", {
    method: "POST",
    body: { email: "invalid", password: "x" },
    status: 422,
  });
  assert.equal(
    (
      await fetch(f.base + "/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{",
      })
    ).status,
    400,
  );
  assert.equal((await fetch(f.base + "/")).status, 200);
  assert.equal((await fetch(f.base + "/static/js/core/api.js")).status, 200);
  assert.equal((await fetch(f.base + "/docs")).status, 404);
});

test("CORS permits only configured origins", async (t) => {
  const f = await fixture(t, {
    CORS_ORIGINS: "https://allowed.arrowmatch.com",
  });
  let response = await fetch(f.base + "/health", {
    headers: { Origin: "https://allowed.arrowmatch.com" },
  });
  assert.equal(
    response.headers.get("access-control-allow-origin"),
    "https://allowed.arrowmatch.com",
  );
  response = await fetch(f.base + "/health", {
    headers: { Origin: "https://other.arrowmatch.com" },
  });
  assert.equal(response.headers.get("access-control-allow-origin"), null);
});

test("request validation retains structured API error fields", async (t) => {
  const f = await fixture(t);
  const error = await f.request("/api/auth/register", {
    method: "POST",
    body: { email: "invalid", password: "x" },
    status: 422,
  });
  assert.ok(Array.isArray(error.detail));
  assert.equal(error.detail[0].loc[0], "body");
  assert.equal(typeof error.detail[0].msg, "string");
  assert.equal(typeof error.detail[0].type, "string");
});
