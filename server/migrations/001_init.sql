CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS spaces (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name          text NOT NULL,
  kind          text NOT NULL DEFAULT 'normal' CHECK (kind IN ('normal', 'secured')),
  color         text,
  wrapped_key   bytea,            -- secured spaces only: data key wrapped by MASTER_KEY
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  deleted_at    timestamptz
);

CREATE TABLE IF NOT EXISTS items (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  space_id         uuid NOT NULL REFERENCES spaces(id),
  kind             text NOT NULL CHECK (kind IN ('voice', 'text', 'link', 'image', 'file')),
  title            text,
  body             text,           -- ciphertext (base64) in secured spaces
  source_url       text,
  file_key         text,           -- object storage key
  transcript       text,           -- ciphertext (base64) in secured spaces
  language         text,
  tags             text[] NOT NULL DEFAULT '{}',
  status           text NOT NULL DEFAULT 'inbox'
                   CHECK (status IN ('inbox', 'todo', 'in_progress', 'waiting', 'done', 'archived')),
  flag             text,           -- color name, null when not flagged
  priority         smallint,       -- 1 high, 2 medium, 3 low
  remind_at        timestamptz,
  remind_has_time  boolean NOT NULL DEFAULT false,
  due_at           timestamptz,
  rrule            text,           -- RFC 5545 repeat rule, e.g. FREQ=WEEKLY;INTERVAL=2;BYDAY=MO
  repeat_from      text CHECK (repeat_from IN ('schedule', 'completion')),
  processing_state text NOT NULL DEFAULT 'pending'
                   CHECK (processing_state IN ('pending', 'uploading', 'processing', 'ready', 'failed')),
  embedding        vector(1024),   -- bge-m3; left null in secured spaces
  client_id        text NOT NULL,  -- set by the device, makes retries safe
  device_id        text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  UNIQUE (device_id, client_id)
);

CREATE INDEX IF NOT EXISTS items_space_updated ON items (space_id, updated_at);
CREATE INDEX IF NOT EXISTS items_remind ON items (remind_at) WHERE remind_at IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS items_due ON items (due_at) WHERE due_at IS NOT NULL AND deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS completions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id      uuid NOT NULL REFERENCES items(id),
  done_at      timestamptz NOT NULL DEFAULT now(),
  due_was      timestamptz
);
