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
const MAX_FILES_PER_UPLOAD = envInt('MAX_FILES_PER_UPLOAD', 10, 1);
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

async function extractText(filePath, originalName, mimeType) {
  const ext = path.extname(originalName || filePath).toLowerCase();
  if (['.txt', '.md', '.csv', '.json', '.html', '.css', '.js', '.py'].includes(ext)) {
    return fsp.readFile(filePath, 'utf8');
  }
  if (ext === '.docx' || mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
    const mammoth = require('mammoth');
    const result = await mammoth.extractRawText({ path: filePath });
    return result.value || '';
  }
  if (ext === '.pdf' || mimeType === 'application/pdf') {
    const pdfParse = require('pdf-parse');
    const buffer = await fsp.readFile(filePath);
    const result = await pdfParse(buffer);
    return result.text || '';
  }
  if (ext === '.pptx' || mimeType === 'application/vnd.openxmlformats-officedocument.presentationml.presentation') {
    const officeParser = require('officeparser');
    const ast = await officeParser.parseOffice(filePath, {
      ignoreSlideMasters: true,
      ignoreNotes: false,
    });
    const result = await ast.to('text');
    return String(result.value || '');
  }
  return '';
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

function deriveFlashcards(files) {
  const cards = [];
  for (const file of files) {
    const sentences = splitSentences(file.text || '');
    const keywords = getKeywordCandidates(file.text || '');

    for (const keyword of keywords.slice(0, 4)) {
      const sentence = sentences.find((s) => s.toLowerCase().includes(keyword));
      if (sentence) {
        cards.push({
          id: randomUUID(),
          front: `Explain “${keyword}” in this course context.`,
          back: sentence,
          topic: keyword,
          source: file.originalName,
          type: 'Concept',
        });
      }
    }

    const formulaLike = sentences.filter((s) => /\b(equation|formula|reward|probability|value|function|policy|loss|gradient|accuracy|precision|recall|f1)\b/i.test(s));
    for (const sentence of formulaLike.slice(0, 3)) {
      cards.push({
        id: randomUUID(),
        front: 'What should you remember from this sentence?',
        back: sentence,
        topic: 'important detail',
        source: file.originalName,
        type: 'Detail',
      });
    }
  }

  return dedupeBy(cards, (card) => `${card.front}-${card.back.slice(0, 80)}`).slice(0, 24);
}

function deriveQuiz(flashcards) {
  if (!flashcards.length) return [];
  const answers = [...new Set(flashcards.map((card) => card.back))];
  const fallbackDistractors = [
    'This statement is not supported by the uploaded material.',
    'This describes a different concept from the uploaded material.',
    'The uploaded material does not make this claim.',
  ];
  return flashcards.slice(0, Math.min(8, flashcards.length)).map((card, index) => {
    const distractors = answers
      .filter((answer) => answer !== card.back)
      .sort(() => 0.5 - Math.random())
      .slice(0, 3);
    for (const fallback of fallbackDistractors) {
      if (distractors.length >= 3) break;
      distractors.push(fallback);
    }
    const options = shuffle([card.back, ...distractors]).map((option) => option.slice(0, 180));
    return {
      id: randomUUID(),
      question: card.front,
      options,
      correctIndex: options.indexOf(card.back.slice(0, 180)),
      topic: card.topic,
      source: card.source,
      explanation: `This answer is grounded in ${card.source}.`,
      order: index + 1,
    };
  });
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
    for (const line of lines) {
      const looksLikeDeadline = /\b(deadline|due|submit|submission|exam|assignment|deliverable|presentation)\b/i.test(line);
      if (!looksLikeDeadline) continue;

      let date = null;
      const iso = line.match(/\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/);
      const dmy = line.match(/\b(\d{1,2})[-/.](\d{1,2})[-/.](20\d{2})\b/);
      const monthName = line.match(/\b(\d{1,2})\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s*(20\d{2})?\b/i);

      if (iso) date = dateOnly(Number(iso[1]), Number(iso[2]), Number(iso[3]));
      else if (dmy) date = dateOnly(Number(dmy[3]), Number(dmy[2]), Number(dmy[1]));
      else if (monthName) {
        const year = monthName[3] ? Number(monthName[3]) : new Date().getFullYear();
        date = dateOnly(
          year,
          monthMap[monthName[2].toLowerCase()] + 1,
          Number(monthName[1]),
        );
      }

      deadlines.push({
        id: randomUUID(),
        title: line.slice(0, 120),
        date,
        source: file.originalName,
        status: 'detected',
      });
    }
  }
  return dedupeBy(deadlines, (d) => `${d.title}-${d.date}-${d.source}`).slice(0, 20);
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
    questionsAsked: (db.chatHistory || []).length,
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
  const files = (db.files || [])
    .filter((file) => safeText(file.text).length > 0)
    .map((file) => ({
      id: file.id,
      name: file.originalName,
      mimeType: file.mimeType,
      text: file.text,
    }));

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

async function answerWithRag(message) {
  try {
    const result = await postJson(`${RAG_SERVICE_URL}/answer`, {
      courseId: RAG_COURSE_ID,
      question: message,
      k: 4,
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
  const tokens = safeText(query).toLowerCase().split(/\W+/).filter((token) => token.length > 2);
  const chunks = buildChunks(files);
  return chunks
    .map((chunk) => {
      const lower = chunk.text.toLowerCase();
      const score = tokens.reduce((sum, token) => sum + (lower.includes(token) ? 1 : 0), 0);
      return { ...chunk, score };
    })
    .filter((chunk) => chunk.score > 0)
    .sort((a, b) => b.score - a.score || a.text.length - b.text.length)
    .slice(0, 4);
}

function isDirectAssignmentRequest(message) {
  const text = message.toLowerCase();
  const mentionsAssessment = /\b(assignment|homework|coursework|graded task|take-home exam)\b/.test(text);
  const requestsCompletion = /\b(give me the answer|solve (it|this|the|my)|do (it|this|my)|write (it|this|my|the code)|complete (it|this|my)|provide the solution|final answer)\b/.test(text);
  return mentionsAssessment && requestsCompletion;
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
      answer: 'I could not find enough evidence in the uploaded files to answer this confidently. Try uploading the relevant lecture notes, assignment PDF, or syllabus first.',
      confidence: 'low',
      sources: [],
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

function recomputeDerived(db) {
  db.flashcards = deriveFlashcards(db.files || []);
  db.quiz = deriveQuiz(db.flashcards || []);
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
  return {
    files: (db.files || []).map(publicFile),
    flashcards: db.flashcards || [],
    quiz: db.quiz || [],
    deadlines: db.deadlines || [],
    progress: db.progress || emptyDb().progress,
    chatHistory: db.chatHistory || [],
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

app.get('/api/state', asyncHandler(async (_req, res) => {
  const db = await readDb();
  res.json(publicState(db));
}));

app.get('/api/files', asyncHandler(async (_req, res) => {
  const db = await readDb();
  res.json({ files: (db.files || []).map(publicFile) });
}));

app.post('/api/files', upload.array('files'), asyncHandler(async (req, res) => {
  const uploaded = [];
  const records = [];

  for (const file of req.files || []) {
    let text = '';
    let status = 'processed';
    let error = null;
    try {
      text = await extractText(file.path, file.originalname, file.mimetype);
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
      summary: summarizeFile(text),
    };
    records.push(record);
    uploaded.push(publicFile(record));
  }

  const db = await updateDb((state) => {
    state.files.push(...records);
    return recomputeDerived(state);
  });
  const rag = await syncRagIndex(db);
  res.status(201).json({ uploaded, state: publicState(db), rag });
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
    recomputeDerived(state);
    return { db: state, file: found };
  });
  if (file?.storedName) {
    await fsp.rm(path.join(UPLOAD_DIR, file.storedName), { force: true });
  }
  await syncRagIndex(db);
  res.json(publicState(db));
}));

app.post('/api/chat', chatRateLimiter, asyncHandler(async (req, res) => {
  const message = safeText(req.body?.message);
  if (!message) return res.status(400).json({ error: 'message is required' });

  const db = await readDb();
  const matches = searchChunks(db.files || [], message);
  let response;
  let usedRag = false;

  if (isDirectAssignmentRequest(message)) {
    response = buildAssignmentHint(message, matches);
  } else if (/\b(where (can|should) i study|where is|which (lecture|file|slide|document))\b/i.test(message)) {
    response = buildStudyLocationAnswer(matches);
  } else {
    response = await answerWithRag(message);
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
    state.chatHistory = [...(state.chatHistory || []), item].slice(-50);
    awardActivity(state, 'question_asked', 5, message.slice(0, 120));
  });
  res.json(item);
}));

app.post('/api/chat/:id/confused', asyncHandler(async (req, res) => {
  const clarification = await updateDb((state) => {
    const original = (state.chatHistory || []).find((item) => item.id === req.params.id);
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
    state.chatHistory = [...(state.chatHistory || []), item].slice(-50);
    awardActivity(state, 'clarification_requested', 2, original.message.slice(0, 120));
    return item;
  });
  res.json(clarification);
}));

app.get('/api/flashcards', asyncHandler(async (_req, res) => {
  const db = await readDb();
  res.json({ flashcards: db.flashcards || [] });
}));

app.post('/api/flashcards/generate', asyncHandler(async (_req, res) => {
  const db = await updateDb((state) => recomputeDerived(state));
  res.json({ flashcards: db.flashcards || [] });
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

module.exports = { app, startServer, stopServer };
