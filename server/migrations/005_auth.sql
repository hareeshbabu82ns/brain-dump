-- Sign-in: the owner account (password + authenticator app), and one session per signed-in device,
-- each with an optional PIN that unlocks it after it locks itself when idle.

CREATE TABLE IF NOT EXISTS users (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username            text NOT NULL UNIQUE,
  password_hash       text NOT NULL,               -- scrypt, see app/auth.py
  totp_secret         bytea NOT NULL,              -- encrypted with MASTER_KEY
  totp_enabled        boolean NOT NULL DEFAULT false,  -- false until the first code is confirmed
  totp_last_step      bigint NOT NULL DEFAULT 0,   -- last accepted 30 s step: a code works once
  recovery_codes      text[] NOT NULL DEFAULT '{}', -- sha256 of each unused recovery code
  failed_logins       integer NOT NULL DEFAULT 0,
  locked_until        timestamptz,                 -- too many wrong passwords or codes
  lock_after_minutes  integer NOT NULL DEFAULT 5,  -- idle time before a device with a PIN locks
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  id            text PRIMARY KEY,                  -- sha256 of the token in the device's cookie
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device        text,                              -- a name for the device list
  user_agent    text,
  ip            text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen     timestamptz NOT NULL DEFAULT now(),  -- any request
  last_active   timestamptz NOT NULL DEFAULT now(),  -- a request while the app was on screen
  expires_at    timestamptz NOT NULL,
  pin_hash      text,                              -- scrypt; null = no PIN on this device
  pin_failures  integer NOT NULL DEFAULT 0,
  locked        boolean NOT NULL DEFAULT false,    -- locked by hand ("Lock now")
  revoked_at    timestamptz
);

CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id) WHERE revoked_at IS NULL;
