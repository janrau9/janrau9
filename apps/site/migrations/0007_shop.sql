-- The family shopping list at /shop. Each person gets a 6-digit code from /admin/shop;
-- entering it once gives that phone a session. Separate from the job-application tables.

-- People who may use the list. The code is stored as typed so the owner can read it back
-- to someone in /admin; removing a person (revoked_at) ends their sessions too.
CREATE TABLE shop_members (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  code       TEXT NOT NULL,
  created_at INTEGER NOT NULL,           -- Unix seconds
  revoked_at INTEGER
);
CREATE UNIQUE INDEX shop_members_active_code ON shop_members (code) WHERE revoked_at IS NULL;

-- One row per logged-in phone. Only a SHA-256 of the cookie's token is kept.
CREATE TABLE shop_sessions (
  token_hash TEXT PRIMARY KEY,
  member_id  TEXT NOT NULL REFERENCES shop_members (id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);

-- The list itself: items and checkout trips, one JSON document each, as the page edits them.
CREATE TABLE shop_docs (
  col        TEXT NOT NULL CHECK (col IN ('items', 'trips')),
  id         TEXT NOT NULL,
  data       TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (col, id)
);

-- Bumped on every change, so a phone polling for news gets a one-row answer when nothing moved.
CREATE TABLE shop_meta (
  k TEXT PRIMARY KEY,
  v INTEGER NOT NULL
);
INSERT INTO shop_meta (k, v) VALUES ('version', 0);

-- Failed code entries, to slow down guessing: by a hash of the network, never the address.
CREATE TABLE shop_attempts (
  who TEXT NOT NULL,
  ts  INTEGER NOT NULL
);
CREATE INDEX shop_attempts_by_ts ON shop_attempts (ts);
