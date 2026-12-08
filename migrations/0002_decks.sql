CREATE TABLE storage_accounts (
  owner_id TEXT PRIMARY KEY REFERENCES user(id) ON DELETE CASCADE,
  used_bytes INTEGER NOT NULL DEFAULT 0 CHECK (used_bytes >= 0),
  max_bytes INTEGER NOT NULL,
  max_decks INTEGER NOT NULL
);

CREATE TABLE decks (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'unlisted', 'public')),
  composer TEXT NOT NULL CHECK (composer IN ('default', 'sharp')),
  copyright TEXT NOT NULL DEFAULT '',
  company TEXT NOT NULL DEFAULT '',
  active_rev_id TEXT NOT NULL,
  active_src_hash TEXT NOT NULL,
  active_build_hash TEXT NOT NULL,
  kumu_commit TEXT NOT NULL,
  viewer_path TEXT NOT NULL,
  page_count INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_decks_owner ON decks(owner_id, updated_at DESC, id);

CREATE TABLE deck_revisions (
  id TEXT PRIMARY KEY,
  deck_id TEXT NOT NULL REFERENCES decks(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  parent_rev_id TEXT,
  src_hash TEXT NOT NULL,
  build_hash TEXT NOT NULL,
  kumu_commit TEXT NOT NULL,
  viewer_path TEXT NOT NULL,
  composer TEXT NOT NULL,
  copyright TEXT NOT NULL,
  company TEXT NOT NULL,
  page_count INTEGER NOT NULL,
  error_count INTEGER NOT NULL,
  warn_count INTEGER NOT NULL,
  storage_bytes INTEGER NOT NULL CHECK (storage_bytes >= 0),
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_revisions_deck ON deck_revisions(deck_id, created_at DESC);
CREATE INDEX idx_revisions_owner ON deck_revisions(owner_id);

CREATE TABLE deploy_tokens (
  token_hash TEXT PRIMARY KEY,
  deck_id TEXT NOT NULL,
  owner_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK (mode IN ('create', 'update')),
  expected_rev_id TEXT,
  initial_slug TEXT,
  initial_visibility TEXT CHECK (initial_visibility IN ('private', 'unlisted', 'public')),
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  claim_id TEXT UNIQUE
);
CREATE INDEX idx_deploy_tokens_exp ON deploy_tokens(expires_at);

CREATE TABLE request_limits (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TRIGGER decks_quota BEFORE INSERT ON decks BEGIN
  SELECT CASE WHEN (SELECT COUNT(*) FROM decks WHERE owner_id = NEW.owner_id) >=
    (SELECT max_decks FROM storage_accounts WHERE owner_id = NEW.owner_id)
    THEN RAISE(ABORT, 'DECK_QUOTA_EXCEEDED') END;
END;

CREATE TRIGGER revision_quota BEFORE INSERT ON deck_revisions BEGIN
  SELECT CASE WHEN (SELECT used_bytes + NEW.storage_bytes > max_bytes FROM storage_accounts WHERE owner_id = NEW.owner_id)
    THEN RAISE(ABORT, 'STORAGE_QUOTA_EXCEEDED') END;
END;

CREATE TRIGGER revision_storage_insert AFTER INSERT ON deck_revisions BEGIN
  UPDATE storage_accounts SET used_bytes = used_bytes + NEW.storage_bytes WHERE owner_id = NEW.owner_id;
END;

CREATE TRIGGER revision_storage_delete AFTER DELETE ON deck_revisions BEGIN
  UPDATE storage_accounts SET used_bytes = used_bytes - OLD.storage_bytes WHERE owner_id = OLD.owner_id;
END;
