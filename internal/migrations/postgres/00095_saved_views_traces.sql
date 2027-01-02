-- Saved views of the Traces page: the surface "traces", whose filter is the
-- page's URL state (range, environment, filters, span search), as the UI owns
-- it. First numbered 00092 on module/traces-v2; renumbered when it merged
-- into main-sandbox, which already had 00092 and 00093.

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
