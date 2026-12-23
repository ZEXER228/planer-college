import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function openDatabase(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');

  db.exec('BEGIN IMMEDIATE');
  try {
    if (db.prepare('PRAGMA user_version').get().user_version === 0) {
      db.exec(`
        CREATE TABLE users (
          id INTEGER PRIMARY KEY,
          email TEXT NOT NULL UNIQUE,
          password_hash TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        ) STRICT;

        CREATE TABLE sessions (
          token_hash TEXT PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          expires_at INTEGER NOT NULL
        ) STRICT;

        CREATE TABLE categories (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL CHECK (length(name) BETWEEN 2 AND 40),
          name_key TEXT NOT NULL UNIQUE
        ) STRICT;

        CREATE TABLE tasks (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL REFERENCES users(id),
          category_id INTEGER NOT NULL REFERENCES categories(id),
          title TEXT NOT NULL CHECK (length(title) BETWEEN 2 AND 100),
          description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 500),
          status TEXT NOT NULL CHECK (status IN ('todo', 'doing', 'done')),
          due_date TEXT,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        ) STRICT;

        CREATE INDEX tasks_by_user ON tasks(user_id, id);
        CREATE INDEX tasks_by_category ON tasks(category_id);
        CREATE INDEX sessions_by_expiry ON sessions(expires_at);

        INSERT INTO categories (name, name_key) VALUES
          ('Учёба', 'учёба'), ('Личное', 'личное'), ('Практика', 'практика');

        PRAGMA user_version = 1;
      `);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    db.close();
    throw error;
  }

  db.function('casefold', { deterministic: true }, value => value.toLowerCase());
  return db;
}
