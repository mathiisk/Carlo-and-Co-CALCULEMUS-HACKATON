const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const multer = require('multer');
const { rateLimit } = require('express-rate-limit');
const fsp = require('fs/promises');
const path = require('path');
const { randomUUID } = require('crypto');

require('dotenv').config({ path: path.join(__dirname, '.env'), quiet: true });

const packageJson = require('./package.json');
const { emptyState } = require('./src/state');
const { createStateStore } = require('./src/storage');

function envInt(name, fallback, minimum = 0) {
  const value = Number.parseInt(process.env[name] || '', 10);
  return Number.isFinite(value) && value >= minimum ? value : fallback;
}

function envBool(name, fallback) {
  const value = process.env[name];
  if (value == null) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
}

const NODE_ENV = process.env.NODE_ENV || 'development';
const HOST = process.env.HOST || '127.0.0.1';
const PORT = envInt('PORT', 3001, 0);
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const UPLOAD_DIR = path.resolve(process.env.UPLOAD_DIR || path.join(__dirname, 'uploads'));
const FRONTEND_DIR = path.join(__dirname, '..', 'frontend');
const FRONTEND_URLS = (process.env.FRONTEND_URLS || process.env.FRONTEND_URL || 'http://localhost:3001,http://127.0.0.1:3001,http://localhost:3000,http://127.0.0.1:3000')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean);
const RAG_SERVICE_URL = process.env.RAG_SERVICE_URL || 'http://localhost:8000';
const RAG_COURSE_ID = process.env.RAG_COURSE_ID || 'default_course';
const MAX_JSON_SIZE = process.env.MAX_JSON_SIZE || '1mb';
const MAX_FILE_SIZE_MB = envInt('MAX_FILE_SIZE_MB', 25, 1);
const MAX_FILES_PER_UPLOAD = envInt('MAX_FILES_PER_UPLOAD', 100, 1);
const API_RATE_LIMIT_PER_MINUTE = envInt('API_RATE_LIMIT_PER_MINUTE', 120, 1);
const CHAT_RATE_LIMIT_PER_MINUTE = envInt('CHAT_RATE_LIMIT_PER_MINUTE', 20, 1);
const SERVE_FRONTEND = envBool('SERVE_FRONTEND', true);
const LOG_REQUESTS = envBool('LOG_REQUESTS', NODE_ENV !== 'test');
const ALLOWED_EXTENSIONS = new Set(['.pdf', '.docx', '.pptx', '.txt', '.md', '.csv', '.json']);
const stateStore = createStateStore({
  driver: process.env.STORAGE_DRIVER || 'json',
  dataDir: DATA_DIR,
});

const app = express();
app.disable('x-powered-by');
app.use(helmet(NODE_ENV === 'production' ? {} : {
  strictTransportSecurity: false,
  contentSecurityPolicy: {
    directives: {
      upgradeInsecureRequests: null,
    },
  },
}));
app.use(cors({
  origin(origin, callback) {
    if (!origin || FRONTEND_URLS.includes('*') || FRONTEND_URLS.includes(origin)) {
      callback(null, true);
      return;
    }
    const error = new Error('Origin is not allowed by CORS');
    error.status = 403;
    callback(error);
  },
}));
app.use(express.json({ limit: MAX_JSON_SIZE }));

if (process.env.TRUST_PROXY) {
  const trustProxy = Number.isNaN(Number(process.env.TRUST_PROXY))
    ? process.env.TRUST_PROXY
    : Number(process.env.TRUST_PROXY);
  app.set('trust proxy', trustProxy);
}

app.use((req, res, next) => {
  const requestId = req.get('x-request-id') || randomUUID();
  const startedAt = Date.now();
  req.requestId = requestId;
  res.setHeader('x-request-id', requestId);

  if (LOG_REQUESTS) {
    res.on('finish', () => {
      console.log(JSON.stringify({
        level: 'info',
        message: 'request_completed',
        requestId,
        method: req.method,
        path: req.originalUrl,
        status: res.statusCode,
        durationMs: Date.now() - startedAt,
      }));
    });
  }
  next();
});

app.use('/api', rateLimit({
  windowMs: 60_000,
  limit: API_RATE_LIMIT_PER_MINUTE,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many requests. Please try again shortly.' },
}));

const chatRateLimiter = rateLimit({
  windowMs: 60_000,
  limit: CHAT_RATE_LIMIT_PER_MINUTE,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many chat requests. Please try again shortly.' },
});

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, file, cb) => cb(null, `${Date.now()}-${randomUUID()}${path.extname(file.originalname || '').toLowerCase()}`),
});
const upload = multer({
  storage,
  limits: { fileSize: MAX_FILE_SIZE_MB * 1024 * 1024, files: MAX_FILES_PER_UPLOAD },
  fileFilter: (_req, file, callback) => {
    const extension = path.extname(file.originalname || '').toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(extension)) {
      const error = new Error(`Unsupported file type: ${extension || 'unknown'}`);
      error.status = 400;
      callback(error);
      return;
    }
    callback(null, true);
  },
});

const asyncHandler = (handler) => (req, res, next) => {
  Promise.resolve(handler(req, res, next)).catch(next);
};

const emptyDb = emptyState;

async function ensureStorage() {
  await fsp.mkdir(UPLOAD_DIR, { recursive: true });
  await stateStore.init();
}

async function readDb() {
  return stateStore.read();
}

async function updateDb(mutator) {
  return stateStore.update(mutator);
}

function safeText(value = '') {
  return String(value).replace(/\s+/g, ' ').trim();
}

function splitSentences(text) {
  return safeText(text)
    .split(/(?<=[.!?])\s+|\n+/)
    .map(safeText)
    .filter((sentence) => sentence.length >= 45 && sentence.length <= 450);
}

