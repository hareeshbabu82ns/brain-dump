-- AI providers and the models picked from each, plus app-wide settings (default models).

CREATE TABLE IF NOT EXISTS ai_providers (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('openai', 'ollama', 'anthropic', 'indic-speak')),
  base_url    text NOT NULL,
  api_key     bytea,                         -- encrypted with MASTER_KEY; never sent to clients
  models      jsonb NOT NULL DEFAULT '[]',   -- the models picked for use: [{"id": "...", "kind": "text" | "speech"}]
  enabled     boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS app_settings (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- The speech model a recording asked for ("<provider id>:<model>"); empty means the default.
ALTER TABLE items ADD COLUMN IF NOT EXISTS asr_model text;
