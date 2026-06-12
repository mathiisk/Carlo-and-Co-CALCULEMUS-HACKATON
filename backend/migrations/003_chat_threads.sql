CREATE TABLE chat_threads (
  id uuid PRIMARY KEY,
  course_id uuid NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  title text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX chat_threads_scope_idx
  ON chat_threads (course_id, user_id, updated_at DESC);

ALTER TABLE chat_exchanges
  ADD COLUMN thread_id uuid REFERENCES chat_threads(id) ON DELETE CASCADE;

INSERT INTO chat_threads (id, course_id, user_id, title, created_at, updated_at)
SELECT
  md5(course_id::text || ':' || user_id::text)::uuid,
  course_id,
  user_id,
  'Previous chat',
  min(created_at),
  max(created_at)
FROM chat_exchanges
GROUP BY course_id, user_id;

UPDATE chat_exchanges
SET thread_id = md5(course_id::text || ':' || user_id::text)::uuid
WHERE thread_id IS NULL;

ALTER TABLE chat_exchanges
  ALTER COLUMN thread_id SET NOT NULL;

CREATE INDEX chat_exchanges_thread_idx
  ON chat_exchanges (thread_id, created_at ASC);
