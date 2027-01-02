-- Saved views of the Dependencies page: the surface "dependencies", whose
-- filter is the page's URL state (range, environment, app, endpoint, kind,
-- failed only), as the UI owns it. Numbered after 00095 (traces), which came
-- after main-sandbox's 00092 and 00093 when module/traces-v2 merged.

-- +goose Up
ALTER TABLE saved_views
    DROP CONSTRAINT IF EXISTS saved_views_surface_check,
    ADD CONSTRAINT saved_views_surface_check CHECK (surface IN (
        'explore', 'endpoints', 'errors', 'performance', 'consumers', 'apps', 'logs', 'traces', 'dependencies'));

-- +goose Down
DELETE FROM saved_views WHERE surface = 'dependencies';
ALTER TABLE saved_views
    DROP CONSTRAINT IF EXISTS saved_views_surface_check,
    ADD CONSTRAINT saved_views_surface_check CHECK (surface IN (
        'explore', 'endpoints', 'errors', 'performance', 'consumers', 'apps', 'logs', 'traces'));
