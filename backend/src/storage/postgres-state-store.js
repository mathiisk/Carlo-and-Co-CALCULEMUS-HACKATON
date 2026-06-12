const { randomUUID } = require('crypto');
const { emptyState, normalizeState } = require('../state');

const DEFAULT_USER_ID = '00000000-0000-4000-8000-000000000001';
const DEFAULT_COURSE_ID = '00000000-0000-4000-8000-000000000002';

function asIso(value) {
  if (!value) return new Date().toISOString();
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

class PostgresStateStore {
  constructor({
    pool,
    userId = process.env.DEFAULT_USER_ID || DEFAULT_USER_ID,
    courseId = process.env.DEFAULT_COURSE_ID || DEFAULT_COURSE_ID,
  }) {
    this.driver = 'postgres';
    this.pool = pool;
    this.userId = userId;
    this.courseId = courseId;
  }

  async init() {
    await this.pool.query('SELECT 1');
    await this.ensureScope(this.pool);
  }

  async ensureScope(queryable) {
    await queryable.query(
      `INSERT INTO app_users (id, email, display_name)
       VALUES ($1, $2, $3)
       ON CONFLICT (id) DO NOTHING`,
      [
        this.userId,
        process.env.DEFAULT_USER_EMAIL
          || (this.userId === DEFAULT_USER_ID ? 'local@carlo.invalid' : `${this.userId}@carlo.invalid`),
        'Local User',
      ],
    );
    await queryable.query(
      `INSERT INTO courses (id, slug, name, created_by)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO NOTHING`,
      [
        this.courseId,
        process.env.DEFAULT_COURSE_SLUG
          || (this.courseId === DEFAULT_COURSE_ID ? 'default-course' : `course-${this.courseId}`),
        'Default Course',
        this.userId,
      ],
    );
    await queryable.query(
      `INSERT INTO course_memberships (course_id, user_id, role)
       VALUES ($1, $2, 'owner')
       ON CONFLICT (course_id, user_id) DO NOTHING`,
      [this.courseId, this.userId],
    );
    await queryable.query(
      `INSERT INTO progress (course_id, user_id)
       VALUES ($1, $2)
       ON CONFLICT (course_id, user_id) DO NOTHING`,
      [this.courseId, this.userId],
    );
  }

  async read() {
    return this.readFrom(this.pool);
  }

  async readFrom(queryable) {
    const filesResult = await queryable.query(
      `SELECT id, original_name, stored_name, size_bytes, mime_type, uploaded_at,
              status, error, extracted_text, summary
       FROM files WHERE course_id = $1 ORDER BY uploaded_at ASC`,
      [this.courseId],
    );
    const chunksResult = await queryable.query(
      `SELECT file_id, chunk_index, content, source_location
       FROM file_chunks WHERE course_id = $1 ORDER BY file_id, chunk_index ASC`,
      [this.courseId],
    );
    const flashcardsResult = await queryable.query(
      `SELECT id, front, back, topic, source, card_type, position
       FROM flashcards WHERE course_id = $1 AND user_id = $2
       ORDER BY position ASC, created_at ASC`,
      [this.courseId, this.userId],
    );
    const quizResult = await queryable.query(
      `SELECT id, question, options, correct_index, topic, source, explanation, position
       FROM quiz_questions WHERE course_id = $1 AND user_id = $2
       ORDER BY position ASC, created_at ASC`,
      [this.courseId, this.userId],
    );
    const deadlinesResult = await queryable.query(
      `SELECT id, title, to_char(due_date, 'YYYY-MM-DD') AS due_date, source, status
       FROM deadlines WHERE course_id = $1 AND user_id = $2
       ORDER BY due_date ASC NULLS LAST, created_at ASC`,
      [this.courseId, this.userId],
    );
    const progressResult = await queryable.query(
      `SELECT xp, streak, level, weak_topics, completed_tasks, activity_log,
              reviewed_cards, to_char(last_activity_date, 'YYYY-MM-DD') AS last_activity_date
       FROM progress WHERE course_id = $1 AND user_id = $2`,
      [this.courseId, this.userId],
    );
    const historyResult = await queryable.query(
      `SELECT * FROM (
         SELECT id, score, total, percent, created_at
         FROM quiz_attempts WHERE course_id = $1 AND user_id = $2
         ORDER BY created_at DESC LIMIT 20
       ) recent_attempts
       ORDER BY created_at ASC`,
      [this.courseId, this.userId],
    );
    const chatResult = await queryable.query(
      `SELECT id, thread_id, message, answer, confidence, sources, used_rag, mode, created_at
       FROM chat_exchanges
       WHERE course_id = $1 AND user_id = $2
       ORDER BY created_at ASC`,
      [this.courseId, this.userId],
    );
    const chatsResult = await queryable.query(
      `SELECT id, title, created_at, updated_at
       FROM chat_threads
       WHERE course_id = $1 AND user_id = $2
       ORDER BY updated_at DESC`,
      [this.courseId, this.userId],
    );

    const progressRow = progressResult.rows[0] || {};
    return normalizeState({
      files: filesResult.rows.map((row) => ({
        id: row.id,
        originalName: row.original_name,
        storedName: row.stored_name,
        size: Number(row.size_bytes),
        mimeType: row.mime_type,
        uploadedAt: asIso(row.uploaded_at),
        status: row.status,
        error: row.error,
        text: row.extracted_text,
        summary: row.summary,
        ragChunks: chunksResult.rows
          .filter((chunk) => chunk.file_id === row.id)
          .map((chunk) => ({
            text: chunk.content,
            ...(chunk.source_location || {}),
          })),
      })),
      flashcards: flashcardsResult.rows.map((row) => ({
        id: row.id,
        front: row.front,
        back: row.back,
        topic: row.topic,
        source: row.source,
        type: row.card_type,
      })),
      quiz: quizResult.rows.map((row) => ({
        id: row.id,
        question: row.question,
        options: row.options,
        correctIndex: row.correct_index,
        topic: row.topic,
        source: row.source,
        explanation: row.explanation,
        order: row.position,
      })),
      deadlines: deadlinesResult.rows.map((row) => ({
        id: row.id,
        title: row.title,
        date: row.due_date,
        source: row.source,
        status: row.status,
      })),
      progress: {
        xp: progressRow.xp || 0,
        streak: progressRow.streak || 0,
        level: progressRow.level || 1,
        weakTopics: progressRow.weak_topics || [],
        completedTasks: progressRow.completed_tasks || [],
        activityLog: progressRow.activity_log || [],
        reviewedCards: progressRow.reviewed_cards || [],
        lastActivityDate: progressRow.last_activity_date,
        quizHistory: historyResult.rows.map((row) => ({
          id: row.id,
          score: row.score,
          total: row.total,
          percent: row.percent,
          createdAt: asIso(row.created_at),
        })),
      },
      chats: chatsResult.rows.map((chat) => ({
        id: chat.id,
        title: chat.title,
        createdAt: asIso(chat.created_at),
        updatedAt: asIso(chat.updated_at),
        messages: chatResult.rows
          .filter((row) => row.thread_id === chat.id)
          .map((row) => ({
            id: row.id,
            message: row.message,
            answer: row.answer,
            confidence: row.confidence,
            sources: row.sources || [],
            usedRag: row.used_rag,
            mode: row.mode,
            createdAt: asIso(row.created_at),
          })),
      })),
      activeChatId: chatsResult.rows[0]?.id || null,
    });
  }

  async write(value) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        [`${this.courseId}:${this.userId}`],
      );
      await this.ensureScope(client);
      await this.writeWithClient(client, value);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async update(mutator) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        [`${this.courseId}:${this.userId}`],
      );
      await this.ensureScope(client);
      const state = await this.readFrom(client);
      const result = await mutator(state);
      await this.writeWithClient(client, state);
      await client.query('COMMIT');
      return result === undefined ? state : result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async writeWithClient(client, value) {
    const state = normalizeState(value);
    await this.replaceFiles(client, state.files);
    await this.replaceFileChunks(client, state.files);
    await this.replaceFlashcards(client, state.flashcards);
    await this.replaceQuiz(client, state.quiz);
    await this.replaceDeadlines(client, state.deadlines);
    await this.replaceProgress(client, state.progress);
    await this.replaceQuizHistory(client, state.progress.quizHistory);
    await this.replaceChats(client, state.chats);
  }

  async replaceFiles(client, files) {
    const ids = files.map((file) => file.id);
    await client.query(
      `DELETE FROM files
       WHERE course_id = $1 AND NOT (id = ANY($2::uuid[]))`,
      [this.courseId, ids],
    );
    for (const file of files) {
      await client.query(
        `INSERT INTO files (
           id, course_id, uploaded_by, original_name, stored_name, size_bytes,
           mime_type, uploaded_at, status, error, extracted_text, summary
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT (id) DO UPDATE SET
           original_name = EXCLUDED.original_name,
           stored_name = EXCLUDED.stored_name,
           size_bytes = EXCLUDED.size_bytes,
           mime_type = EXCLUDED.mime_type,
           uploaded_at = EXCLUDED.uploaded_at,
           status = EXCLUDED.status,
           error = EXCLUDED.error,
           extracted_text = EXCLUDED.extracted_text,
           summary = EXCLUDED.summary,
           updated_at = now()`,
        [
          file.id, this.courseId, this.userId, file.originalName, file.storedName,
          file.size || 0, file.mimeType, file.uploadedAt, file.status, file.error,
          file.text || '', file.summary || '',
        ],
      );
    }
  }

  async replaceFileChunks(client, files) {
    await client.query('DELETE FROM file_chunks WHERE course_id = $1', [this.courseId]);
    for (const file of files) {
      for (const [index, chunk] of (file.ragChunks || []).entries()) {
        const location = {};
        for (const key of ['page', 'slide', 'section']) {
          if (chunk[key] !== undefined && chunk[key] !== null) location[key] = chunk[key];
        }
        await client.query(
          `INSERT INTO file_chunks (
             id, file_id, course_id, chunk_index, content, source_location
           ) VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
          [
            randomUUID(), file.id, this.courseId, index,
            chunk.text || '', JSON.stringify(location),
          ],
        );
      }
    }
  }

  async replaceFlashcards(client, flashcards) {
    await client.query(
      'DELETE FROM flashcards WHERE course_id = $1 AND user_id = $2',
      [this.courseId, this.userId],
    );
    for (const [position, card] of flashcards.entries()) {
      await client.query(
        `INSERT INTO flashcards (
           id, course_id, user_id, front, back, topic, source, card_type, position
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          card.id, this.courseId, this.userId, card.front, card.back, card.topic,
          card.source, card.type, position + 1,
        ],
      );
    }
  }

  async replaceQuiz(client, quiz) {
    await client.query(
      'DELETE FROM quiz_questions WHERE course_id = $1 AND user_id = $2',
      [this.courseId, this.userId],
    );
    for (const [position, question] of quiz.entries()) {
      await client.query(
        `INSERT INTO quiz_questions (
           id, course_id, user_id, question, options, correct_index, topic,
           source, explanation, position
         ) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10)`,
        [
          question.id, this.courseId, this.userId, question.question,
          JSON.stringify(question.options || []), question.correctIndex,
          question.topic, question.source, question.explanation,
          question.order || position + 1,
        ],
      );
    }
  }

  async replaceDeadlines(client, deadlines) {
    await client.query(
      'DELETE FROM deadlines WHERE course_id = $1 AND user_id = $2',
      [this.courseId, this.userId],
    );
    for (const deadline of deadlines) {
      await client.query(
        `INSERT INTO deadlines (
           id, course_id, user_id, title, due_date, source, status
         ) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [
          deadline.id, this.courseId, this.userId, deadline.title,
          deadline.date || null, deadline.source, deadline.status,
        ],
      );
    }
  }

  async replaceProgress(client, progress) {
    await client.query(
      `INSERT INTO progress (
         course_id, user_id, xp, streak, level, weak_topics, completed_tasks,
         activity_log, reviewed_cards, last_activity_date, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb,$9::jsonb,$10,now())
       ON CONFLICT (course_id, user_id) DO UPDATE SET
         xp = EXCLUDED.xp,
         streak = EXCLUDED.streak,
         level = EXCLUDED.level,
         weak_topics = EXCLUDED.weak_topics,
         completed_tasks = EXCLUDED.completed_tasks,
         activity_log = EXCLUDED.activity_log,
         reviewed_cards = EXCLUDED.reviewed_cards,
         last_activity_date = EXCLUDED.last_activity_date,
         updated_at = now()`,
      [
        this.courseId, this.userId, progress.xp || 0, progress.streak || 0,
        progress.level || 1, JSON.stringify(progress.weakTopics || []),
        JSON.stringify(progress.completedTasks || []),
        JSON.stringify(progress.activityLog || []),
        JSON.stringify(progress.reviewedCards || []),
        progress.lastActivityDate || null,
      ],
    );
  }

  async replaceQuizHistory(client, history) {
    await client.query(
      'DELETE FROM quiz_attempts WHERE course_id = $1 AND user_id = $2',
      [this.courseId, this.userId],
    );
    for (const attempt of history.slice(-20)) {
      await client.query(
        `INSERT INTO quiz_attempts (
           id, course_id, user_id, score, total, percent, created_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [
          attempt.id, this.courseId, this.userId, attempt.score || 0,
          attempt.total || 0, attempt.percent || 0, attempt.createdAt,
        ],
      );
    }
  }

  async replaceChats(client, chats) {
    await client.query(
      'DELETE FROM chat_exchanges WHERE course_id = $1 AND user_id = $2',
      [this.courseId, this.userId],
    );
    await client.query(
      'DELETE FROM chat_threads WHERE course_id = $1 AND user_id = $2',
      [this.courseId, this.userId],
    );
    for (const chat of chats) {
      await client.query(
        `INSERT INTO chat_threads (
           id, course_id, user_id, title, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6)`,
        [
          chat.id, this.courseId, this.userId, chat.title,
          chat.createdAt, chat.updatedAt,
        ],
      );
      for (const item of (chat.messages || []).slice(-50)) {
        await client.query(
          `INSERT INTO chat_exchanges (
             id, course_id, user_id, thread_id, message, answer, confidence,
             sources, used_rag, mode, created_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11)`,
          [
            item.id, this.courseId, this.userId, chat.id, item.message, item.answer,
            item.confidence, JSON.stringify(item.sources || []),
            Boolean(item.usedRag), item.mode, item.createdAt,
          ],
        );
      }
    }
  }

  async health() {
    const result = await this.pool.query('SELECT current_database() AS database');
    return { ok: true, driver: this.driver, database: result.rows[0].database };
  }

  async close() {
    await this.pool.end();
  }
}

module.exports = { DEFAULT_COURSE_ID, DEFAULT_USER_ID, PostgresStateStore };
