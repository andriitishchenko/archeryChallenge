import schema from "./schema.json" with { type: "json" };
import legacySchema from "./schema-v5.json" with { type: "json" };
import { pathToFileURL } from "node:url";
import { loadConfig } from "./config.js";
import { openDatabase } from "./db.js";

// Version 6 is the current schema without the shoot-off round number.
const schemaV6 = {
  ...schema,
  tables: {
    ...schema.tables,
    matches: {
      ...schema.tables.matches,
      columns: schema.tables.matches.columns.filter(
        (c) => c.name !== "tiebreak_round",
      ),
    },
  },
};

export async function verifySchema(db, expected = schema, versionNumber = 7) {
  const version = await db.get("SELECT version FROM schema_version WHERE id=1");
  if (version?.version !== versionNumber)
    throw new Error(`Unsupported schema_version; expected ${versionNumber}`);
  for (const [table, tableSchema] of Object.entries(expected.tables)) {
    if (db.dialect === "sqlite") {
      const columns = await db.all(`PRAGMA table_info(${table})`);
      if (
        columns.length !== tableSchema.columns.length ||
        tableSchema.columns.some((c) => {
          const actual = columns.find((a) => a.name === c.name);
          return (
            !actual ||
            Boolean(actual.pk) !== c.pk ||
            Boolean(actual.notnull) !== !c.nullable ||
            actual.type.toUpperCase() !== c.type
          );
        })
      )
        throw new Error(`Schema columns differ: ${table}`);
      const indexes = await db.all(`PRAGMA index_list(${table})`);
      for (const index of tableSchema.indexes) {
        const found = indexes.find((i) => i.name === index.name);
        const columns = await db.all(`PRAGMA index_info(${index.name})`);
        if (
          !found ||
          Boolean(found.unique) !== index.unique ||
          columns.map((c) => c.name).join() !== index.columns.join()
        )
          throw new Error(`Schema index differs: ${index.name}`);
      }
      const foreignKeys = await db.all(`PRAGMA foreign_key_list(${table})`);
      if (
        foreignKeys.length !== tableSchema.foreignKeys.length ||
        tableSchema.foreignKeys.some(
          (fk) =>
            !foreignKeys.some(
              (f) =>
                f.from === fk.column &&
                f.table === fk.table &&
                f.to === fk.target &&
                f.on_delete === (fk.ondelete || "NO ACTION"),
            ),
        )
      )
        throw new Error(`Schema foreign keys differ: ${table}`);
    } else {
      const columns = await db.all(
        "SELECT column_name,is_nullable,data_type,character_maximum_length,udt_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=?",
        [table],
      );
      if (
        columns.length !== tableSchema.columns.length ||
        tableSchema.columns.some((c) => {
          const actual = columns.find((a) => a.column_name === c.name);
          if (!actual || (actual.is_nullable === "YES") !== c.nullable)
            return true;
          const type = c.type.startsWith("VARCHAR")
            ? [
                "gender",
                "age",
                "bow_type",
                "skill_level",
                "challenge_kind",
                "match_type",
                "discipline",
                "scoring",
                "result",
              ].includes(c.name)
              ? "USER-DEFINED"
              : "character varying"
            : {
                INTEGER: "integer",
                BOOLEAN: "boolean",
                DATETIME: "timestamp without time zone",
                TEXT: "text",
              }[c.type];
          const length = c.type.match(/^VARCHAR\((\d+)\)$/)?.[1];
          if (
            type === "character varying" &&
            (actual.character_maximum_length ?? null) !==
              (length ? Number(length) : null)
          )
            return true;
          const enumType = {
            gender: "genderenum",
            age: "ageenum",
            bow_type: "bowtypeenum",
            skill_level: "skilllevelenum",
            challenge_kind: "challengekindenum",
            match_type: "matchtypeenum",
            discipline: "disciplineenum",
            scoring: "scoringenum",
            result: "matchresultenum",
          }[c.name];
          return (
            actual.data_type !== type ||
            (enumType && actual.udt_name !== enumType)
          );
        })
      )
        throw new Error(`Schema columns differ: ${table}`);
      const primary = await db.all(
        `SELECT kcu.column_name FROM information_schema.table_constraints tc
        JOIN information_schema.key_column_usage kcu ON kcu.constraint_name=tc.constraint_name AND kcu.constraint_schema=tc.constraint_schema AND kcu.table_name=tc.table_name
        WHERE tc.table_schema=current_schema() AND tc.table_name=? AND tc.constraint_type='PRIMARY KEY' ORDER BY kcu.ordinal_position`,
        [table],
      );
      if (
        primary.map((r) => r.column_name).join() !==
        tableSchema.columns
          .filter((c) => c.pk)
          .map((c) => c.name)
          .join()
      )
        throw new Error(`Schema primary key differs: ${table}`);
      const foreignKeys = await db.all(
        `SELECT kcu.column_name,ccu.table_name,ccu.column_name AS target,rc.delete_rule
        FROM information_schema.table_constraints tc
        JOIN information_schema.key_column_usage kcu ON kcu.constraint_name=tc.constraint_name AND kcu.constraint_schema=tc.constraint_schema AND kcu.table_name=tc.table_name
        JOIN information_schema.referential_constraints rc ON rc.constraint_name=tc.constraint_name AND rc.constraint_schema=tc.constraint_schema
        JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name=tc.constraint_name AND ccu.constraint_schema=tc.constraint_schema
        WHERE tc.table_schema=current_schema() AND tc.table_name=? AND tc.constraint_type='FOREIGN KEY'`,
        [table],
      );
      if (
        foreignKeys.length !== tableSchema.foreignKeys.length ||
        tableSchema.foreignKeys.some(
          (fk) =>
            !foreignKeys.some(
              (f) =>
                f.column_name === fk.column &&
                f.table_name === fk.table &&
                f.target === fk.target &&
                f.delete_rule === (fk.ondelete || "NO ACTION"),
            ),
        )
      )
        throw new Error(`Schema foreign keys differ: ${table}`);
      const indexes = await db.all(
        "SELECT indexname,indexdef FROM pg_indexes WHERE schemaname=current_schema() AND tablename=?",
        [table],
      );
      for (const index of tableSchema.indexes) {
        const found = indexes.find((i) => i.indexname === index.name);
        if (
          !found ||
          /CREATE UNIQUE/.test(found.indexdef) !== index.unique ||
          !found.indexdef.includes(`(${index.columns.join(", ")})`)
        )
          throw new Error(`Schema index differs: ${index.name}`);
      }
    }
  }
  if (db.dialect === "postgres") {
    for (const sql of expected.postgres.filter((s) =>
      s.startsWith("CREATE TYPE"),
    )) {
      const [, name, labels] = sql.match(
        /^CREATE TYPE (\w+) AS ENUM \((.*)\)$/,
      );
      const expected = [...labels.matchAll(/'([^']+)'/g)].map((m) => m[1]);
      const actual = await db.all(
        `SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid JOIN pg_namespace n ON n.oid=t.typnamespace WHERE t.typname=? AND n.nspname=current_schema() ORDER BY e.enumsortorder`,
        [name],
      );
      if (actual.map((r) => r.enumlabel).join() !== expected.join())
        throw new Error(`Schema enum differs: ${name}`);
    }
  }
}
export async function migrate(db) {
  await db.transaction(async (tx) => {
    tx.dialect = db.dialect;
    if (db.dialect === "postgres")
      await tx.run("SELECT pg_advisory_xact_lock(713907281)");
    const tables =
      db.dialect === "sqlite"
        ? (
            await tx.all("SELECT name FROM sqlite_master WHERE type='table'")
          ).map((r) => r.name)
        : (
            await tx.all(
              "SELECT tablename FROM pg_tables WHERE schemaname=current_schema()",
            )
          ).map((r) => r.tablename);
    const applicationTables = tables.filter((t) => t in schema.tables);
    if (!applicationTables.length) {
      for (const sql of schema[db.dialect]) await tx.run(sql);
      await tx.run("INSERT INTO schema_version (id,version) VALUES (1,7)");
    } else if (!tables.includes("schema_version"))
      throw new Error("Unknown database schema; migration refused");
    if (tables.includes("alembic_version")) {
      const revisions = await tx.all("SELECT version_num FROM alembic_version");
      if (
        revisions.length &&
        (revisions.length !== 1 ||
          revisions[0].version_num !== "0001_initial_schema")
      )
        throw new Error("Unsupported Alembic revision");
    }
    const marker = await tx.get(
      "SELECT version FROM schema_version WHERE id=1",
    );
    if (marker?.version === 5) {
      await verifySchema(tx, legacySchema, 5);
      await tx.run(
        "ALTER TABLE users ADD COLUMN credential_version INTEGER NOT NULL DEFAULT 0",
      );
      await tx.run(
        `ALTER TABLE matches ADD COLUMN last_activity_at ${db.dialect === "sqlite" ? "DATETIME" : "TIMESTAMP WITHOUT TIME ZONE"}`,
      );
      await tx.run(
        "ALTER TABLE matches ADD COLUMN rematch_of_match_id VARCHAR REFERENCES matches(id) ON DELETE SET NULL",
      );
      await tx.run(
        "CREATE INDEX ix_matches_rematch_of_match_id ON matches (rematch_of_match_id)",
      );
      await tx.run(
        "UPDATE matches SET last_activity_at=COALESCE((SELECT MAX(p.submitted_at) FROM match_participants p WHERE p.match_id=matches.id),created_at)",
      );
      await tx.run("UPDATE schema_version SET version=6 WHERE id=1");
    }
    if (marker?.version === 5 || marker?.version === 6) {
      await verifySchema(tx, schemaV6, 6);
      await tx.run(
        "ALTER TABLE matches ADD COLUMN tiebreak_round INTEGER NOT NULL DEFAULT 1",
      );
      await tx.run("UPDATE schema_version SET version=7 WHERE id=1");
    }
    await verifySchema(tx);
    await tx.run(
      "CREATE TABLE IF NOT EXISTS node_migrations (version INTEGER PRIMARY KEY)",
    );
    const versions = await tx.all("SELECT version FROM node_migrations");
    if (versions.some((r) => ![1, 2, 3].includes(r.version)))
      throw new Error("Unsupported Node.js migration version");
    for (const version of [1, 2, 3])
      if (!versions.some((r) => r.version === version))
        await tx.run("INSERT INTO node_migrations (version) VALUES (?)", [
          version,
        ]);
  }, { timeout: 600000 });
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const db = await openDatabase(loadConfig().DATABASE_URL);
  try {
    await migrate(db);
    console.log("Database migration complete.");
  } finally {
    await db.close();
  }
}
