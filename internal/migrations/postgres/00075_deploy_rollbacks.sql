-- Rollbacks (Incidents v2 ticket 08): a Release that served before, was
-- replaced and was absent for 10 minutes becomes a new Deploy marked
-- rollback. It repeats the Release's (release, commit), so uniqueness holds
-- for the first Deploy of a Release only; a Rollback is unique per time.

-- +goose Up
ALTER TABLE deploys DROP CONSTRAINT deploys_project_id_app_id_environment_release_commit_key;
CREATE UNIQUE INDEX deploys_release_unique ON deploys (project_id, app_id, environment, release, commit) WHERE NOT rollback;
CREATE UNIQUE INDEX deploys_rollback_unique ON deploys (project_id, app_id, environment, release, commit, first_seen) WHERE rollback;

-- +goose Down
DROP INDEX deploys_rollback_unique;
DROP INDEX deploys_release_unique;
DELETE FROM deploys WHERE rollback;
ALTER TABLE deploys ADD CONSTRAINT deploys_project_id_app_id_environment_release_commit_key UNIQUE (project_id, app_id, environment, release, commit);
