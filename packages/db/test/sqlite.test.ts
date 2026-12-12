import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { openSqliteDatabase, sqliteFolder, sqliteUrl } from "../src/sqlite";
import { pgTable, uuid as pgUuid } from "../src/sqlite-core";
import { translatePostgresSql } from "../src/sqlite-sql";

const scores = sqliteTable("compat_scores", {
  key: text("key"),
  value: integer("value"),
  at: integer("at"),
});

describe("embedded SQLite PostgreSQL compatibility", () => {
  test("database URLs round-trip POSIX and Windows file paths", () => {
    expect(sqliteFolder(sqliteUrl("/tmp/talos.db"))).toBe("/tmp/talos.db");
    expect(sqliteFolder(sqliteUrl("C:\\Users\\ana\\data\\talos.db"))).toBe("C:/Users/ana/data/talos.db");
  });

  test("a file database opens again after its compatibility catalog exists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "talos-sqlite-reopen-"));
    try {
      for (let open = 0; open < 2; open++) {
        const handle = openSqliteDatabase(join(dir, "talos.db"));
        await handle.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a file database uses WAL and non-blocking durability settings", async () => {
    const dir = mkdtempSync(join(tmpdir(), "talos-sqlite-pragmas-"));
    try {
      const handle = openSqliteDatabase(join(dir, "talos.db"));
      try {
        expect(handle.sqlite.query("pragma journal_mode").get()).toEqual({ journal_mode: "wal" });
        expect(handle.sqlite.query("pragma synchronous").get()).toEqual({ synchronous: 1 });
        expect(handle.sqlite.query("pragma busy_timeout").get()).toEqual({ timeout: 5000 });
      } finally {
        await handle.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an existing dougbot.db is adopted as talos.db before a new empty database is created", async () => {
    const dir = mkdtempSync(join(tmpdir(), "talos-sqlite-adopt-"));
    try {
      const legacyFile = join(dir, "dougbot.db");
      const legacy = openSqliteDatabase(legacyFile);
      legacy.sqlite.exec("create table kept (value text); insert into kept values ('still here')");
      await legacy.close();

      const adopted = openSqliteDatabase(join(dir, "talos.db"));
      try {
        expect(existsSync(legacyFile)).toBe(false);
        expect(adopted.sqlite.query("select value from kept").get()).toEqual({ value: "still here" });
      } finally {
        await adopted.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("transaction ids reopen past stored operator events", async () => {
    const dir = mkdtempSync(join(tmpdir(), "talos-sqlite-xact-"));
    try {
      const file = join(dir, "talos.db");
      let handle = openSqliteDatabase(file);
      handle.sqlite.exec("create table operator_events (xact_id integer)");
      handle.sqlite.exec("insert into operator_events values (10)");
      await handle.close();
      handle = openSqliteDatabase(file);
      expect(handle.sqlite.query("select txid_current() as xact").get()).toEqual({ xact: 11 });
      await handle.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("selectDistinctOn keeps the first row of each key in the query's order", async () => {
    const handle = openSqliteDatabase(":memory:");
    try {
      handle.sqlite.exec(
        "create table compat_scores (key text, value integer, at integer);" +
          "insert into compat_scores values ('a', 1, 1), ('a', 2, 3), ('a', 3, 2), ('b', 4, 1), ('b', 5, 2)",
      );
      const rows = await handle.db
        .selectDistinctOn([scores.key], { key: scores.key, value: scores.value, at: scores.at })
        .from(scores)
        .orderBy(scores.key, sql`${scores.at} desc`);
      expect(rows).toEqual([
        { key: "a", value: 2, at: 3 },
        { key: "b", value: 5, at: 2 },
      ]);
    } finally {
      await handle.close();
    }
  });

  test("jsonb_array_elements becomes a correlated SQLite json_each table function", async () => {
    const handle = openSqliteDatabase(":memory:");
    try {
      handle.sqlite.exec(
        'create table compat_json (files text); insert into compat_json values (\'[{"id":"f1"},{"id":"f2"}]\')',
      );
      const rows = (await handle.db.execute(sql`
        select pg_json_text(f.item, 'id') as id from compat_json x
        cross join lateral jsonb_array_elements(case when jsonb_typeof(x.files) = 'array' then x.files else '[]'::jsonb end) as f(item)
      `)) as unknown as { id: string }[];
      expect(rows.map((row) => row.id)).toEqual(["f1", "f2"]);
    } finally {
      await handle.close();
    }
  });

  test("jsonb_each values keep PostgreSQL jsonb semantics", async () => {
    const handle = openSqliteDatabase(":memory:");
    try {
      handle.sqlite.exec(
        'create table compat_each (meta text); insert into compat_each values (\'{"keep":"abc","n":1,"yes":true,"nothing":null}\')',
      );
      const rows = (await handle.db.execute(sql`
        select key, value from compat_each, jsonb_each(meta) order by key
      `)) as unknown as { key: string; value: string }[];
      expect(rows).toEqual([
        { key: "keep", value: '"abc"' },
        { key: "n", value: "1" },
        { key: "nothing", value: "null" },
        { key: "yes", value: "true" },
      ]);
      const filtered = (await handle.db.execute(sql`
        select jsonb_object_agg(key, value) as meta from jsonb_each((select meta from compat_each))
        where value <> to_jsonb('abc'::text)
      `)) as unknown as { meta: Record<string, unknown> }[];
      expect(filtered).toEqual([{ meta: { n: 1, nothing: null, yes: true } }]);
    } finally {
      await handle.close();
    }
  });

  test("insert-select upsert in a side-effect CTE executes on SQLite", async () => {
    const handle = openSqliteDatabase(":memory:");
    try {
      handle.sqlite.exec(
        "create table compat_reads (channel_id text, user_id text, at integer, unique(channel_id, user_id))",
      );
      const statement = sql`
        with member as (select 'c1' as channel_id), mark as (
          insert into compat_reads (channel_id, user_id, at)
          select 'c1', 'u1', 1 from member
          on conflict (channel_id, user_id) do update set at = excluded.at
        ) select channel_id from member
      `;
      await handle.db.execute(statement);
      await handle.db.execute(statement);
      expect(handle.sqlite.prepare("select channel_id, user_id, at from compat_reads").all()).toEqual([
        { channel_id: "c1", user_id: "u1", at: 1 },
      ]);
      expect(
        handle.sqlite
          .prepare("select statement from pg_prepared_statements where statement like '%with member as%'")
          .all(),
      ).toHaveLength(1);
    } finally {
      await handle.close();
    }
  });

  test("a string id parameter is removed from a JSON array, never used in numeric subtraction", async () => {
    const handle = openSqliteDatabase(":memory:");
    try {
      handle.sqlite.exec(
        'create table compat_meta (meta text); insert into compat_meta values (\'{"steeredRunIds":["run-old"]}\')',
      );
      const id = "run-old";
      const row = (await handle.db.execute(sql`
        select (coalesce(meta->'steeredRunIds', '[]'::jsonb) - ${id}::text) || jsonb_build_array(${id}::text) as ids
        from compat_meta
      `)) as unknown as { ids: string[] }[];
      expect(row).toEqual([{ ids: ["run-old"] }]);
    } finally {
      await handle.close();
    }
  });

  test("uuid columns canonicalize capitals without rewriting plain text parameters", async () => {
    const ids = pgTable("compat_uuid_ids", { id: pgUuid("id") });
    const handle = openSqliteDatabase(":memory:");
    try {
      handle.sqlite.exec("create table compat_uuid_ids (id text)");
      const upper = "01A25EEB-FC52-7332-8F1C-01DF3C629B82";
      await handle.db.insert(ids).values({ id: upper });
      expect(handle.sqlite.query("select id from compat_uuid_ids").get()).toEqual({ id: upper.toLowerCase() });
      const rows = (await handle.db.execute(sql`select ${upper} as body, ${upper}::uuid as id`)) as unknown as {
        body: string;
        id: string;
      }[];
      expect(rows[0]).toEqual({ body: upper, id: upper.toLowerCase() });
    } finally {
      await handle.close();
    }
  });

  test("PostgreSQL LIKE and ILIKE keep their case and escape semantics", async () => {
    expect(translatePostgresSql("select body ilike ? from messages")).toBe("select pg_ilike(body, ?) from messages");
    const handle = openSqliteDatabase(":memory:");
    try {
      const rows = (await handle.db.execute(sql`
        select
          case when 'abc' like 'a%' then 1 else 0 end as sensitive_match,
          case when 'abc' like 'A%' then 1 else 0 end as sensitive_miss,
          case when 'abc' ilike 'A%' then 1 else 0 end as insensitive_match,
          case when 'a_c' like 'a\\_c' then 1 else 0 end as escaped_literal,
          case when '%' ilike '\\%' then 1 else 0 end as escaped_percent,
          case when 'a' ilike '\\%' then 1 else 0 end as escaped_percent_miss
      `)) as unknown as Record<string, number>[];
      expect(rows[0]).toEqual({
        sensitive_match: 1,
        sensitive_miss: 0,
        insensitive_match: 1,
        escaped_literal: 1,
        escaped_percent: 1,
        escaped_percent_miss: 0,
      });
    } finally {
      await handle.close();
    }
  });

  test("PostgreSQL locking clauses and bare unnest aliases are translated away", () => {
    expect(translatePostgresSql("select * from runs for update of runs")).toBe("select * from runs ");
    expect(translatePostgresSql("select a.id from x cross join lateral unnest(x.ids) as a(id)")).toBe(
      "select a.value from x cross join json_each(pg_array_json(x.ids)) as a",
    );
  });
});
