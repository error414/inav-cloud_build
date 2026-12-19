-- Admin accounts kept in the DB, next to the built-in one from .env. All of them have full rights.
CREATE TABLE users (
	id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	username      text NOT NULL,
	password_hash text NOT NULL,
	-- NULL = never expires
	expires_at    timestamptz,
	last_login_at timestamptz,
	created_at    timestamptz NOT NULL DEFAULT now()
);

-- User names differ by more than letter case.
CREATE UNIQUE INDEX users_username_idx ON users (lower(username));

-- Sign-in attempts through the admin sign-in form, successful or not. Holds the name instead of
-- a reference, so that it outlives the account.
CREATE TABLE login_log (
	id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	at         timestamptz NOT NULL DEFAULT now(),
	username   text NOT NULL,
	ip         text,
	user_agent text,
	success    boolean NOT NULL,
	-- NULL on success, otherwise: unknown_user, wrong_password, expired
	reason     text
);

CREATE INDEX login_log_at_idx ON login_log (at DESC);
