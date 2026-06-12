ALTER TABLE progress
  ADD COLUMN activity_log jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(activity_log) = 'array'),
  ADD COLUMN reviewed_cards jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(reviewed_cards) = 'array'),
  ADD COLUMN last_activity_date date;
