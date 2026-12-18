-- Core capture: space icons and order, file details, link previews, completion time and search.
-- Safe to run on every start.

ALTER TABLE spaces ADD COLUMN IF NOT EXISTS icon text;
ALTER TABLE spaces ADD COLUMN IF NOT EXISTS sort_order integer NOT NULL DEFAULT 0;

ALTER TABLE items ADD COLUMN IF NOT EXISTS file_name text;    -- the name it was uploaded with
ALTER TABLE items ADD COLUMN IF NOT EXISTS file_type text;    -- its content type
ALTER TABLE items ADD COLUMN IF NOT EXISTS file_size bigint;  -- bytes, before encryption
ALTER TABLE items ADD COLUMN IF NOT EXISTS link_meta jsonb;   -- link preview: title, description, image, site
ALTER TABLE items ADD COLUMN IF NOT EXISTS completed_at timestamptz;
ALTER TABLE items ADD COLUMN IF NOT EXISTS due_has_time boolean NOT NULL DEFAULT false;

-- Full-text search over the plain text of an item. 'simple' does no stemming, so Telugu and
-- other scripts match word for word. Secured spaces hold ciphertext here, so searches skip them.
-- Tags are matched separately (array_to_string is not immutable, so it can't go in here).
ALTER TABLE items ADD COLUMN IF NOT EXISTS search tsvector GENERATED ALWAYS AS (
  to_tsvector('simple',
    coalesce(title, '') || ' ' || coalesce(body, '') || ' ' || coalesce(transcript, '') || ' ' ||
    coalesce(source_url, '') || ' ' || coalesce(file_name, ''))
) STORED;

CREATE INDEX IF NOT EXISTS items_search ON items USING gin (search);
CREATE INDEX IF NOT EXISTS items_open_created ON items (created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS items_flagged ON items (flag) WHERE flag IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS completions_item ON completions (item_id, done_at);

-- Notes, links and files need no processing to be readable; older rows were left 'pending'.
UPDATE items SET processing_state = 'ready'
 WHERE processing_state = 'pending' AND kind IN ('text', 'image', 'file');
