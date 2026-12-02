import assert from "node:assert/strict";
import test from "node:test";
import { DB } from "../../data/constants";
import { buildSQLFromAST } from "./shared.js";
import {
  preparePostgresImport,
  splitPostgresStatements,
  stripPostgresDumpArtifacts,
} from "./preprocess.js";

test("splits statements without splitting quoted strings or comments", () => {
  const sql = `
    CREATE TABLE t (value text DEFAULT 'a;b');
    -- comment; remains outside the statement
    CREATE TABLE u (value text /* ; nested /* comment */ end */);
  `;
  const statements = splitPostgresStatements(sql);
  assert.equal(statements.length, 2);
  assert.match(statements[0], /'a;b'/);
  assert.match(statements[1], /nested/);
});

test("keeps semicolons inside tagged dollar-quoted bodies together", () => {
  const statements = splitPostgresStatements(`
    DO $body$ BEGIN PERFORM 1; PERFORM 2; END $body$;
    CREATE TABLE t (id integer);
  `);
  assert.equal(statements.length, 2);
  assert.match(statements[0], /PERFORM 1; PERFORM 2;/);
});

test("filters migration-only statements but keeps tables, types, indexes and FKs", () => {
  const sql = `
    CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
    CREATE TYPE status AS ENUM ('new', 'done');
    CREATE TABLE users (id integer PRIMARY KEY, state status);
    CREATE TABLE orders (id integer PRIMARY KEY, user_id integer);
    ALTER TABLE orders ADD CONSTRAINT orders_user_fk
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;
    CREATE INDEX orders_id_idx ON orders(id);
    CREATE POLICY users_read ON users USING (true);
    INSERT INTO users VALUES (1, 'new');
  `;
  const prepared = preparePostgresImport(sql);
  assert.match(prepared.sql, /CREATE TYPE status/);
  assert.match(prepared.sql, /CREATE TABLE users/);
  assert.match(prepared.sql, /FOREIGN KEY/);
  assert.match(prepared.sql, /CREATE INDEX/);
  assert.doesNotMatch(prepared.sql, /CREATE EXTENSION|CREATE POLICY|INSERT INTO/);
  assert.equal(prepared.skipped, 3);
});

test("removes pg_dump COPY data while preserving subsequent DDL", () => {
  const sql = `
    CREATE TABLE users (id integer);
    COPY public.users (id) FROM stdin;
    1
    2
    \\.
    ALTER TABLE users ADD CONSTRAINT users_pk PRIMARY KEY (id);
  `;
  const cleaned = stripPostgresDumpArtifacts(sql);
  assert.doesNotMatch(cleaned, /COPY public|^1$|^2$/m);
  assert.match(cleaned, /CREATE TABLE users/);
  assert.match(cleaned, /ALTER TABLE users/);
});

test("drops pg_dump identity and routine statements without dropping DO blocks", () => {
  const sql = `
    ALTER TABLE public.users ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
      SEQUENCE NAME public.users_id_seq START WITH 1
    );
    CREATE OR REPLACE FUNCTION public.f() RETURNS trigger
    LANGUAGE plpgsql AS $fn$
    BEGIN
      RETURN NEW;
    END;
    $fn$;
    DO $body$ BEGIN PERFORM 1; PERFORM 2; END $body$;
    CREATE TABLE users (id integer);
  `;
  const cleaned = stripPostgresDumpArtifacts(sql);
  assert.doesNotMatch(cleaned, /ADD GENERATED|CREATE OR REPLACE FUNCTION|\$fn\$/);
  assert.match(cleaned, /DO \$body\$/);
  assert.match(cleaned, /CREATE TABLE users/);
});

test("ignores non-diagram PostgreSQL commands but counts skipped statements", () => {
  const prepared = preparePostgresImport(`
    SET statement_timeout = 0;
    CREATE EXTENSION IF NOT EXISTS pgcrypto;
    CREATE TABLE t (id uuid);
    ALTER TABLE t ENABLE ROW LEVEL SECURITY;
    CREATE TRIGGER t_updated BEFORE UPDATE ON t EXECUTE FUNCTION update_t();
  `);
  assert.match(prepared.sql, /CREATE TABLE t/);
  assert.equal(prepared.skipped, 3);
});

test("returns empty/non-string inputs safely", () => {
  assert.equal(stripPostgresDumpArtifacts(""), "");
  assert.equal(stripPostgresDumpArtifacts(null), null);
  assert.equal(preparePostgresImport("").sql, "");
});

test("serializes PostgreSQL CHECK column and function AST nodes", () => {
  const check = {
    type: "binary_expr",
    operator: ">=",
    left: {
      type: "column_ref",
      column: { expr: { value: "total_cents" } },
    },
    right: { type: "number", value: 0 },
  };
  assert.equal(buildSQLFromAST(check, DB.POSTGRES), '"total_cents" >= 0');

  const fn = {
    type: "function",
    name: { name: [{ value: "length" }] },
    args: {
      value: [
        {
          type: "column_ref",
          column: { expr: { value: "name" } },
        },
      ],
    },
  };
  assert.equal(buildSQLFromAST(fn, DB.POSTGRES), 'length("name")');
});
