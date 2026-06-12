CREATE TABLE app_users (
  id uuid PRIMARY KEY,
  email text NOT NULL UNIQUE,
  display_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE courses (
  id uuid PRIMARY KEY,
  slug text NOT NULL UNIQUE,
  name text NOT NULL,
  created_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE course_memberships (
  course_id uuid NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('owner', 'editor', 'student')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (course_id, user_id)
);

CREATE TABLE files (
  id uuid PRIMARY KEY,
  course_id uuid NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  uploaded_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
  original_name text NOT NULL,
  stored_name text NOT NULL,
  size_bytes bigint NOT NULL CHECK (size_bytes >= 0),
  mime_type text,
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL CHECK (status IN ('processed', 'no_text_found', 'error', 'pending', 'processing')),
  error text,
  extracted_text text NOT NULL DEFAULT '',
  summary text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX files_course_uploaded_at_idx ON files (course_id, uploaded_at DESC);

CREATE TABLE file_chunks (
  id uuid PRIMARY KEY,
  file_id uuid NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  course_id uuid NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  chunk_index integer NOT NULL CHECK (chunk_index >= 0),
  content text NOT NULL,
  source_location jsonb NOT NULL DEFAULT '{}'::jsonb,
  embedding_model text,
  embedding_reference text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (file_id, chunk_index)
);

CREATE INDEX file_chunks_course_idx ON file_chunks (course_id);

CREATE TABLE flashcards (
  id uuid PRIMARY KEY,
  course_id uuid NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  source_file_id uuid REFERENCES files(id) ON DELETE SET NULL,
  front text NOT NULL,
  back text NOT NULL,
  topic text,
  source text,
  card_type text,
  position integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX flashcards_scope_idx ON flashcards (course_id, user_id, position);

CREATE TABLE quiz_questions (
  id uuid PRIMARY KEY,
  course_id uuid NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  source_file_id uuid REFERENCES files(id) ON DELETE SET NULL,
  question text NOT NULL,
  options jsonb NOT NULL CHECK (jsonb_typeof(options) = 'array'),
  correct_index integer NOT NULL CHECK (correct_index >= 0),
  topic text,
  source text,
  explanation text,
  position integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX quiz_questions_scope_idx ON quiz_questions (course_id, user_id, position);

CREATE TABLE deadlines (
  id uuid PRIMARY KEY,
  course_id uuid NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  source_file_id uuid REFERENCES files(id) ON DELETE SET NULL,
  title text NOT NULL,
  due_date date,
  source text,
  status text NOT NULL DEFAULT 'detected',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX deadlines_scope_idx ON deadlines (course_id, user_id, due_date);

CREATE TABLE progress (
  course_id uuid NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  xp integer NOT NULL DEFAULT 0 CHECK (xp >= 0),
  streak integer NOT NULL DEFAULT 0 CHECK (streak >= 0),
  level integer NOT NULL DEFAULT 1 CHECK (level >= 1),
  weak_topics jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(weak_topics) = 'array'),
  completed_tasks jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(completed_tasks) = 'array'),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (course_id, user_id)
);

CREATE TABLE quiz_attempts (
  id uuid PRIMARY KEY,
  course_id uuid NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  score integer NOT NULL CHECK (score >= 0),
  total integer NOT NULL CHECK (total >= 0),
  percent integer NOT NULL CHECK (percent BETWEEN 0 AND 100),
  review jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX quiz_attempts_scope_idx ON quiz_attempts (course_id, user_id, created_at DESC);

CREATE TABLE chat_exchanges (
  id uuid PRIMARY KEY,
  course_id uuid NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  message text NOT NULL,
  answer text NOT NULL,
  confidence text,
  sources jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(sources) = 'array'),
  used_rag boolean NOT NULL DEFAULT false,
  mode text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX chat_exchanges_scope_idx ON chat_exchanges (course_id, user_id, created_at DESC);