function getKeywordCandidates(text) {
  const stop = new Set('the and that this with from have are for you your into about will can not was were been being when where what which each their there because study lecture course assignment question answer using used use based data model models system student students'.split(' '));
  const words = safeText(text).toLowerCase().match(/[a-z][a-z-]{3,}/g) || [];
  const counts = new Map();
  for (const word of words) {
    if (!stop.has(word)) counts.set(word, (counts.get(word) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 18).map(([word]) => word);
}

async function renderPdfPage(pageData) {
  const content = await pageData.getTextContent({
    normalizeWhitespace: false,
    disableCombineTextItems: false,
  });
  let text = '';
  let lastY;
  for (const item of content.items || []) {
    if (lastY === item.transform[5] || lastY === undefined) {
      text += item.str;
    } else {
      text += `\n${item.str}`;
    }
    lastY = item.transform[5];
  }
  return text.trim();
}

async function extractDocument(filePath, originalName, mimeType) {
  const ext = path.extname(originalName || filePath).toLowerCase();
  if (['.txt', '.md', '.csv', '.json', '.html', '.css', '.js', '.py'].includes(ext)) {
    return { text: await fsp.readFile(filePath, 'utf8'), chunks: [] };
  }
  if (ext === '.docx' || mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
    const mammoth = require('mammoth');
    const result = await mammoth.extractRawText({ path: filePath });
    return { text: result.value || '', chunks: [] };
  }
  if (ext === '.pdf' || mimeType === 'application/pdf') {
    const pdfParse = require('pdf-parse');
    const buffer = await fsp.readFile(filePath);
    const chunks = [];
    const result = await pdfParse(buffer, {
      pagerender: async (pageData) => {
        const text = await renderPdfPage(pageData);
        chunks.push({ text, page: chunks.length + 1 });
        return text;
      },
    });
    return {
      text: result.text || chunks.map((chunk) => chunk.text).join('\n\n'),
      chunks: chunks.filter((chunk) => safeText(chunk.text)),
    };
  }
  if (ext === '.pptx' || mimeType === 'application/vnd.openxmlformats-officedocument.presentationml.presentation') {
    const officeParser = require('officeparser');
    const ast = await officeParser.parseOffice(filePath, {
      ignoreSlideMasters: true,
      ignoreNotes: false,
    });
    const result = await ast.to('text');
    return { text: String(result.value || ''), chunks: [] };
  }
  return { text: '', chunks: [] };
}

function summarizeFile(text) {
  const sentences = splitSentences(text).slice(0, 2);
  if (sentences.length) return sentences.join(' ');
  const fallback = safeText(text).slice(0, 240);
  return fallback || 'Text extraction did not produce readable content yet.';
}

function buildChunks(files) {
  const chunks = [];
  for (const file of files) {
    const sentences = splitSentences(file.text || '');
    const grouped = [];
    for (let i = 0; i < sentences.length; i += 3) {
      grouped.push(sentences.slice(i, i + 3).join(' '));
    }
    if (!grouped.length && safeText(file.text)) {
      grouped.push(safeText(file.text).slice(0, 1800));
    }
    grouped.slice(0, 80).forEach((text, index) => {
      chunks.push({
        id: `${file.id}-chunk-${index + 1}`,
        fileId: file.id,
        fileName: file.originalName,
        source: `${file.originalName} · chunk ${index + 1}`,
        text,
      });
    });
  }
  return chunks;
}

function deriveDocumentFlashcards(files) {
  const cards = [];
  for (const file of files) {
    const sentences = splitSentences(file.text || '');
    const keywords = getKeywordCandidates(file.text || '');

    for (const keyword of keywords.slice(0, 6)) {
      const sentence = sentences.find((s) => s.toLowerCase().includes(keyword));
      if (sentence) {
        cards.push({
          id: randomUUID(),
          front: `According to ${file.originalName}, what is stated about ${keyword}?`,
          back: sentence,
          topic: keyword,
          source: file.originalName,
          type: 'Concept',
        });
      }
    }

  }

  return dedupeBy(cards, (card) => `${card.front}-${card.back.slice(0, 80)}`).slice(0, 24);
}

function deriveDocumentQuiz(flashcards) {
  if (flashcards.length < 4) return [];
  const answers = [...new Set(flashcards.map((card) => card.back))];
  return flashcards.slice(0, Math.min(8, flashcards.length)).flatMap((card, index) => {
    const distractors = answers
      .filter((answer) => answer !== card.back)
      .sort((a, b) => a.localeCompare(b))
      .slice(0, 3);
    if (distractors.length < 3) return [];
    const options = shuffle([card.back, ...distractors]).map((option) => option.slice(0, 180));
    return [{
      id: randomUUID(),
      question: card.front,
      options,
      correctIndex: options.indexOf(card.back.slice(0, 180)),
      topic: card.topic,
      source: card.source,
      explanation: `This answer is grounded in ${card.source}.`,
      order: index + 1,
    }];
  });
}

function normalizeGeneratedStudyMaterials(result, files) {
  const fileNames = new Set(files.map((file) => file.originalName));
  const flashcards = (Array.isArray(result?.flashcards) ? result.flashcards : [])
    .filter((card) => safeText(card.front) && safeText(card.back) && fileNames.has(card.source))
    .map((card) => ({
      id: randomUUID(),
      front: safeText(card.front).slice(0, 300),
      back: safeText(card.back).slice(0, 1200),
      topic: safeText(card.topic || 'uploaded material').slice(0, 100),
      source: card.source,
      type: safeText(card.type || 'Concept').slice(0, 40),
    }))
    .slice(0, 40);

  const quiz = (Array.isArray(result?.quiz) ? result.quiz : [])
    .filter((question) => (
      safeText(question.question)
      && Array.isArray(question.options)
      && question.options.length === 4
      && Number.isInteger(question.correctIndex)
      && question.correctIndex >= 0
      && question.correctIndex < 4
      && fileNames.has(question.source)
    ))
    .map((question, index) => ({
      id: randomUUID(),
      question: safeText(question.question).slice(0, 400),
      options: question.options.map((option) => safeText(option).slice(0, 300)),
      correctIndex: question.correctIndex,
      topic: safeText(question.topic || 'uploaded material').slice(0, 100),
      source: question.source,
      explanation: safeText(question.explanation || '').slice(0, 800),
      order: index + 1,
    }))
    .slice(0, 20);

  return { flashcards, quiz };
}

async function generateStudyMaterials(files) {
  const readableFiles = files.filter((file) => safeText(file.text));
  if (!readableFiles.length) {
    return { flashcards: [], quiz: [], mode: 'no_readable_text' };
  }

  try {
    const result = await postJson(`${RAG_SERVICE_URL}/generate-study-materials`, {
      courseId: RAG_COURSE_ID,
      files: readableFiles.map((file) => ({
        id: file.id,
        name: file.originalName,
        mimeType: file.mimeType,
        text: file.text,
      })),
      flashcardCount: 16,
      quizCount: 8,
    }, 60000);
    return {
      ...normalizeGeneratedStudyMaterials(result, readableFiles),
      mode: result.mode || 'rag_generation',
    };
  } catch (error) {
    const flashcards = deriveDocumentFlashcards(readableFiles);
    return {
      flashcards,
      quiz: deriveDocumentQuiz(flashcards),
      mode: 'document_fallback',
      error: error.message,
    };
  }
}

function dateOnly(year, month, day) {
  const value = new Date(Date.UTC(year, month - 1, day));
  if (
    value.getUTCFullYear() !== year
    || value.getUTCMonth() !== month - 1
    || value.getUTCDate() !== day
  ) {
    return null;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function deriveDeadlines(files) {
  const deadlines = [];
  const monthMap = {
    january: 0, february: 1, march: 2, april: 3, may: 4, june: 5,
    july: 6, august: 7, september: 8, october: 9, november: 10, december: 11,
  };

  for (const file of files) {
    const text = file.text || '';
    const lines = text.split(/\n|(?<=[.!?])\s+/).map(safeText).filter(Boolean);
    const explicitYears = [...text.matchAll(/\b(20\d{2})\b/g)].map((match) => Number(match[1]));
    const baseYear = explicitYears[0] || new Date().getFullYear();
    let inferredYear = baseYear;
    let previousMonth = null;

    for (const line of lines) {
      const looksLikeDeadline = /\b(deadline|due|submit|submission|hand[\s-]?in|exam|self-enrolment|enrollment|closes?|ends?)\b/i.test(line);
      if (!looksLikeDeadline) continue;

      let date = null;
      const iso = line.match(/\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/);
      const dmy = line.match(/\b(\d{1,2})[-/.](\d{1,2})[-/.](20\d{2})\b/);
      const dayMonth = line.match(/\b(\d{1,2})\s+(January|February|March|April|May|June|July|August|September|October|November|December)(?:\s+(20\d{2}))?\b/i);
      const monthDay = line.match(/\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2})(?:,?\s+(20\d{2}))?\b/i);

      if (iso) date = dateOnly(Number(iso[1]), Number(iso[2]), Number(iso[3]));
      else if (dmy) date = dateOnly(Number(dmy[3]), Number(dmy[2]), Number(dmy[1]));
      else if (dayMonth || monthDay) {
        const monthName = dayMonth ? dayMonth[2] : monthDay[1];
        const day = Number(dayMonth ? dayMonth[1] : monthDay[2]);
        const explicitYear = Number(dayMonth ? dayMonth[3] : monthDay[3]) || null;
        const month = monthMap[monthName.toLowerCase()] + 1;

        if (explicitYear) {
          inferredYear = explicitYear;
        } else if (previousMonth && month < previousMonth && previousMonth - month >= 6) {
          inferredYear += 1;
        }
        date = dateOnly(inferredYear, month, day);
        previousMonth = month;
      }

      if (!date) continue;
      deadlines.push({
        id: randomUUID(),
        title: cleanDeadlineTitle(line).slice(0, 160),
        date,
        source: file.originalName,
        status: 'detected',
      });
    }
  }
  return mergeDeadlines(deadlines).slice(0, 20);
}

function cleanDeadlineTitle(value) {
  return safeText(value)
    .replace(/^[\s•➢>*-]+/, '')
    .replace(/^deadline\s*:?\s*/i, '')
    .replace(/\s+([.,;:!?])/g, '$1')
    .trim();
}

function deadlineTaskTokens(title) {
  const ignored = new Set([
    'a', 'an', 'and', 'at', 'by', 'deadline', 'due', 'for', 'in', 'is', 'of',
    'on', 'the', 'to', 'submit', 'submission', 'january', 'february', 'march',
    'april', 'may', 'june', 'july', 'august', 'september', 'october',
    'november', 'december',
  ]);
  return new Set(
    cleanDeadlineTitle(title)
      .toLowerCase()
      .replace(/\b20\d{2}\b/g, '')
      .replace(/\b\d{1,2}(?::\d{2})?\b/g, '')
      .match(/[a-z][a-z-]{2,}/g)
      ?.filter((token) => !ignored.has(token)) || [],
  );
}

function deadlineSimilarity(left, right) {
  const leftTokens = deadlineTaskTokens(left);
  const rightTokens = deadlineTaskTokens(right);
  if (!leftTokens.size || !rightTokens.size) return 1;
  const intersection = [...leftTokens].filter((token) => rightTokens.has(token)).length;
  return intersection / Math.min(leftTokens.size, rightTokens.size);
}

function deadlineSourcePriority(source = '') {
  const name = source.toLowerCase();
  if (/\b(syllabus|schedule|course[_ -]?notes)\b/.test(name)) return 5;
  if (/\b(final[_ -]?assignment|assignment[_ -]?\d|assignment instructions)\b/.test(name)) return 4;
  if (/\b(exam[_ -]?preparation|introduction of final assignment)\b/.test(name)) return 3;
  return 1;
}

function mergeDeadlines(deadlines) {
  const merged = [];
  for (const deadline of deadlines.sort((a, b) => a.date.localeCompare(b.date))) {
    const existing = merged.find((item) => (
      item.date === deadline.date
      && deadlineSimilarity(item.title, deadline.title) >= 0.45
    ));
    if (!existing) {
      merged.push({ ...deadline, sources: [deadline.source] });
      continue;
    }

    existing.sources = [...new Set([...existing.sources, deadline.source])];
    const existingScore = deadlineSourcePriority(existing.source);
    const candidateScore = deadlineSourcePriority(deadline.source);
    const candidateIsBetter = candidateScore > existingScore
      || (candidateScore === existingScore && deadline.title.length > existing.title.length);
    if (candidateIsBetter) {
      existing.title = deadline.title;
      existing.source = deadline.source;
    }
  }
  return merged;
}

function todayDateOnly(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

function daysBetween(fromDate, toDate) {
  const from = Date.parse(`${fromDate}T00:00:00Z`);
  const to = Date.parse(`${toDate}T00:00:00Z`);
  return Math.round((to - from) / 86_400_000);
}

function ensureProgress(db) {
  db.progress = { ...emptyDb().progress, ...(db.progress || {}) };
  return db.progress;
}

function awardActivity(db, type, xp, detail = '') {
  const progress = ensureProgress(db);
  const today = todayDateOnly();
  if (progress.lastActivityDate !== today) {
    progress.streak = progress.lastActivityDate && daysBetween(progress.lastActivityDate, today) === 1
      ? (progress.streak || 0) + 1
      : 1;
    progress.lastActivityDate = today;
  }
  progress.xp = (progress.xp || 0) + xp;
  progress.level = Math.max(1, Math.floor(progress.xp / 100) + 1);
  progress.activityLog = [
    ...(progress.activityLog || []),
    { id: randomUUID(), type, xp, detail, createdAt: new Date().toISOString() },
  ].slice(-100);
  return progress;
}

function deriveInsights(db) {
  const progress = ensureProgress(db);
  const history = progress.quizHistory || [];
  const correct = history.reduce((sum, attempt) => sum + (attempt.score || 0), 0);
  const total = history.reduce((sum, attempt) => sum + (attempt.total || 0), 0);
  const quizAccuracy = total ? Math.round((correct / total) * 100) : 0;
  const reviewedCount = new Set(progress.reviewedCards || []).size;
  const readiness = Math.min(100, Math.round(
    (quizAccuracy * 0.6)
    + (Math.min(reviewedCount, Math.max(db.flashcards?.length || 0, 1)) / Math.max(db.flashcards?.length || 1, 1) * 25)
    + (Math.min(history.length, 3) / 3 * 15),
  ));
  return {
    questionsAsked: (db.chats || []).reduce((sum, chat) => sum + (chat.messages || []).length, 0),
    quizzesCompleted: history.length,
    quizAccuracy,
    cardsReviewed: reviewedCount,
    readiness,
  };
}

function deriveNotifications(db) {
  const notifications = [];
  const today = todayDateOnly();
  for (const deadline of db.deadlines || []) {
    if (!deadline.date) continue;
    const days = daysBetween(today, deadline.date);
    if (days >= 0 && days <= 7) {
      notifications.push({
        id: `deadline-${deadline.id}`,
        type: days <= 2 ? 'urgent' : 'deadline',
        title: days === 0 ? 'Deadline today' : `Deadline in ${days} day${days === 1 ? '' : 's'}`,
        message: deadline.title,
        view: 'deadlines',
      });
    }
  }
  const progress = ensureProgress(db);
  const reviewed = new Set(progress.reviewedCards || []).size;
  if ((db.flashcards || []).length && reviewed < Math.min(5, db.flashcards.length)) {
    notifications.push({
      id: 'flashcard-goal',
      type: 'study',
      title: 'Daily flashcard goal',
      message: `Review ${Math.min(5, db.flashcards.length) - reviewed} more card(s) to finish today’s starter goal.`,
      view: 'cards',
    });
  }
  if ((db.files || []).length && !(progress.quizHistory || []).length) {
    notifications.push({
      id: 'first-quiz',
      type: 'study',
      title: 'Try your first quiz',
      message: 'A quiz is ready from your uploaded material.',
      view: 'quiz',
    });
  }
  if (!(db.files || []).length) {
    notifications.push({
      id: 'upload-material',
      type: 'setup',
      title: 'Add course material',
      message: 'Upload files or a course folder to start studying.',
      view: 'upload',
    });
  }
  return notifications.slice(0, 8);
}

function makeNextAction(db) {
  const today = todayDateOnly();
  const upcoming = (db.deadlines || [])
    .filter((deadline) => deadline.date && daysBetween(today, deadline.date) >= 0)
    .sort((a, b) => a.date.localeCompare(b.date))[0];
  const weakTopic = db.progress?.weakTopics?.[0];
  if (upcoming) {
    const days = daysBetween(today, upcoming.date);
    return {
      title: weakTopic ? `Review ${weakTopic}, then check the deadline` : 'Prepare for the nearest deadline',
      reason: `${upcoming.title} is due ${days === 0 ? 'today' : `in ${days} day${days === 1 ? '' : 's'}`}.`,
      view: weakTopic ? 'cards' : 'deadlines',
    };
  }
  if (weakTopic) {
    return {
      title: `Review ${weakTopic}`,
      reason: 'This topic appeared in your incorrect quiz answers.',
      view: 'cards',
    };
  }
  if ((db.flashcards || []).length) {
    return {
      title: 'Review 5 flashcards',
      reason: 'Short active-recall sessions are the fastest next step with your current material.',
      view: 'cards',
    };
  }
  return {
    title: 'Upload course material',
    reason: 'Carlo needs your own files before it can create grounded study activities.',
    view: 'upload',
  };
}

function dedupeBy(items, keyFn) {
  const seen = new Set();
  const result = [];
  for (const item of items) {
    const key = keyFn(item);
    if (!seen.has(key)) {
      seen.add(key);
      result.push(item);
    }
  }
  return result;
}

function shuffle(items) {
  return [...items].sort(() => 0.5 - Math.random());
}


async function postJson(url, body, timeoutMs = 20000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) {
      let message = `HTTP ${response.status}`;
      try {
        const error = await response.json();
        message = error.detail || error.error || message;
      } catch (_) {}
      throw new Error(message);
    }
    return response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function getJson(url, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function ragHealth() {
  try {
    const health = await getJson(`${RAG_SERVICE_URL}/health`, 5000);
    return { available: true, url: RAG_SERVICE_URL, ...health };
  } catch (error) {
    return { available: false, url: RAG_SERVICE_URL, error: error.message };
  }
}

async function syncRagIndex(db) {
  const files = buildRagFiles(db.files || []);

  try {
    const result = await postJson(`${RAG_SERVICE_URL}/index-texts`, {
      courseId: RAG_COURSE_ID,
      files,
    }, 45000);
    return { available: true, indexed: true, ...result };
  } catch (error) {
    return { available: false, indexed: false, url: RAG_SERVICE_URL, error: error.message };
  }
}

function buildRagFiles(files) {
  return files
    .filter((file) => safeText(file.text).length > 0)
    .map((file) => ({
      id: file.id,
      name: file.originalName,
      mimeType: file.mimeType,
      text: file.text,
      chunks: file.ragChunks || [],
      path: file.storedName ? path.join(UPLOAD_DIR, file.storedName) : null,
    }));
}

async function extractDeadlinesWithRag(files) {
  try {
    const result = await postJson(`${RAG_SERVICE_URL}/extract-deadlines`, {
      courseId: RAG_COURSE_ID,
      files: buildRagFiles(files),
    }, 90000);
    return (result.deadlines || []).map((deadline) => ({
      id: randomUUID(),
      title: deadline.task,
      date: deadline.date,
      source: deadline.source,
      status: 'detected',
      topic: deadline.topic,
      location: deadline.location,
    }));
  } catch (_) {
    return [];
  }
}

function parseDocumentLocation(message) {
  const pageMatch = message.match(/\b(?:page|slide|section)\s*(?:number\s*)?(\d+)\b/i);
  if (!pageMatch) return null;
  const sourceMatch = message.match(/\bL(?:ecture)?\s*0*(\d{1,3})\b/i)
    || message.match(/\b([\w .-]+\.(?:pdf|pptx|docx))\b/i);
  if (!sourceMatch) return null;
  const source = sourceMatch[0].replace(/\s+/g, '');
  return { source, page: Number(pageMatch[1]) };
}

function resolveVisualFollowUp(message, messages = []) {
  if (parseDocumentLocation(message)) return message;
  const isVisualFollowUp = /\b(describe|explain|analy[sz]e|show|tell me about|what (?:is|does)).*\b(image|diagram|figure|graph|chart|table|visual|picture|it)\b|\bwhat does it show\b/i.test(message);
  if (!isVisualFollowUp) return message;

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const source = (messages[index].sources || []).find((item) => (
      item.source
      && /\.(?:pdf|pptx)$/i.test(item.source)
      && item.location !== undefined
      && item.location !== null
    ));
    if (source) {
      return `${source.source} page ${source.location}: ${message}`;
    }
  }
  return message;
}

function normaliseSourceHint(value) {
  return safeText(value).toLowerCase().replace(/[^a-z0-9]/g, '');
}

async function ensureLocationMetadata(db, location) {
  const hint = normaliseSourceHint(location.source);
  const lectureNumber = location.source.match(/\d+/)?.[0];
  const file = (db.files || []).find((item) => {
    const name = normaliseSourceHint(item.originalName);
    if (name.includes(hint)) return true;
    return lectureNumber && name.includes(`l${lectureNumber.padStart(2, '0')}`);
  });
  if (!file || (file.ragChunks || []).some((chunk) => chunk.page === location.page)) {
    return db;
  }
  if (!file.storedName) return db;

  const storedPath = path.join(UPLOAD_DIR, file.storedName);
  try {
    const extracted = await extractDocument(storedPath, file.originalName, file.mimeType);
    if (!extracted.chunks.length) return db;
    return updateDb((state) => {
      const target = (state.files || []).find((item) => item.id === file.id);
      if (target) {
        target.text = extracted.text;
        target.ragChunks = extracted.chunks;
        target.summary = summarizeFile(extracted.text);
      }
      return state;
    });
  } catch (error) {
    console.error(`Could not rebuild page metadata for ${file.originalName}`, error);
    return db;
  }
}

async function answerWithRag(message) {
  try {
    const result = await postJson(`${RAG_SERVICE_URL}/answer`, {
      courseId: RAG_COURSE_ID,
      question: message,
      k: 4,
      useContext: true,
    }, 30000);
    return {
      answer: result.answer,
      confidence: result.confidence || 'medium',
      sources: result.sources || [],
      mode: result.mode || 'rag',
    };
  } catch (error) {
    return null;
  }
}

function searchChunks(files, query) {
  const ignored = new Set(['about', 'are', 'can', 'could', 'does', 'from', 'how', 'is', 'the', 'this', 'what', 'when', 'where', 'which', 'who', 'why', 'would', 'your']);
  const tokens = safeText(query).toLowerCase().match(/[a-z0-9]+/g)
    ?.filter((token) => token.length > 2 && !ignored.has(token)) || [];
  const minimumScore = Math.max(1, Math.ceil(tokens.length * 0.5));
  const chunks = buildChunks(files);
  return chunks
    .map((chunk) => {
      const words = new Set(chunk.text.toLowerCase().match(/[a-z0-9]+/g) || []);
      const score = tokens.reduce((sum, token) => sum + (words.has(token) ? 1 : 0), 0);
      return { ...chunk, score };
    })
    .filter((chunk) => chunk.score >= minimumScore)
    .sort((a, b) => b.score - a.score || a.text.length - b.text.length)
    .slice(0, 4);
}

function isDirectAssignmentRequest(message) {
  const text = message.toLowerCase();
  const mentionsAssessment = /\b(assignment|homework|coursework|graded task|take-home exam)\b/.test(text);
  const requestsCompletion = /\b(give me the answer|solve (it|this|the|my)|do (it|this|my)|write (it|this|my|the code)|complete (it|this|my)|provide the solution|final answer)\b/.test(text);
  return mentionsAssessment && requestsCompletion;
}

function isDeadlineRequest(message) {
  return /\b(deadline|deadlines|due date|due dates|when (?:is|are).*(?:due|exam|assignment|submission)|what.*(?:due|submit))\b/i.test(message);
}

function formatDeadlineDate(date) {
  return new Intl.DateTimeFormat('en', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${date}T00:00:00Z`));
}

function buildDeadlineAnswer(deadlines) {
  const dated = mergeDeadlines((deadlines || [])
    .filter((deadline) => deadline.date)
    .map((deadline) => ({
      ...deadline,
      title: cleanDeadlineTitle(deadline.title),
      sources: deadline.sources || [deadline.source],
    })));

  if (!dated.length) {
    return {
      answer: 'I could not find any dated deadlines in the uploaded files. Upload an assignment brief or syllabus containing explicit dates.',
      confidence: 'low',
      sources: [],
      mode: 'deadlines',
    };
  }

  const today = todayDateOnly();
  const upcoming = dated.filter((deadline) => deadline.date >= today);
  const selected = upcoming.length ? upcoming : dated.slice(-5);
  const lines = selected.map((deadline) => {
    const timing = deadline.date < today ? 'past' : deadline.date === today ? 'today' : 'upcoming';
    return `- ${formatDeadlineDate(deadline.date)} (${timing}): ${deadline.title}`;
  });
  const omittedPast = upcoming.length ? dated.filter((deadline) => deadline.date < today).length : 0;
  const suffix = omittedPast
    ? `\n\n${omittedPast} past deadline${omittedPast === 1 ? ' was' : 's were'} omitted.`
    : '';
  const uniqueSources = [];
  for (const deadline of selected) {
    for (const source of deadline.sources || [deadline.source]) {
      if (!uniqueSources.includes(source)) uniqueSources.push(source);
    }
  }
  return {
    answer: `${upcoming.length ? 'Upcoming deadlines' : 'Most recent deadlines'}:\n${lines.join('\n')}${suffix}`,
    confidence: 'high',
    sources: uniqueSources.slice(0, 4).map((source) => ({ source })),
    mode: 'deadlines',
  };
}

function buildAssignmentHint(message, matches) {
  const evidence = matches[0]?.text;
  const source = matches[0]?.source;
  return {
    answer: [
      'I can help you learn and work through the assignment, but I will not complete a graded task or provide a submission-ready answer.',
      evidence
        ? `Start with this evidence from your material: ${evidence.slice(0, 420)}`
        : 'Start by identifying the concepts and requirements in the assignment prompt.',
      `A good next step is to explain your current approach, and I can check the reasoning or give one hint at a time.${message.includes('?') ? '' : ''}`,
    ].join('\n\n'),
    confidence: evidence ? 'medium' : 'low',
    sources: source ? [{ source, snippet: evidence.slice(0, 220) }] : [],
    mode: 'assignment_hint',
  };
}

function buildStudyLocationAnswer(matches) {
  if (!matches.length) {
    return {
      answer: 'I could not locate this topic in the uploaded course files. Upload the relevant lecture, tutorial, or assignment brief and try again.',
      confidence: 'low',
      sources: [],
      mode: 'evidence_check',
    };
  }
  const sources = matches.map((match) => ({ source: match.source, snippet: match.text.slice(0, 220) }));
  const ordered = matches.map((match, index) => `${index + 1}. ${match.source}`).join('\n');
  return {
    answer: `Study this topic in the following uploaded sections:\n${ordered}\n\nRecommended order: begin with the first source, then use the others for examples or reinforcement.`,
    confidence: matches.length >= 2 ? 'high' : 'medium',
    sources,
    mode: 'study_location',
  };
}

function buildAnswer(message, matches) {
  if (!matches.length) {
    return {
      answer: "Sorry, I don't have enough knowledge in the files you uploaded to answer this question.",
      confidence: 'low',
      sources: [],
      mode: 'insufficient_evidence',
    };
  }

  const combined = matches.map((match) => match.text).join(' ');
  const summary = splitSentences(combined).slice(0, 3).join(' ');
  return {
    answer: summary || combined.slice(0, 700),
    confidence: matches.length >= 2 ? 'medium' : 'low',
    sources: matches.map((match) => ({ source: match.source, snippet: match.text.slice(0, 220) })),
  };
}

function buildClarification(item) {
  const sourceSnippet = item.sources?.[0]?.snippet;
  const core = sourceSnippet || item.answer;
  const firstSentence = splitSentences(core)[0] || safeText(core).slice(0, 420);
  return {
    answer: `Let’s make it simpler.\n\nMain idea: ${firstSentence}\n\nThink of it as one small decision at a time: identify what changes, what stays fixed, and why the result follows. Try explaining that main idea in your own words; then compare it with the cited source.`,
    confidence: item.confidence || 'medium',
    sources: item.sources || [],
    mode: 'simplified_explanation',
  };
}

function recomputeDeadlines(db) {
  db.deadlines = deriveDeadlines(db.files || []);
  return db;
}

function publicFile(file) {
  return {
    id: file.id,
    originalName: file.originalName,
    size: file.size,
    mimeType: file.mimeType,
    uploadedAt: file.uploadedAt,
    status: file.status,
    summary: file.summary,
    textLength: (file.text || '').length,
  };
}

function publicState(db) {
  const activeChat = (db.chats || []).find((chat) => chat.id === db.activeChatId);
  return {
    files: (db.files || []).map(publicFile),
    flashcards: db.flashcards || [],
    quiz: db.quiz || [],
    deadlines: db.deadlines || [],
    progress: db.progress || emptyDb().progress,
    chats: db.chats || [],
    activeChatId: activeChat?.id || null,
    chatHistory: activeChat?.messages || [],
    notifications: deriveNotifications(db),
    insights: deriveInsights(db),
    nextAction: makeNextAction(db),
  };
}

function makeStudyPlan(db, window = '3days', level = 'medium') {
  const weakTopics = (db.progress?.weakTopics || []).slice(0, 4);
  const deadlineTitles = (db.deadlines || []).slice(0, 3).map((d) => d.title);
  const mainTopics = weakTopics.length ? weakTopics : (db.flashcards || []).slice(0, 4).map((card) => card.topic || 'uploaded material');
  const dayCount = window === '1day' ? 1 : window === '1week' ? 7 : 3;
  const intensity = level === 'exam' ? 'timed exam practice' : level === 'easy' ? 'basic explanations and examples' : 'mixed review and practice';

  const tasks = [];
  for (let day = 1; day <= dayCount; day++) {
    const topic = mainTopics[(day - 1) % Math.max(mainTopics.length, 1)] || 'uploaded material';
    tasks.push({
      id: randomUUID(),
      day,
      title: `Study ${topic}`,
      description: `Use ${intensity}. Review related flashcards, then answer quiz questions from uploaded sources.`,
    });
  }

  if (deadlineTitles.length) {
    tasks.push({
      id: randomUUID(),
      day: dayCount,
      title: 'Deadline check',
      description: `Check these detected items: ${deadlineTitles.join('; ')}`,
    });
  }

  return { window, level, tasks, basedOn: { files: (db.files || []).length, weakTopics, deadlines: deadlineTitles } };
}

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    name: 'Carlo & Co backend',
    version: packageJson.version,
    environment: NODE_ENV,
    uptimeSeconds: Math.round(process.uptime()),
    port: PORT,
    ragServiceUrl: RAG_SERVICE_URL,
    storageDriver: stateStore.driver,
  });
});

app.get('/api/ready', async (_req, res) => {
  try {
    const storage = await stateStore.health();
    res.json({ ok: true, storage });
  } catch (error) {
    res.status(503).json({
      ok: false,
      storage: { ok: false, driver: stateStore.driver },
      error: NODE_ENV === 'production' ? 'Storage is unavailable' : error.message,
    });
  }
});

app.get('/api/rag/status', asyncHandler(async (_req, res) => {
  res.json(await ragHealth());
}));

app.post('/api/rag/reindex', asyncHandler(async (_req, res) => {
  const db = await readDb();
  res.json(await syncRagIndex(db));
}));

app.get('/api/state', asyncHandler(async (_req, res) => {
  const db = await readDb();
  res.json(publicState(db));
}));

app.get('/api/files', asyncHandler(async (_req, res) => {
  const db = await readDb();
  res.json({ files: (db.files || []).map(publicFile) });
}));

app.post('/api/chats', asyncHandler(async (req, res) => {
  const chat = await updateDb((state) => {
    const now = new Date().toISOString();
    const created = {
      id: randomUUID(),
      title: safeText(req.body?.title) || 'New chat',
      createdAt: now,
      updatedAt: now,
      messages: [],
    };
    state.chats = [created, ...(state.chats || [])];
    state.activeChatId = created.id;
    state.chatHistory = created.messages;
    return created;
  });
  res.status(201).json(chat);
}));

app.delete('/api/chats/:id', asyncHandler(async (req, res) => {
  const db = await updateDb((state) => {
    const exists = (state.chats || []).some((chat) => chat.id === req.params.id);
    if (!exists) {
      const error = new Error('Chat not found');
      error.status = 404;
      throw error;
    }
    state.chats = (state.chats || []).filter((chat) => chat.id !== req.params.id);
    if (state.activeChatId === req.params.id) {
      state.activeChatId = state.chats[0]?.id || null;
    }
    state.chatHistory = state.chats.find((chat) => chat.id === state.activeChatId)?.messages || [];
    return state;
  });
  res.json(publicState(db));
}));

app.post('/api/files', upload.array('files'), asyncHandler(async (req, res) => {
  const uploaded = [];
  const records = [];

  for (const file of req.files || []) {
    let text = '';
    let ragChunks = [];
    let status = 'processed';
    let error = null;
    try {
      const extracted = await extractDocument(file.path, file.originalname, file.mimetype);
      text = extracted.text;
      ragChunks = extracted.chunks;
      if (!safeText(text)) {
        status = 'no_text_found';
      }
    } catch (err) {
      status = 'error';
      error = err.message;
      console.error(`Could not extract text from ${file.originalname}`, err);
    }

    const record = {
      id: randomUUID(),
      originalName: file.originalname,
      storedName: file.filename,
      size: file.size,
      mimeType: file.mimetype,
      uploadedAt: new Date().toISOString(),
      status,
      error,
      text,
      ragChunks,
      summary: summarizeFile(text),
    };
    records.push(record);
    uploaded.push(publicFile(record));
  }

  let db = await updateDb((state) => {
    state.files.push(...records);
    return recomputeDeadlines(state);
  });
  const rag = await syncRagIndex(db);
  const ragDeadlines = await extractDeadlinesWithRag(db.files || []);
  if (ragDeadlines.length) {
    db = await updateDb((state) => {
      state.deadlines = mergeDeadlines([
        ...(state.deadlines || []),
        ...ragDeadlines,
      ]).slice(0, 20);
      return state;
    });
  }
  const generated = await generateStudyMaterials(db.files || []);
  const generatedDb = await updateDb((state) => {
    state.flashcards = generated.flashcards;
    state.quiz = generated.quiz;
    return state;
  });
  res.status(201).json({
    uploaded,
    state: publicState(generatedDb),
    rag,
    generation: {
      mode: generated.mode,
      flashcardCount: generated.flashcards.length,
      quizCount: generated.quiz.length,
      error: generated.error,
    },
  });
}));

app.delete('/api/files/:id', asyncHandler(async (req, res) => {
  const { db, file } = await updateDb((state) => {
    const found = (state.files || []).find((item) => item.id === req.params.id);
    if (!found) {
      const error = new Error('File not found');
      error.status = 404;
      throw error;
    }
    state.files = (state.files || []).filter((item) => item.id !== req.params.id);
    recomputeDeadlines(state);
    return { db: state, file: found };
  });
  if (file?.storedName) {
    await fsp.rm(path.join(UPLOAD_DIR, file.storedName), { force: true });
  }
  await syncRagIndex(db);
  const generated = await generateStudyMaterials(db.files || []);
  const generatedDb = await updateDb((state) => {
    state.flashcards = generated.flashcards;
    state.quiz = generated.quiz;
    return state;
  });
  res.json(publicState(generatedDb));
}));

app.post('/api/chat', chatRateLimiter, asyncHandler(async (req, res) => {
  const message = safeText(req.body?.message);
  if (!message) return res.status(400).json({ error: 'message is required' });

  let db = await readDb();
  const requestedChatId = safeText(req.body?.chatId);
  let chat = requestedChatId
    ? (db.chats || []).find((item) => item.id === requestedChatId)
    : (db.chats || []).find((item) => item.id === db.activeChatId);
  if (requestedChatId && !chat) return res.status(404).json({ error: 'Chat not found' });

  if (!chat) {
    const now = new Date().toISOString();
    chat = {
      id: randomUUID(),
      title: 'New chat',
      createdAt: now,
      updatedAt: now,
      messages: [],
    };
  }
  const groundedMessage = resolveVisualFollowUp(message, chat.messages || []);
  const matches = searchChunks(db.files || [], groundedMessage);
  let response;
  let usedRag = false;

  const location = parseDocumentLocation(groundedMessage);
  if (location) {
    const repairedDb = await ensureLocationMetadata(db, location);
    if (repairedDb !== db) {
      db = repairedDb;
      await syncRagIndex(db);
    }
  }

  if (isDeadlineRequest(message)) {
    const deadlines = deriveDeadlines(db.files || []);
    response = buildDeadlineAnswer(deadlines);
  } else if (isDirectAssignmentRequest(message)) {
    response = buildAssignmentHint(message, matches);
  } else if (/\b(where (can|should) i study|where is|which (lecture|file|slide|document))\b/i.test(message)) {
    response = buildStudyLocationAnswer(matches);
  } else {
    response = await answerWithRag(groundedMessage);
    usedRag = Boolean(response);
  }

  if (!response) {
    response = buildAnswer(message, matches);
  }

  const item = {
    id: randomUUID(),
    message,
    ...response,
    usedRag,
    createdAt: new Date().toISOString(),
  };
  await updateDb((state) => {
    let target = (state.chats || []).find((entry) => entry.id === chat.id);
    if (!target) {
      target = { ...chat, messages: [] };
      state.chats = [target, ...(state.chats || [])];
    }
    target.messages = [...(target.messages || []), item].slice(-50);
    target.updatedAt = item.createdAt;
    if (target.title === 'New chat') target.title = message.slice(0, 60);
    state.activeChatId = target.id;
    state.chatHistory = target.messages;
    awardActivity(state, 'question_asked', 5, message.slice(0, 120));
  });
  res.json({ ...item, chatId: chat.id });
}));

app.post('/api/chat/:id/confused', asyncHandler(async (req, res) => {
  const clarification = await updateDb((state) => {
    const chat = (state.chats || []).find((entry) => (
      (entry.messages || []).some((item) => item.id === req.params.id)
    ));
    const original = (chat?.messages || []).find((item) => item.id === req.params.id);
    if (!original) {
      const error = new Error('Chat answer not found');
      error.status = 404;
      throw error;
    }
    const response = buildClarification(original);
    const item = {
      id: randomUUID(),
      message: `I’m still confused about: ${original.message}`,
      ...response,
      usedRag: false,
      createdAt: new Date().toISOString(),
    };
    chat.messages = [...chat.messages, item].slice(-50);
    chat.updatedAt = item.createdAt;
    state.activeChatId = chat.id;
    state.chatHistory = chat.messages;
    awardActivity(state, 'clarification_requested', 2, original.message.slice(0, 120));
    return { ...item, chatId: chat.id };
  });
  res.json(clarification);
}));

app.get('/api/flashcards', asyncHandler(async (_req, res) => {
  const db = await readDb();
  res.json({ flashcards: db.flashcards || [] });
}));

app.post('/api/flashcards/generate', asyncHandler(async (_req, res) => {
  const db = await readDb();
  const generated = await generateStudyMaterials(db.files || []);
  await updateDb((state) => {
    state.flashcards = generated.flashcards;
    state.quiz = generated.quiz;
  });
  res.json({
    flashcards: generated.flashcards,
    quiz: generated.quiz,
    generation: {
      mode: generated.mode,
      error: generated.error,
    },
  });
}));

app.post('/api/flashcards/:id/review', asyncHandler(async (req, res) => {
  const result = await updateDb((state) => {
    const card = (state.flashcards || []).find((item) => item.id === req.params.id);
    if (!card) {
      const error = new Error('Flashcard not found');
      error.status = 404;
      throw error;
    }
    const progress = ensureProgress(state);
    progress.reviewedCards = [...new Set([...(progress.reviewedCards || []), card.id])];
    awardActivity(state, 'flashcard_reviewed', 4, card.topic || card.front);
    return { progress: state.progress, insights: deriveInsights(state), notifications: deriveNotifications(state) };
  });
  res.json(result);
}));

app.get('/api/quiz', asyncHandler(async (_req, res) => {
  const db = await readDb();
  res.json({ quiz: db.quiz || [] });
}));

app.post('/api/quiz/submit', asyncHandler(async (req, res) => {
  const answers = req.body?.answers || {};
  const result = await updateDb((db) => {
    const quiz = db.quiz || [];
    let score = 0;
    const weakTopics = [];
    const review = quiz.map((question) => {
      const picked = Number(answers[question.id]);
      const correct = picked === question.correctIndex;
      if (correct) score += 1;
      else weakTopics.push(question.topic || 'unknown topic');
      return { id: question.id, topic: question.topic, picked, correctIndex: question.correctIndex, correct };
    });
    const percent = quiz.length ? Math.round((score / quiz.length) * 100) : 0;
    db.progress = db.progress || emptyDb().progress;
    db.progress.weakTopics = dedupeBy([...(weakTopics || []), ...(db.progress.weakTopics || [])].filter(Boolean).map((topic) => ({ topic })), (item) => item.topic).map((item) => item.topic).slice(0, 8);
    db.progress.quizHistory = [...(db.progress.quizHistory || []), { id: randomUUID(), score, total: quiz.length, percent, createdAt: new Date().toISOString() }].slice(-20);
    awardActivity(db, 'quiz_completed', 50 + (percent >= 80 ? 30 : 0), `${score}/${quiz.length}`);
    return {
      score,
      total: quiz.length,
      percent,
      review,
      progress: db.progress,
      insights: deriveInsights(db),
      notifications: deriveNotifications(db),
    };
  });
  res.json(result);
}));

app.get('/api/deadlines', asyncHandler(async (_req, res) => {
  const db = await readDb();
  res.json({ deadlines: db.deadlines || [] });
}));

app.get('/api/study-plan', asyncHandler(async (req, res) => {
  const db = await readDb();
  res.json(makeStudyPlan(db, req.query.window || '3days', req.query.level || 'medium'));
}));

app.get('/api/next-action', asyncHandler(async (_req, res) => {
  const db = await readDb();
  res.json(makeNextAction(db));
}));

app.get('/api/notifications', asyncHandler(async (_req, res) => {
  const db = await readDb();
  res.json({ notifications: deriveNotifications(db) });
}));

app.get('/api/progress', asyncHandler(async (_req, res) => {
  const db = await readDb();
  res.json({ progress: db.progress || emptyDb().progress });
}));

app.post('/api/reset', asyncHandler(async (_req, res) => {
  const files = await fsp.readdir(UPLOAD_DIR).catch(() => []);
  await Promise.all(files.map((file) => fsp.rm(path.join(UPLOAD_DIR, file), { force: true })));
  const db = await updateDb((state) => {
    Object.assign(state, emptyDb());
    return state;
  });
  await syncRagIndex(db);
  res.json(publicState(db));
}));

app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'API route not found' });
});

if (SERVE_FRONTEND) {
  app.use(express.static(FRONTEND_DIR, {
    index: 'index.html',
    maxAge: NODE_ENV === 'production' ? '1h' : 0,
  }));
}

app.use((err, req, res, _next) => {
  const isUploadError = err instanceof multer.MulterError;
  const status = err.status || (isUploadError ? (err.code === 'LIMIT_FILE_SIZE' ? 413 : 400) : 500);
  if (LOG_REQUESTS || status >= 500) {
    console.error(JSON.stringify({
      level: status >= 500 ? 'error' : 'warn',
      message: err.message || 'Unexpected server error',
      requestId: req.requestId,
      status,
      stack: NODE_ENV === 'production' ? undefined : err.stack,
    }));
  }
  res.status(status).json({
    error: status >= 500 && NODE_ENV === 'production'
      ? 'Unexpected server error'
      : err.message || 'Unexpected server error',
  });
});

let activeServer;

async function startServer({ host = HOST, port = PORT } = {}) {
  if (NODE_ENV === 'production' && FRONTEND_URLS.includes('*')) {
    throw new Error('FRONTEND_URLS cannot contain "*" in production');
  }
  await ensureStorage();
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host, () => {
      activeServer = server;
      const address = server.address();
      const actualPort = typeof address === 'object' && address ? address.port : port;
      console.log(`Carlo & Co backend running on http://${host}:${actualPort}`);
      resolve(server);
    });
    server.once('error', reject);
  });
}

async function stopServer() {
  if (activeServer) {
    await new Promise((resolve, reject) => {
      activeServer.close((error) => (error ? reject(error) : resolve()));
    });
    activeServer = undefined;
  }
  await stateStore.close();
}

if (require.main === module) {
  startServer().catch((error) => {
    console.error('Backend failed to start.', error);
    process.exitCode = 1;
  });

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      stopServer()
        .then(() => process.exit(0))
        .catch((error) => {
          console.error('Backend failed to stop cleanly.', error);
          process.exit(1);
        });
    });
  }
}

module.exports = {
  app,
  startServer,
  stopServer,
  extractDocument,
  parseDocumentLocation,
  resolveVisualFollowUp,
};
