-- Only a SHA-256 of a sign-in token is stored, like admin_sessions: a database dump
-- holds no usable sign-in. Hashed in place, so everyone stays signed in.
ALTER TABLE login_sessions RENAME COLUMN session_token TO session_token_hash;
-- When the person last proved who they are (sign-in or a confirmation later on):
-- changing a sign-in method needs a recent one. Old sign-ins count from their start.
ALTER TABLE login_sessions ADD COLUMN authenticated_at TIMESTAMPTZ;
UPDATE login_sessions SET session_token_hash = encode(sha256(convert_to(session_token_hash, 'UTF8')), 'hex'),
  authenticated_at = created_at;
ALTER TABLE login_sessions ALTER COLUMN authenticated_at SET NOT NULL, ALTER COLUMN authenticated_at SET DEFAULT now();
