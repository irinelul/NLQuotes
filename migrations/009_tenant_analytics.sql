-- The old day-only key collides when separate tenant databases are merged.
-- Keep the source table intact for rollback and adopt its history in place
-- only for the original site on an existing single-site database.
CREATE TABLE IF NOT EXISTS analytics_salt_by_tenant (
    tenant_id VARCHAR(50) NOT NULL,
    day DATE NOT NULL,
    salt TEXT NOT NULL,
    PRIMARY KEY (tenant_id, day)
);

INSERT INTO analytics_salt_by_tenant (tenant_id, day, salt)
SELECT first_site.tenant_id, s.day, s.salt
FROM analytics_salt s
CROSS JOIN (SELECT tenant_id FROM analytics_events ORDER BY id LIMIT 1) first_site
ON CONFLICT DO NOTHING;

-- Live events leave legacy_id NULL. Positive IDs come from each site's
-- source DB. Negative IDs preserve extra events from a forked snapshot.
ALTER TABLE analytics_events ADD COLUMN IF NOT EXISTS legacy_id BIGINT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_analytics_events_legacy
    ON analytics_events (tenant_id, legacy_id) WHERE legacy_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_analytics_events_tenant_time
    ON analytics_events (tenant_id, created_at DESC);
