-- Incident notifications of non-production environments (Incidents ticket 06).
--
-- environments.incident_notifications is the per-environment switch: an
-- Incident in a non-production environment (is_production = false) is
-- recorded and gets a "not notified: non-production" Timeline entry unless
-- its environment's switch is on. Production environments always notify; the
-- switch is ignored for them. Project admins set it in project settings
-- (environment.updated in the audit log). It starts off.

-- +goose Up
ALTER TABLE environments
    ADD COLUMN IF NOT EXISTS incident_notifications boolean NOT NULL DEFAULT false;

-- +goose Down
ALTER TABLE environments DROP COLUMN IF EXISTS incident_notifications;
