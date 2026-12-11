// Database bootstrap shared by the HTTP server, the bot and the tests.
//
// The schema is additive only: new columns are added with ALTER TABLE when an
// existing database is opened, so an installation upgraded from an older
// release keeps all of its data.
import { DatabaseSync } from 'node:sqlite';
import { mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';

// Tables are created if missing; column additions are handled by migrate().
export const SCHEMA = `PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, username TEXT, first_name TEXT NOT NULL, language TEXT);
CREATE TABLE IF NOT EXISTS groups(
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  owner_id INTEGER NOT NULL REFERENCES users(id),
  invite_token TEXT NOT NULL UNIQUE,
  started INTEGER NOT NULL DEFAULT 0,
  budget TEXT NOT NULL DEFAULT '',
  deadline_at INTEGER,
  drawn_at INTEGER
);
CREATE TABLE IF NOT EXISTS members(
  group_id INTEGER NOT NULL REFERENCES groups(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  wish TEXT NOT NULL DEFAULT '',
  recipient_id INTEGER REFERENCES users(id),
  PRIMARY KEY(group_id,user_id)
);
-- Mutual "do not gift each other" pairs, stored once with user_id < excluded_user_id.
CREATE TABLE IF NOT EXISTS exclusions(
  group_id INTEGER NOT NULL REFERENCES groups(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  excluded_user_id INTEGER NOT NULL REFERENCES users(id),
  PRIMARY KEY(group_id,user_id,excluded_user_id)
);
-- Deadline reminders already sent, so a restart never repeats them.
CREATE TABLE IF NOT EXISTS reminders(
  group_id INTEGER NOT NULL REFERENCES groups(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  PRIMARY KEY(group_id,user_id,kind)
);
-- Mini-game rounds. The engine owns these tables; individual games only ever
-- see the opaque JSON they are given (round.state and player.data).
CREATE TABLE IF NOT EXISTS minigame_rounds(
  id INTEGER PRIMARY KEY,
  group_id INTEGER NOT NULL REFERENCES groups(id),
  game TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  state TEXT NOT NULL DEFAULT '{}',
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER
);
CREATE TABLE IF NOT EXISTS minigame_players(
  round_id INTEGER NOT NULL REFERENCES minigame_rounds(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  score INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL DEFAULT '{}',
  joined_at INTEGER NOT NULL,
  PRIMARY KEY(round_id,user_id)
);
-- Pending invitations: an organiser names somebody, and that person becomes a
-- member only after pressing "Accept". Keeping them in a table (and not just in
-- memory) means a restart never loses an outstanding invitation.
CREATE TABLE IF NOT EXISTS invites(
  id INTEGER PRIMARY KEY,
  group_id INTEGER NOT NULL REFERENCES groups(id),
  inviter_id INTEGER NOT NULL REFERENCES users(id),
  invitee_id INTEGER NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  UNIQUE(group_id, invitee_id)
);
CREATE INDEX IF NOT EXISTS invites_invitee ON invites(invitee_id);
CREATE INDEX IF NOT EXISTS invites_group ON invites(group_id);
CREATE TABLE IF NOT EXISTS activity_accounts(
  group_id INTEGER NOT NULL, user_id INTEGER NOT NULL, balance INTEGER NOT NULL DEFAULT 0,
  tree_level INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY(group_id,user_id),
  FOREIGN KEY(group_id,user_id) REFERENCES members(group_id,user_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS activities(
  id INTEGER PRIMARY KEY, group_id INTEGER NOT NULL,
  kind TEXT NOT NULL, from_id INTEGER NOT NULL, to_id INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', data TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL,
  FOREIGN KEY(group_id,from_id) REFERENCES members(group_id,user_id) ON DELETE CASCADE,
  FOREIGN KEY(group_id,to_id) REFERENCES members(group_id,user_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS activities_group ON activities(group_id,id);
CREATE INDEX IF NOT EXISTS activities_pending_recipient ON activities(group_id,to_id,kind) WHERE status='pending';
CREATE INDEX IF NOT EXISTS activities_active_turn ON activities(group_id,json_extract(data,'$.turn_id')) WHERE status='active' AND kind='fight';
CREATE INDEX IF NOT EXISTS members_user ON members(user_id);
CREATE INDEX IF NOT EXISTS minigame_rounds_group ON minigame_rounds(group_id);
CREATE INDEX IF NOT EXISTS minigame_players_user ON minigame_players(user_id);
CREATE INDEX IF NOT EXISTS groups_owner ON groups(owner_id);
CREATE INDEX IF NOT EXISTS exclusions_group ON exclusions(group_id);`;

// Columns introduced after the first release: [name, DDL].
const ADDED_COLUMNS = [
  ['users', 'language', 'TEXT'],
  // A game may be started from a Telegram chat; it then accepts members of that
  // chat only. NULL means the game lives in private chats / the Mini App.
  ['groups', 'chat_id', 'INTEGER'],
  ['groups', 'chat_title', 'TEXT'],
  ['members', 'avatar', 'BLOB'],
  ['groups', 'budget', "TEXT NOT NULL DEFAULT ''"],
  ['groups', 'deadline_at', 'INTEGER'],
  ['groups', 'drawn_at', 'INTEGER'],
];

function columns(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name);
}

// migrate(db) — bring an existing database to the current shape.
export function migrate(db) {
  for (const [table, name, ddl] of ADDED_COLUMNS) {
    if (!columns(db, table).includes(name)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`);
    }
  }
}

// openDatabase(path) -> { db, q, all, run, close }
// q/all/run are thin prepared-statement wrappers used across the codebase.
export async function openDatabase(dbPath) {
  const target = dbPath === ':memory:' ? dbPath : resolve(dbPath);
  if (target !== ':memory:') await mkdir(dirname(target), { recursive: true });
  const db = new DatabaseSync(target);
  db.exec(SCHEMA);
  migrate(db);
  return {
    db,
    q: (sql, ...args) => db.prepare(sql).get(...args),
    all: (sql, ...args) => db.prepare(sql).all(...args),
    run: (sql, ...args) => db.prepare(sql).run(...args),
    close: () => db.close(),
  };
}
