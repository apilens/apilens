-- Sign up asks for a first and last name with the work email (Figma 87:1008).
-- They ride on the pending sign-up email and are applied to the user only
-- when its code (or link) creates the account; an existing account's name is
-- never touched. Each is trimmed, non-blank and at most 100 characters, as
-- users.name allows.

-- +goose Up
ALTER TABLE auth_email_tokens
    ADD COLUMN IF NOT EXISTS first_name text CHECK (first_name IS NULL OR length(first_name) BETWEEN 1 AND 100),
    ADD COLUMN IF NOT EXISTS last_name  text CHECK (last_name IS NULL OR length(last_name) BETWEEN 1 AND 100);

-- +goose Down
ALTER TABLE auth_email_tokens
    DROP COLUMN IF EXISTS first_name,
    DROP COLUMN IF EXISTS last_name;
