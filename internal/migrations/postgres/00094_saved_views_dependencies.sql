-- Saved views of the Dependencies page: the surface "dependencies", whose
-- filter is the page's URL state (range, environment, app, endpoint, kind,
-- failed only), as the UI owns it. Numbered 00094 because main-sandbox already
-- has 00093.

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
