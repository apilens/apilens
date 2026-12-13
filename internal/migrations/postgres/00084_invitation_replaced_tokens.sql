-- Invitation tokens a resend replaced (task 31): resending rotates
-- invitations.token_hash, so without this the old link could only answer
-- "not found". Keeping the old hash lets it answer "there's a newer
-- invitation" instead. Like token_hash, only the SHA-256 is stored.
--
--   invitations 1 ──< invitation_replaced_tokens.invitation_id  (cascade)

-- +goose Up
CREATE TABLE IF NOT EXISTS invitation_replaced_tokens (
    token_hash    text        PRIMARY KEY CHECK (length(token_hash) > 0),
    invitation_id uuid        NOT NULL REFERENCES invitations (id) ON DELETE CASCADE,
    replaced_at   timestamptz NOT NULL DEFAULT now()
);
-- Backs ON DELETE CASCADE from invitations.
CREATE INDEX IF NOT EXISTS invitation_replaced_tokens_invitation
    ON invitation_replaced_tokens (invitation_id);

-- +goose Down
DROP TABLE IF EXISTS invitation_replaced_tokens;
