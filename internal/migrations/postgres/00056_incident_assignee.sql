-- Respond to an Incident (ADR 0012): the one project member an Incident is
-- assigned to. assignee_id is NULL while nobody is; deleting the user clears it.

-- +goose Up
ALTER TABLE incidents
    ADD COLUMN IF NOT EXISTS assignee_id uuid REFERENCES users (id) ON DELETE SET NULL;

-- +goose Down
ALTER TABLE incidents DROP COLUMN IF EXISTS assignee_id;
