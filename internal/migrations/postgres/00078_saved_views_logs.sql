-- Saved views of the Logs page (ADR 0025): the surface "logs", whose filter
-- is the page's URL state (range, environment, search, level, conditions,
-- columns), as the UI owns it.

-- +goose Up
ALTER TABLE saved_views
    DROP CONSTRAINT IF EXISTS saved_views_surface_check,
    ADD CONSTRAINT saved_views_surface_check CHECK (surface IN (
        'explore', 'endpoints', 'errors', 'performance', 'consumers', 'apps', 'logs'));

-- +goose Down
DELETE FROM saved_views WHERE surface = 'logs';
ALTER TABLE saved_views
    DROP CONSTRAINT IF EXISTS saved_views_surface_check,
    ADD CONSTRAINT saved_views_surface_check CHECK (surface IN (
        'explore', 'endpoints', 'errors', 'performance', 'consumers', 'apps'));
