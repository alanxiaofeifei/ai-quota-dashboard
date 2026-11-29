-- Additive: at most one live Antigravity account may use the collector's primary HOME (home IS NULL).
-- Further Antigravity accounts keep a distinct isolated HOME (collector_isolated_home).
CREATE UNIQUE INDEX collector_primary_home ON collector_accounts(provider)
 WHERE provider='antigravity' AND home IS NULL AND removed_at IS NULL;
