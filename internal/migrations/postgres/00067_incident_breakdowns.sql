-- +goose Up
-- Breakdowns (Incidents ticket 21): what an Incident's failures are
-- over-represented in, cached with the Impact summary every 5 minutes while
-- the Incident is open and frozen once its Impact is final.
ALTER TABLE incidents ADD COLUMN breakdowns jsonb;

-- +goose Down
ALTER TABLE incidents DROP COLUMN breakdowns;
