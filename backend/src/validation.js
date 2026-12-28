import { z } from "zod";
export class HttpError extends Error {
  constructor(status, message) {
    super(typeof message === "string" ? message : "Request validation failed");
    this.status = status;
    this.detail = message;
  }
}
export const fail = (status, message) => {
  throw new HttpError(status, message);
};
// Clients without round support omit this field.
const round = z.number().int().min(1).nullable().optional();
const score = z.number().int().min(0).max(10);
const email = z
  .string()
  .trim()
  .pipe(z.email())
  .transform((value) => {
    const at = value.lastIndexOf("@");
    return value.slice(0, at + 1) + value.slice(at + 1).toLowerCase();
  });
const password = z
  .string()
  .refine(
    (value) => [...value].length >= 8,
    "Password must be at least 8 characters",
  );
export const schemas = {
  register: z.object({
    email,
    password,
    existing_user_id: z.string().nullable().optional(),
  }),
  login: z.object({ email, password: z.string() }),
  forgot: z.object({ email }),
  reset: z.object({ token: z.string(), password }),
  refresh: z.object({ refresh_token: z.string() }),
  profile: z.object({
    name: z.string().trim().min(1).max(64),
    country: z.string().trim().min(1).max(64),
    gender: z.enum(["Male", "Female"]),
    age: z.enum(["Under 18", "18–20", "21–49", "50+"]),
    bow_type: z.enum(["Recurve", "Compound", "Barebow"]),
    skill_level: z.enum(["Beginner", "Skilled", "Master"]),
  }),
  challenge: z.object({
    match_type: z.enum(["live", "scheduled"]),
    scoring: z.enum(["total", "sets"]),
    discipline: z
      .enum(["target", "indoor", "field", "3d", "clout", "flight"])
      .default("target"),
    distance: z.string(),
    arrow_count: z.number().int().nullable().optional().default(18),
    invite_message: z.string().nullable().optional().default(null),
    deadline: z.iso
      .datetime({ offset: true, local: true })
      .nullable()
      .optional()
      .default(null),
    is_private: z.boolean().default(false),
  }),
  set: z.object({
    set_number: z.number().int(),
    arrows: z.array(score).min(1).max(3),
    tiebreak_round: round,
  }),
  score: z
    .object({
      arrows: z
        .array(
          z.object({
            arrow_index: z.number().int().min(0).max(359),
            value: score,
            set_number: z.number().int().nullable().optional(),
          }),
        )
        .min(1)
        .max(360),
      tiebreak_round: round,
    })
    .refine(
      (s) =>
        new Set(s.arrows.map((a) => a.arrow_index)).size === s.arrows.length,
      "Arrow indices must be unique",
    ),
};
// PostgreSQL text cannot store a NUL character.
const hasNul = (value) =>
  typeof value === "string"
    ? value.includes("\0")
    : value !== null &&
      typeof value === "object" &&
      Object.values(value).some(hasNul);
export function rejectNul(value) {
  if (hasNul(value)) fail(422, "Text must not contain a NUL character");
}
export function parse(schema, body) {
  rejectNul(body);
  const result = schema.safeParse(body);
  if (!result.success)
    fail(
      422,
      result.error.issues.map((i) => ({
        type: "value_error",
        loc: ["body", ...i.path],
        msg: i.message,
      })),
    );
  return result.data;
}
export function validArrow(msg) {
  const scoreOrNull = (v) =>
    v == null || (Number.isInteger(v) && v >= 0 && v <= 10);
  return (
    typeof msg.match_id === "string" &&
    /^[A-Za-z0-9_-]{1,128}$/.test(msg.match_id) &&
    (msg.arrow_index == null ||
      (Number.isInteger(msg.arrow_index) &&
        msg.arrow_index >= 0 &&
        msg.arrow_index < 360)) &&
    scoreOrNull(msg.value) &&
    (msg.arrows == null ||
      (Array.isArray(msg.arrows) &&
        msg.arrows.length <= 360 &&
        msg.arrows.every(scoreOrNull))) &&
    (msg.arrow_index != null || msg.arrows != null)
  );
}
export function sanitizeFilters(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const result = {};
  for (const [key, allowed] of Object.entries({
    skill: ["Beginner", "Skilled", "Master"],
    gender: ["Male", "Female"],
    bow: ["Recurve", "Compound", "Barebow"],
  })) {
    if (raw[key] == null) continue;
    if (
      !Array.isArray(raw[key]) ||
      raw[key].length > allowed.length ||
      raw[key].some((v) => !allowed.includes(v))
    )
      return null;
    result[key] = raw[key];
  }
  if (raw.country != null) {
    if (typeof raw.country !== "string" || raw.country.length > 64) return null;
    result.country = raw.country.trim();
  }
  return result;
}
