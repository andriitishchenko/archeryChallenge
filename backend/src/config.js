import dotenv from "dotenv";
import { fileURLToPath } from "node:url";
export const backendDir = fileURLToPath(new URL("../", import.meta.url));
dotenv.config({ path: `${backendDir}.env`, quiet: true });
const developmentSecret = "change-me-in-production-use-long-random-string";
function databaseUrl(env) {
  let value = env.DATABASE_URL;
  if (!value && ["DB_HOST", "DB_PORT", "DB_NAME", "DB_USER", "DB_PASSWORD"].some((key) => env[key] !== undefined)) {
    for (const key of ["DB_HOST", "DB_NAME", "DB_USER", "DB_PASSWORD"])
      if (!env[key] || env[key] === "<pass>") throw new Error(`${key} is required`);
    const port = Number(env.DB_PORT || 5432);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid DB_PORT");
    const url = new URL("postgresql://localhost");
    url.hostname = env.DB_HOST;
    url.port = String(port);
    if (!env.DB_USER.trim()) throw new Error("DB_USER is required");
    url.username = encodeURIComponent(env.DB_USER.trim());
    url.password = encodeURIComponent(env.DB_PASSWORD);
    url.pathname = `/${encodeURIComponent(env.DB_NAME)}`;
    url.searchParams.set("sslmode", "verify-full");
    value = url.href;
  }
  value = (value || `sqlite:///${backendDir}arrowmatch.db`).replace("postgresql+psycopg:", "postgresql:");
  if (env.DB_SCHEMA) {
    if (!/^[a-z_][a-z0-9_]{0,62}$/.test(env.DB_SCHEMA)) throw new Error("Invalid DB_SCHEMA");
    const url = new URL(value);
    if (!["postgres:", "postgresql:"].includes(url.protocol)) throw new Error("DB_SCHEMA requires PostgreSQL");
    if (url.searchParams.has("options")) throw new Error("DB_SCHEMA conflicts with DATABASE_URL options");
    url.searchParams.set("options", `-c search_path=${env.DB_SCHEMA}`);
    value = url.href;
  }
  return value;
}
export function loadConfig(env = process.env) {
  const bool = (key, fallback) => {
    const value = String(env[key] ?? fallback)
      .trim()
      .toLowerCase();
    if (["true", "1", "yes", "on"].includes(value)) return true;
    if (["false", "0", "no", "off"].includes(value)) return false;
    throw new Error(`${key} must be a boolean value`);
  };
  const c = {
    APP_ENV: env.APP_ENV || env.NODE_ENV || "development",
    SECRET_KEY: env.SECRET_KEY || developmentSecret,
    DATABASE_URL: databaseUrl(env),
    DEBUG: bool("DEBUG", false),
    PASSWORD_RESET_ENABLED: bool("PASSWORD_RESET_ENABLED", true),
    APP_BASE_URL: (env.APP_BASE_URL || "http://localhost:8000").replace(
      /\/$/,
      "",
    ),
    SMTP_HOST: env.SMTP_HOST || "",
    SMTP_USERNAME: env.SMTP_USERNAME || "",
    SMTP_PASSWORD: env.SMTP_PASSWORD || "",
    SMTP_USE_TLS: bool("SMTP_USE_TLS", true),
    EMAIL_FROM: env.EMAIL_FROM || "noreply@arrowmatch.local",
    VERSION: "5.0.0",
  };
  for (const [key, fallback] of Object.entries({
    ACCESS_TOKEN_EXPIRE_MINUTES: 60,
    REFRESH_TOKEN_EXPIRE_DAYS: 30,
    PASSWORD_RESET_EXPIRE_MINUTES: 60,
    SMTP_PORT: 587,
    AUTH_RATE_LIMIT: 5,
    AUTH_RATE_WINDOW: 900,
    GUEST_RATE_LIMIT: 20,
    BOT_WAIT_SECONDS: 8,
    MATCHMAKING_TIMEOUT: 30,
    EXPIRY_CHECK_INTERVAL_SECONDS: 60,
    MATCH_INACTIVITY_SECONDS: 172800,
  })) {
    c[key] = Number(env[key] ?? fallback);
    if (!Number.isInteger(c[key]) || c[key] < 1)
      throw new Error(`${key} must be a positive integer`);
  }
  c.TRUST_PROXY_HOPS = Number(env.TRUST_PROXY_HOPS ?? 0);
  if (!Number.isInteger(c.TRUST_PROXY_HOPS) || c.TRUST_PROXY_HOPS < 0)
    throw new Error("TRUST_PROXY_HOPS must be a non-negative integer");
  c.CORS_ORIGINS = (
    env.CORS_ORIGINS ??
    (c.APP_ENV === "production"
      ? ""
      : "http://localhost:3000,http://localhost:8000,http://127.0.0.1:8000")
  )
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  validateConfig(c);
  return c;
}
export function validateConfig(c) {
  if (!["development", "test", "production"].includes(c.APP_ENV))
    throw new Error("Invalid APP_ENV");
  if (c.APP_ENV !== "production") return;
  const errors = [];
  const placeholder = (host) =>
    /^(localhost|127\.0\.0\.1|\[?::1\]?|example|example\.(com|org|net))$|\.(localhost|local|invalid|test|example)$/.test(
      host.toLowerCase().replace(/\.$/, ""),
    );
  if (
    Buffer.byteLength(c.SECRET_KEY) < 32 ||
    new Set(c.SECRET_KEY).size < 8 ||
    c.SECRET_KEY.trim() !== c.SECRET_KEY ||
    /^(change-me|replace-with-|your-very-long-random|your-secret-key)/i.test(
      c.SECRET_KEY,
    )
  )
    errors.push("SECRET_KEY");
  try {
    const db = new URL(c.DATABASE_URL);
    if (!["postgres:", "postgresql:"].includes(db.protocol))
      errors.push("DATABASE_URL");
    if (
      db.searchParams.getAll("sslmode").length !== 1 ||
      !["require", "verify-ca", "verify-full"].includes(
        db.searchParams.get("sslmode"),
      )
    )
      errors.push("DATABASE_URL sslmode");
  } catch {
    errors.push("DATABASE_URL");
  }
  if (c.DEBUG) errors.push("DEBUG");
  const safeUrl = (value, origin) => {
    try {
      const u = new URL(value);
      return (
        u.protocol === "https:" &&
        !placeholder(u.hostname) &&
        !u.username &&
        !u.password &&
        !u.search &&
        !u.hash &&
        (!origin || value === u.origin)
      );
    } catch {
      return false;
    }
  };
  if (!safeUrl(c.APP_BASE_URL, false)) errors.push("APP_BASE_URL");
  if (c.CORS_ORIGINS.some((o) => !safeUrl(o, true)))
    errors.push("CORS_ORIGINS");
  if (c.PASSWORD_RESET_ENABLED !== false) {
    if (!c.SMTP_HOST.trim() || placeholder(c.SMTP_HOST.trim()))
      errors.push("SMTP_HOST");
    if (!c.SMTP_USE_TLS || c.SMTP_PORT > 65535)
      errors.push("SMTP_USE_TLS / SMTP_PORT");
    const sender = c.EMAIL_FROM.match(/(?:^|<)([^<>\s]+@([^<>\s]+))>?$/);
    if (
      !sender ||
      !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(sender[1]) ||
      placeholder(sender[2])
    )
      errors.push("EMAIL_FROM");
    if (Boolean(c.SMTP_USERNAME.trim()) !== Boolean(c.SMTP_PASSWORD))
      errors.push("SMTP_USERNAME / SMTP_PASSWORD");
  }
  if (errors.length)
    throw new Error(`Invalid production configuration: ${errors.join(", ")}`);
}
