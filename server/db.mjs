// Database bootstrap shared by the HTTP server and the slash-command handler.
//
// Keeping the schema in one place lets tests open a database with exactly the
// same structure the running service uses.
import { DatabaseSync } from 'node:sqlite';
import { mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';

export const SCHEMA = `PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, username TEXT, first_name TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS groups(id INTEGER PRIMARY KEY, name TEXT NOT NULL, owner_id INTEGER NOT NULL REFERENCES users(id), invite_token TEXT NOT NULL UNIQUE, started INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS members(group_id INTEGER NOT NULL REFERENCES groups(id), user_id INTEGER NOT NULL REFERENCES users(id), name TEXT NOT NULL, wish TEXT NOT NULL DEFAULT '', recipient_id INTEGER REFERENCES users(id), PRIMARY KEY(group_id,user_id));`;

// openDatabase(path) -> { db, q, all, run }
// q/all/run are thin prepared-statement wrappers used across the codebase.
export async function openDatabase(dbPath) {
  await mkdir(dirname(resolve(dbPath)), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA);
  return {
    db,
    q: (sql, ...args) => db.prepare(sql).get(...args),
    all: (sql, ...args) => db.prepare(sql).all(...args),
    run: (sql, ...args) => db.prepare(sql).run(...args),
  };
}
