-- Saved views of the Traces page: the surface "traces", whose filter is the
-- page's URL state (range, environment, filters, span search), as the UI owns
-- it.

-- +goose Up
ALTER TABLE saved_views
    DROP CONSTRAINT IF EXISTS saved_views_surface_check,
    ADD CONSTRAINT saved_views_surface_check CHECK (surface IN (
        'explore', 'endpoints', 'errors', 'performance', 'consumers', 'apps', 'logs', 'traces'));

-- +goose Down
DELETE FROM saved_views WHERE surface = 'traces';
ALTER TABLE saved_views
    DROP CONSTRAINT IF EXISTS saved_views_surface_check,
    ADD CONSTRAINT saved_views_surface_check CHECK (surface IN (
        'explore', 'endpoints', 'errors', 'performance', 'consumers', 'apps', 'logs'));
