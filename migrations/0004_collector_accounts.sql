-- Account IDs match the collector card IDs. Deliberately no cascading foreign key.
CREATE TABLE collector_accounts (
 id TEXT PRIMARY KEY NOT NULL,
 provider TEXT NOT NULL CHECK (provider IN ('codex','claude','antigravity')),
 label TEXT NOT NULL,
 home TEXT,
 enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
 removed_at INTEGER,
 created_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL,
 UNIQUE (provider,label)
);
CREATE UNIQUE INDEX collector_single_login ON collector_accounts(provider)
 WHERE provider IN ('codex','claude') AND removed_at IS NULL;
CREATE UNIQUE INDEX collector_isolated_home ON collector_accounts(home)
 WHERE home IS NOT NULL AND removed_at IS NULL;
