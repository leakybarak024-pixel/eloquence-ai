-- Clerk now owns passwords, verification and sessions.
ALTER TABLE users ADD COLUMN clerk_user_id text;
CREATE UNIQUE INDEX users_clerk_user_id_key ON users (clerk_user_id) WHERE clerk_user_id IS NOT NULL;
ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;