import { DatabaseSync } from "node:sqlite";
import pg from "pg";
import { resolve } from "node:path";
import { backendDir } from "./config.js";

// SQLAlchemy stored enum member names. Keep the database format unchanged.
export const enums = {
  gender: { male: "Male", female: "Female" },
  age: {
    under18: "Under 18",
    age18_20: "18–20",
    age21_49: "21–49",
    age50plus: "50+",
  },
  bow_type: { recurve: "Recurve", compound: "Compound", barebow: "Barebow" },
  skill_level: { beginner: "Beginner", skilled: "Skilled", master: "Master" },
  discipline: { three_d: "3d" },
};
export const now = () =>
  new Date().toISOString().replace("T", " ").replace("Z", "");
export const timestamp = (value) =>
  value instanceof Date
    ? value.toISOString().replace("Z", "")
    : (value?.replace(" ", "T") ?? null);
export function decode(row) {
  if (!row) return null;
  row = { ...row };
  for (const key of [
    "is_guest",
    "is_private",
    "is_active",
    "is_creator",
    "is_bot",
  ])
    if (row[key] != null) row[key] = Boolean(row[key]);
  for (const [key, values] of Object.entries(enums))
    if (row[key] != null) row[key] = values[row[key]] ?? row[key];
  for (const key of [
    "created_at",
    "last_seen",
    "last_activity_at",
    "updated_at",
    "completed_at",
    "submitted_at",
    "deadline",
    "expires_at",
    "used_at",
  ])
    if (key in row) row[key] = timestamp(row[key]);
  return row;
}
export function encode(data) {
  return Object.fromEntries(
    Object.entries(data).map(([key, value]) => [
      key,
      Object.entries(enums[key] ?? {}).find(
        ([, label]) => label === value,
      )?.[0] ?? value,
    ]),
  );
}
// A stopped query must not hold the serial queue forever.
export const QUERY_TIMEOUT_MS = 15000;
export async function openDatabase(url, { queryTimeout = QUERY_TIMEOUT_MS } = {}) {
  let sqlite, pool;
  if (url.startsWith("sqlite:///")) {
    const path = url.slice(10);
    sqlite = new DatabaseSync(
      path === ":memory:" ? path : resolve(backendDir, path),
    );
    sqlite.exec(
      "PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;",
    );
  } else if (/^postgres(ql)?:/.test(url)) {
    pool = new pg.Pool({
      connectionString: url,
      connectionTimeoutMillis: queryTimeout,
      keepAlive: true,
    });
    // An idle connection can be closed by the server. Without a listener that stops the process.
    pool.on("error", (error) =>
      console.error(`Database idle connection failed: ${error.code || error.constructor.name}`),
    );
    pg.types.setTypeParser(1114, (value) => value.replace(" ", "T"));
  } else throw new Error("Unsupported DATABASE_URL");
  const query = async (sql, params = [], client = pool, timeout = queryTimeout) => {
    if (sqlite) {
      const statement = sqlite.prepare(sql);
      const args = params.map((v) => (typeof v === "boolean" ? Number(v) : v));
      if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(sql) || /\bRETURNING\b/i.test(sql))
        return statement.all(...args);
      statement.run(...args);
      return [];
    }
    let i = 0;
    return (
      await client.query({
        text: sql.replace(/\?/g, () => `$${++i}`),
        values: params,
        query_timeout: timeout,
      })
    ).rows;
  };
  const make = (client, timeout) => ({
    all: (sql, params) => query(sql, params, client, timeout),
    get: async (sql, params) => (await query(sql, params, client, timeout))[0] ?? null,
    run: (sql, params) => query(sql, params, client, timeout),
    insert: async (table, values) => {
      const data = encode(values),
        keys = Object.keys(data);
      return (
        await query(
          `INSERT INTO ${table} (${keys.join(",")}) VALUES (${keys.map(() => "?")}) RETURNING *`,
          Object.values(data),
          client,
          timeout,
        )
      )[0];
    },
    update: (table, id, values, column = "id") => {
      const data = encode(values),
        keys = Object.keys(data);
      return query(
        `UPDATE ${table} SET ${keys.map((k) => `${k}=?`).join(",")} WHERE ${column}=?`,
        [...Object.values(data), id],
        client,
        timeout,
      );
    },
  });
  const db = make(pool);
  // A serial queue prevents overlapping transactions on the shared SQLite handle.
  // The same queue keeps domain operations serial in the single PostgreSQL worker.
  let tail = Promise.resolve();
  db.transaction = (fn, { timeout = queryTimeout } = {}) => {
    const work = tail.then(async () => {
      const client = pool ? await pool.connect() : undefined;
      const tx = make(client, timeout);
      let broken = false;
      const onError = () => {
        broken = true;
      };
      client?.on("error", onError);
      try {
        await query(sqlite ? "BEGIN IMMEDIATE" : "BEGIN", [], client);
        const result = await fn(tx);
        await query("COMMIT", [], client, timeout);
        return result;
      } catch (error) {
        // The connection still waits for a query that timed out. Discard it.
        // The server rolls back when the connection closes.
        if (pool && error.message === "Query read timeout") broken = true;
        if (!broken)
          await query("ROLLBACK", [], client).catch(() => {
            broken = true;
          });
        throw error;
      } finally {
        client?.off("error", onError);
        client?.release(broken);
      }
    });
    tail = work.catch(() => {});
    return work;
  };
  db.dialect = sqlite ? "sqlite" : "postgres";
  db.close = async () => {
    await tail;
    if (sqlite) sqlite.close();
    else await pool.end();
  };
  return db;
}
