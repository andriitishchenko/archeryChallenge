import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { WebSocket } from "ws";
import { createApplication } from "../src/app.js";
import { loadConfig } from "../src/config.js";
export const profile = {
  name: "Archer",
  gender: "Male",
  age: "21–49",
  bow_type: "Recurve",
  skill_level: "Skilled",
  country: "Portugal",
};
export async function fixture(t, extra = {}) {
  const mail = [];
  let admin,
    namespace,
    databaseUrl = "sqlite:///:memory:";
  if (process.env.TEST_POSTGRES_URL) {
    admin = new pg.Pool({ connectionString: process.env.TEST_POSTGRES_URL });
    namespace = `test_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${namespace}`);
    const url = new URL(process.env.TEST_POSTGRES_URL);
    url.searchParams.set("options", `-c search_path=${namespace}`);
    databaseUrl = url.toString();
  }
  const config = loadConfig({
    APP_ENV: "test",
    DATABASE_URL: databaseUrl,
    AUTH_RATE_LIMIT: "1000",
    GUEST_RATE_LIMIT: "1000",
    BOT_WAIT_SECONDS: "1",
    ...extra,
  });
  const a = await createApplication({
    config,
    background: false,
    mailer: async (email, url) => {
      mail.push({ email, url });
      return true;
    },
  });
  a.realtime.disconnectGrace = 50;
  const base = await a.listen(0);
  t.after(async () => {
    await a.close();
    if (admin) {
      await admin.query(`DROP SCHEMA ${namespace} CASCADE`);
      await admin.end();
    }
  });
  const request = async (
    path,
    { method = "GET", user, body, status = 200, headers = {} } = {},
  ) => {
    const response = await fetch(base + path, {
      method,
      headers: {
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(user ? { Authorization: `Bearer ${user.access_token}` } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = response.status === 204 ? null : await response.json();
    // The server searches for the account and sends the email after the response.
    if (path === "/api/auth/forgot-password") await a.recoveryIdle();
    assert.equal(
      response.status,
      status,
      `${method} ${path}: ${JSON.stringify(data)}`,
    );
    return data;
  };
  const guest = async (name = "Archer", overrides = {}) => {
    const u = await request("/api/guest", { method: "POST" });
    await request("/api/profile", {
      method: "PUT",
      user: u,
      body: { ...profile, name, ...overrides },
    });
    return u;
  };
  const match = async (scoring = "total", options = {}) => {
    const first = options.first || (await guest("First")),
      second = options.second || (await guest("Second"));
    const challenge = await request("/api/challenges", {
      method: "POST",
      user: first,
      body: {
        match_type: "live",
        scoring,
        distance: "30m",
        arrow_count: 3,
        ...options.challenge,
      },
    });
    const joined = await request(`/api/challenges/${challenge.id}/join`, {
      method: "POST",
      user: second,
    });
    return { first, second, challenge, id: joined.match_id };
  };
  return { ...a, base, request, guest, match, mail };
}
export const series = (...values) => ({
  arrows: values.map((value, arrow_index) => ({ value, arrow_index })),
});
export async function socket(f, user) {
  const ws = new WebSocket(
      `${f.base.replace("http:", "ws:")}/ws/user?token=${user.access_token}`,
    ),
    messages = [],
    waiters = [];
  ws.on("message", (raw) => {
    const event = JSON.parse(raw);
    messages.push(event);
    for (const w of [...waiters])
      if (w.type === event.type) {
        waiters.splice(waiters.indexOf(w), 1);
        clearTimeout(w.timer);
        messages.splice(messages.indexOf(event), 1);
        w.resolve(event);
        break;
      }
  });
  await once(ws, "open");
  const next = (type, timeout = 2500) => {
    const existing = messages.findIndex((m) => m.type === type);
    if (existing >= 0) return Promise.resolve(messages.splice(existing, 1)[0]);
    return new Promise((resolve, reject) => {
      const w = {
        type,
        resolve,
        timer: setTimeout(() => {
          waiters.splice(waiters.indexOf(w), 1);
          reject(new Error(`Missing WebSocket event ${type}`));
        }, timeout),
      };
      waiters.push(w);
    });
  };
  ws.send(JSON.stringify({ type: "ping" }));
  await next("pong");
  return {
    ws,
    messages,
    next,
    send: (data) => ws.send(JSON.stringify(data)),
    close: () => ws.close(),
  };
}
export async function tick() {
  await new Promise((resolve) => setTimeout(resolve, 50));
}
