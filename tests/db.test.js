const { test, after, describe } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

// Set the environment variable BEFORE requiring the db script
// using a unique path to avoid conflicts
const TEST_DB_PATH = path.resolve(__dirname, "test.db");
process.env.LITESQL_URL = TEST_DB_PATH;

const { applyMigrations, getDb } = require("../scripts/db");

describe("Database Migrations", () => {
  
  // Cleanup after tests
  after(() => {
    const db = getDb();
    if (db.open) {
      db.close();
    }
    if (fs.existsSync(TEST_DB_PATH)) {
      fs.unlinkSync(TEST_DB_PATH);
    }
    // Also clean up the wal/shm files if they exist (WAL mode)
    if (fs.existsSync(`${TEST_DB_PATH}-wal`)) {
      fs.unlinkSync(`${TEST_DB_PATH}-wal`);
    }
    if (fs.existsSync(`${TEST_DB_PATH}-shm`)) {
      fs.unlinkSync(`${TEST_DB_PATH}-shm`);
    }
  });

  test("should create the database file", () => {
    // Triggers DB creation
    getDb(); 
    assert.ok(fs.existsSync(TEST_DB_PATH), "Database file should exist");
  });

  test("should apply migrations successfully", () => {
    const { applied } = applyMigrations();
    assert.ok(Array.isArray(applied), "Should return an array of applied migrations");
    assert.ok(applied.includes("001_init.sql"), "Should have applied 001_init.sql");
  });

  test("should have created the expected tables", () => {
    const db = getDb();
    // helper to check if table exists
    const tableExists = (name) => {
      const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name);
      return !!row;
    };

    assert.ok(tableExists("migrations"), "migrations table should exist");
    assert.ok(tableExists("runs"), "runs table should exist");
    assert.ok(tableExists("raw_bills"), "raw_bills table should exist");
    assert.ok(tableExists("classifications"), "classifications table should exist");
    assert.ok(tableExists("state_snapshots"), "state_snapshots table should exist");
  });

  test("the second migration adds the store of bill texts", () => {
    const db = getDb();
    const names = db.prepare("SELECT name FROM migrations ORDER BY name").all().map((row) => row.name);
    assert.deepStrictEqual(names, ["001_init.sql", "002_bill_texts.sql"]);
    db.prepare(
      "INSERT OR REPLACE INTO bill_texts (doc_id, bill_id, text_hash, mime, doc_date, doc_type, content, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(7201, 720, "abc", "text/html", "2025-02-01", "Introduced", "SECTION 1.", "2026-12-10T00:00:00Z");
    // One row per document: a newer copy replaces the older one.
    db.prepare(
      "INSERT OR REPLACE INTO bill_texts (doc_id, bill_id, text_hash, mime, doc_date, doc_type, content, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(7201, 720, "def", "text/html", "2025-02-01", "Introduced", "SECTION 1, corrected.", "2026-12-11T00:00:00Z");
    assert.deepStrictEqual(db.prepare("SELECT text_hash, content FROM bill_texts WHERE doc_id = ?").all(7201), [
      { text_hash: "def", content: "SECTION 1, corrected." }
    ]);
  });

  test("migrations should be idempotent (second run does nothing)", () => {
    const { applied } = applyMigrations();
    assert.strictEqual(applied.length, 0, "Should not apply any migrations on second run");
  });
});
