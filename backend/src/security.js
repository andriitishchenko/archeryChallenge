import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { randomBytes, createHash } from "node:crypto";
import nodemailer from "nodemailer";
import { fail } from "./validation.js";
import { decode, now } from "./db.js";
export const resetHash = (token) =>
  createHash("sha256").update(token).digest("hex");
export function trimPassword(value) {
  const bytes = Buffer.from(value);
  if (bytes.length <= 72) return value;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (let end = 72; end >= 69; end--) {
    try {
      return decoder.decode(bytes.subarray(0, end));
    } catch {}
  }
  throw new Error("Invalid password encoding");
}
export const hashPassword = (password) =>
  bcrypt.hash(trimPassword(password), 12);
// A valid hash of a random value that no account uses.
export const unknownUserHash =
  "$2b$12$99D8dVrEYx3ji2NN8kVtnOEP40FOwOXvd1VFnCJ8neIUlswmwEX3q";
export const verifyPassword = (password, hash) =>
  bcrypt.compare(trimPassword(password), hash).catch(() => false);
export function tokens(user, c) {
  return {
    user_id: user.id,
    is_guest: Boolean(user.is_guest),
    token_type: "bearer",
    access_token: jwt.sign(
      {
        sub: user.id,
        type: "access",
        credential_version: user.credential_version ?? 0,
      },
      c.SECRET_KEY,
      {
        algorithm: "HS256",
        expiresIn: c.ACCESS_TOKEN_EXPIRE_MINUTES * 60,
      },
    ),
    refresh_token: jwt.sign(
      {
        sub: user.id,
        type: "refresh",
        credential_version: user.credential_version ?? 0,
      },
      c.SECRET_KEY,
      {
        algorithm: "HS256",
        expiresIn: c.REFRESH_TOKEN_EXPIRE_DAYS * 86400,
      },
    ),
  };
}
export function tokenUser(token, c, type = "access") {
  try {
    const claims = jwt.verify(token, c.SECRET_KEY, { algorithms: ["HS256"] });
    return claims.type === type && typeof claims.sub === "string"
      ? claims.sub
      : null;
  } catch {
    return null;
  }
}
export async function acceptsToken(token, user, c, type = "access") {
  if (!user) return false;
  try {
    const claims = jwt.verify(token, c.SECRET_KEY, { algorithms: ["HS256"] });
    return (
      claims.type === type &&
      claims.sub === user.id &&
      (claims.credential_version ?? 0) === (user.credential_version ?? 0)
    );
  } catch {
    return false;
  }
}
export async function currentUser(req, db, c, optional = false) {
  const uid = req.headers.authorization?.startsWith("Bearer ")
    ? tokenUser(req.headers.authorization.slice(7), c)
    : null;
  if (!uid) {
    if (optional) return null;
    fail(401, "Not authenticated");
  }
  const user = decode(await db.get("SELECT * FROM users WHERE id=?", [uid]));
  if (!user && !optional) fail(404, "User not found");
  if (
    user &&
    !(await acceptsToken(req.headers.authorization.slice(7), user, c))
  ) {
    if (optional) return null;
    fail(401, "Invalid or expired token");
  }
  return user;
}
export class RateLimiter {
  constructor(c, capacity = 10000) {
    this.c = c;
    this.capacity = capacity;
    this.buckets = new Map();
  }
  check(ip, guest = false) {
    const time = Date.now(),
      cutoff = time - this.c.AUTH_RATE_WINDOW * 1000;
    for (const [key, times] of this.buckets)
      if (times.at(-1) <= cutoff) this.buckets.delete(key);
    const key = `${guest ? "guest" : "auth"}:${ip}`,
      times = (this.buckets.get(key) || []).filter((t) => t > cutoff);
    this.buckets.delete(key);
    if (this.buckets.size >= this.capacity)
      this.buckets.delete(this.buckets.keys().next().value);
    this.buckets.set(key, times);
    if (
      times.length >= (guest ? this.c.GUEST_RATE_LIMIT : this.c.AUTH_RATE_LIMIT)
    )
      fail(
        429,
        `Too many attempts. Try again in ${Math.max(1, Math.floor(this.c.AUTH_RATE_WINDOW / 60))} minutes.`,
      );
    times.push(time);
  }
}
export async function sendResetEmail(recipient, resetUrl, c) {
  if (!c.SMTP_HOST) {
    if (c.DEBUG) console.warn(`Password reset URL: ${resetUrl}`);
    return false;
  }
  const smtp = nodemailer.createTransport({
    host: c.SMTP_HOST,
    port: c.SMTP_PORT,
    // Port 465 uses TLS from the first byte. Other ports use STARTTLS.
    secure: c.SMTP_PORT === 465,
    requireTLS: c.SMTP_USE_TLS,
    ignoreTLS: !c.SMTP_USE_TLS,
    connectionTimeout: 10000,
    auth: c.SMTP_USERNAME
      ? { user: c.SMTP_USERNAME, pass: c.SMTP_PASSWORD }
      : undefined,
  });
  try {
    await smtp.sendMail({
      from: c.EMAIL_FROM,
      to: recipient,
      subject: "Reset your ArrowMatch password",
      text: `We received a request to reset your ArrowMatch password.\n\nOpen this link within ${c.PASSWORD_RESET_EXPIRE_MINUTES} minutes:\n${resetUrl}\n\nIf you did not request this, you can safely ignore this email.`,
    });
    return true;
  } catch {
    console.error("Password reset email delivery failed");
    return false;
  } finally {
    smtp.close();
  }
}
export async function createReset(db, user, c) {
  const raw = randomBytes(32).toString("base64url"),
    time = now();
  await db.run(
    "UPDATE password_reset_tokens SET used_at=? WHERE user_id=? AND used_at IS NULL",
    [time, user.id],
  );
  await db.insert("password_reset_tokens", {
    user_id: user.id,
    token_hash: resetHash(raw),
    created_at: time,
    expires_at: new Date(Date.now() + c.PASSWORD_RESET_EXPIRE_MINUTES * 60000)
      .toISOString()
      .replace("T", " ")
      .replace("Z", ""),
    used_at: null,
  });
  return `${c.APP_BASE_URL}/#reset_token=${encodeURIComponent(raw)}`;
}
