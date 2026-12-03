-- Error-response Issues (Incidents ticket 13): an Issue of source 'response'
-- groups the responses of one status and normalised message (status_code was
-- already on issues).
--
--   server_caused  for a 4xx Issue: 'suggested' (its message matched the
--                  built-in keywords; counts as a server failure until
--                  rejected), 'confirmed' or 'rejected' (a person's choice,
--                  which sticks). NULL for exceptions and 5xx responses.
--   example        one redacted example of the raw response message

-- +goose Up
ALTER TABLE issues
    ADD COLUMN IF NOT EXISTS server_caused text CHECK (server_caused IN ('suggested', 'confirmed', 'rejected')),
    ADD COLUMN IF NOT EXISTS example       text NOT NULL DEFAULT '';

-- Error burn reads the 4xx Issues that count as server failures.
CREATE INDEX IF NOT EXISTS issues_server_caused ON issues (project_id, app_id)
    WHERE source = 'response' AND server_caused IN ('suggested', 'confirmed');

-- +goose Down
DROP INDEX IF EXISTS issues_server_caused;
ALTER TABLE issues
    DROP COLUMN IF EXISTS example,
    DROP COLUMN IF EXISTS server_caused;
