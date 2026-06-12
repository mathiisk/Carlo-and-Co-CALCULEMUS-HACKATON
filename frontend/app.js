const DEFAULT_API_BASE = window.location.protocol === 'file:'
  ? 'http://localhost:3001/api'
  : `${window.location.origin}/api`;
const API_BASE_KEY = 'carloApiBaseUrl';

const state = {
  view: localStorage.getItem('carloView') || 'home',
  apiBase: localStorage.getItem(API_BASE_KEY) || DEFAULT_API_BASE,
  connected: false,
  loading: false,
  files: [],
  flashcards: [],
  quiz: [],
  deadlines: [],
  progress: { xp: 0, streak: 0, level: 1, weakTopics: [], completedTasks: [], quizHistory: [] },
  chats: [],
  activeChatId: null,
  chatHistory: [],
  notifications: [],
  insights: { questionsAsked: 0, quizzesCompleted: 0, quizAccuracy: 0, cardsReviewed: 0, readiness: 0 },
  nextAction: null,
  ragStatus: null,
  cardIndex: 0,
  flipped: false,
  quizAnswers: {},
  quizResult: null,
  planWindow: '3days',
  planLevel: 'medium',
  studyPlan: null,
  toast: '',
};

const views = [
  ['home', '🏠', 'Home'],
  ['notifications', '🔔', 'Notifications'],
  ['upload', '📄', 'Upload'],
  ['chat', '💬', 'Ask Carlo'],
  ['cards', '🧠', 'Flashcards'],
  ['quiz', '✅', 'Quiz'],
  ['deadlines', '⏰', 'Deadlines'],
  ['plan', '🗺️', 'Study Plan'],
  ['progress', '📈', 'Progress'],
  ['settings', '⚙️', 'Settings'],
];

function esc(value = '') {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function short(value = '', length = 120) {
  const text = String(value || '');
  return text.length > length ? `${text.slice(0, length)}…` : text;
}

function formatSize(bytes = 0) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function api(path, options = {}, apiBase = state.apiBase) {
  let response;
  try {
    response = await fetch(`${apiBase}${path}`, {
      ...options,
      headers: options.body instanceof FormData ? options.headers : { 'Content-Type': 'application/json', ...(options.headers || {}) },
    });
  } catch (error) {
    throw new Error(`Cannot reach the backend at ${apiBase}. Check that it is running and the API URL is correct.`);
  }
  if (!response.ok) {
    let message = `Request failed: ${response.status}`;
    try {
      const error = await response.json();
      message = error.error || error.detail || error.message || message;
    } catch (_) {}
    throw new Error(message);
  }
  return response.json();
}

async function connectAndLoad() {
  state.loading = true;
  render();
  const candidates = [...new Set([state.apiBase, DEFAULT_API_BASE])];
  let lastError;

  for (const apiBase of candidates) {
    try {
      await api('/health', {}, apiBase);
      const data = await api('/state', {}, apiBase);
      state.apiBase = apiBase;
      localStorage.setItem(API_BASE_KEY, apiBase);
      state.connected = true;
      applyServerState(data);
      try { state.ragStatus = await api('/rag/status'); } catch (_) { state.ragStatus = null; }
      lastError = null;
      break;
    } catch (error) {
      lastError = error;
    }
  }

  if (lastError) {
    state.connected = false;
    toast(`Backend not connected: ${lastError.message}`);
  }
  state.loading = false;
  render();
}

function applyServerState(data) {
  state.files = data.files || [];
  state.flashcards = data.flashcards || [];
  state.quiz = data.quiz || [];
  state.deadlines = data.deadlines || [];
  state.progress = data.progress || state.progress;
  state.chats = data.chats || [];
  state.activeChatId = data.activeChatId || state.chats[0]?.id || null;
  state.chatHistory = data.chatHistory || [];
  state.notifications = data.notifications || [];
  state.insights = data.insights || state.insights;
  state.nextAction = data.nextAction || state.nextAction;
}

function setView(view) {
  state.view = view;
  localStorage.setItem('carloView', view);
  if (view === 'plan') loadStudyPlan();
  render();
}

function toast(message) {
  state.toast = message;
  render();
  window.clearTimeout(toast.timer);
  toast.timer = window.setTimeout(() => {
    state.toast = '';
    render();
  }, 3200);
}

function topTitle() {
  const item = views.find(([id]) => id === state.view);
  return item ? item[2] : 'Home';
}

function appShell(content) {
  const nav = views.map(([id, icon, label]) => `
    <button class="${state.view === id ? 'active' : ''}" data-action="go" data-view="${id}">
      <span>${icon}</span><span>${label}</span>
    </button>
  `).join('');
  return `
    <div class="app">
      <aside class="sidebar">
        <div class="brand">
          <div class="logo">🤖</div>
          <div><div class="brand-title">Carlo & Co.</div><div class="brand-sub">Study Companion</div></div>
        </div>
        <div class="course-chip">
          <div class="course-icon">AI</div>
          <div><div class="course-title">My course workspace</div><div class="course-meta">Grounded in uploaded files</div></div>
        </div>
        <nav class="nav">${nav}</nav>
        <div class="sidebar-spacer"></div>
        <button class="upload-box" data-action="open-upload">⬆ Upload course files</button>
      </aside>
      <main class="main">
        <header class="topbar">
          <div>
            <div class="top-title">${esc(topTitle())}</div>
            <div class="top-sub">API base: ${esc(state.apiBase)}</div>
          </div>
          <div class="top-grow"></div>
          <span class="pill ${state.connected ? 'good' : 'bad'}">${state.connected ? '● Backend connected' : '● Backend offline'}</span>
          <span class="pill ${state.progress.streak ? 'good' : 'blue'}">🔥 ${state.progress.streak || 0} day streak</span>
          <span class="pill blue">Level ${state.progress.level || 1} · ${state.progress.xp || 0} XP</span>
        </header>
        <section class="content"><div class="container">${content}</div></section>
      </main>
      ${state.toast ? `<div class="toast">${esc(state.toast)}</div>` : ''}
    </div>
  `;
}

function render() {
  const app = document.getElementById('app');
  const viewMap = {
    home: homeView,
    notifications: notificationsView,
    upload: uploadView,
    chat: chatView,
    cards: cardsView,
    quiz: quizView,
    deadlines: deadlinesView,
    plan: planView,
    progress: progressView,
    settings: settingsView,
  };
  app.innerHTML = appShell((viewMap[state.view] || homeView)());
  bindEvents();
}

function statusNote() {
  if (state.connected) return '';
  return `<div class="note" style="margin-bottom:16px"><strong>Backend is not running yet.</strong> Start the backend with <code>cd backend && npm install && npm start</code>, then click reconnect in Settings.</div>`;
}

function homeView() {
  const hasFiles = state.files.length > 0;
  return `
    ${statusNote()}
    <div class="grid-2">
      <div class="hero">
        <div class="hero-body">
          <div class="kicker">Your study workspace</div>
          <h1>${hasFiles ? 'Your uploaded study material is connected.' : 'Upload course files to generate real study content.'}</h1>
          <p>Ask grounded questions, review flashcards, take quizzes, track deadlines, and follow an adaptive study plan built from your own materials.</p>
          <button class="btn white" data-action="open-upload">Upload files</button>
          <button class="btn ghost" style="color:white;border-color:rgba(255,255,255,.45)" data-action="go" data-view="chat">Ask Carlo</button>
        </div>
        <div class="hero-robot">🤖</div>
      </div>
      <div class="grid-3" style="grid-template-columns:1fr;gap:12px">
        ${metric('Files', state.files.length, 'Uploaded and processed')}
        ${metric('Cards', state.flashcards.length, 'Generated from files')}
        ${metric('Readiness', `${state.insights.readiness || 0}%`, 'Based on review and quizzes')}
      </div>
    </div>
    <div class="card card-pad next-action" style="margin-top:20px">
      <div>
        <div class="kicker" style="color:var(--blue-dark)">What should I do now?</div>
        <div class="section-title" style="margin-top:5px">${esc(state.nextAction?.title || 'Upload course material')}</div>
        <div class="section-sub">${esc(state.nextAction?.reason || 'Carlo needs your files before it can recommend a study action.')}</div>
      </div>
      <button class="btn primary" data-action="go" data-view="${esc(state.nextAction?.view || 'upload')}">Start now</button>
    </div>
    <div class="card card-pad" style="margin-top:20px">
      <div class="section-head"><div><div class="section-title">Study tools</div><div class="section-sub">Every tool below uses your uploaded material.</div></div></div>
      <div class="quick-grid">
        ${quick('📄','Upload files','PDF, DOCX, TXT, MD go to backend storage.','upload')}
        ${quick('💬','Ask questions','Answers search uploaded chunks, not fake sources.','chat')}
        ${quick('🧠','Study cards','Cards are generated after upload.','cards')}
        ${quick('✅','Quiz yourself','Quiz and weaknesses update progress.','quiz')}
      </div>
    </div>
    ${recentFilesBlock()}
  `;
}

function metric(label, value, sub) {
  return `<div class="metric"><div class="metric-num">${esc(value)}</div><div class="metric-label">${esc(label)}</div><div class="section-sub">${esc(sub)}</div></div>`;
}

function quick(icon, title, meta, view) {
  return `<button class="quick" data-action="go" data-view="${view}"><div class="quick-ico">${icon}</div><div class="quick-title">${esc(title)}</div><div class="quick-meta">${esc(meta)}</div></button>`;
}

function recentFilesBlock() {
  if (!state.files.length) return '';
  return `<div class="card card-pad" style="margin-top:20px"><div class="section-title">Recent uploads</div><div class="file-list">${state.files.slice(0, 3).map(fileRow).join('')}</div></div>`;
}

function notificationsView() {
  return `
    <div class="card card-pad">
      <div class="section-head">
        <div><div class="section-title">Notifications</div><div class="section-sub">Deadline and study reminders generated from your current progress.</div></div>
      </div>
      <div class="notification-list">
        ${state.notifications.length ? state.notifications.map(item => `
          <button class="notification ${item.type === 'urgent' ? 'urgent' : ''}" data-action="go" data-view="${esc(item.view || 'home')}">
            <div class="notification-icon">${item.type === 'urgent' ? '!' : item.type === 'deadline' ? '⏰' : '✓'}</div>
            <div><strong>${esc(item.title)}</strong><div class="section-sub">${esc(item.message)}</div></div>
          </button>
        `).join('') : '<div class="empty">You are all caught up.</div>'}
      </div>
    </div>
  `;
}

function uploadView() {
  return `
    ${statusNote()}
    <div class="card card-pad">
      <div class="section-head">
        <div><div class="section-title">Upload course files</div><div class="section-sub">Files are sent to the backend, stored, parsed, and used to regenerate study data.</div></div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn soft" data-action="open-folder-dialog" ${state.connected ? '' : 'disabled'}>Choose folder</button>
          <button class="btn primary" data-action="open-file-dialog" ${state.connected ? '' : 'disabled'}>${state.loading ? '<span class="spinner"></span>' : 'Choose files'}</button>
        </div>
      </div>
      <div class="upload-area" data-action="open-file-dialog">
        <h2>Upload course materials</h2>
        <p class="section-sub">Supported: PDF, PPTX, DOCX, TXT, Markdown, CSV, and JSON. You can select files individually or upload a course folder.</p>
        <button class="btn soft" ${state.connected ? '' : 'disabled'}>Select files</button>
      </div>
      <div class="file-list">${state.files.length ? state.files.map(fileRow).join('') : '<div class="empty">No files uploaded yet.</div>'}</div>
    </div>
  `;
}

function fileRow(file) {
  const statusClass = file.status === 'processed' ? 'good' : file.status === 'no_text_found' ? 'bad' : 'blue';
  return `
    <div class="file-row">
      <div style="flex:1;min-width:0">
        <div class="file-name">${esc(file.originalName)}</div>
        <div class="file-meta">${formatSize(file.size)} · ${file.textLength || 0} extracted characters · ${esc(file.uploadedAt ? new Date(file.uploadedAt).toLocaleString() : '')}</div>
        <div class="file-summary">${esc(short(file.summary || '', 190))}</div>
      </div>
      <span class="pill ${statusClass}">${esc(file.status || 'unknown')}</span>
      <button class="btn danger" data-action="delete-file" data-id="${esc(file.id)}">Delete</button>
    </div>
  `;
}

function chatView() {
  const activeChat = state.chats.find(chat => chat.id === state.activeChatId);
  const messages = [
    { role: 'carlo', text: state.files.length ? 'Ask me something about your uploaded files.' : 'Upload files first, then I can answer from them.' },
    ...state.chatHistory.flatMap(item => ([
      { role: 'user', text: item.message },
      { role: 'carlo', text: item.answer, sources: item.sources, confidence: item.confidence, mode: item.mode, usedRag: item.usedRag },
    ])),
  ];
  return `
    ${statusNote()}
    <div class="chat-shell">
      <div class="card chat-panel">
        <div class="messages" id="messages">
          ${messages.map(message => messageBubble(message)).join('')}
        </div>
        <form class="composer" data-action="chat-form">
          <input name="message" placeholder="Ask about the uploaded notes, assignment, deadline, formula..." autocomplete="off" ${state.connected ? '' : 'disabled'} />
          <button class="btn primary" ${state.connected ? '' : 'disabled'}>${state.loading ? '<span class="spinner"></span>' : 'Send'}</button>
        </form>
      </div>
      <div class="side-stack">
        <div class="card card-pad chat-list-card">
          <div class="section-head">
            <div><div class="section-title">Chats</div><div class="section-sub">${state.chats.length} conversation${state.chats.length === 1 ? '' : 's'}</div></div>
            <button class="btn primary" data-action="new-chat" ${state.connected ? '' : 'disabled'}>+ New</button>
          </div>
          <div class="chat-list">
            ${state.chats.length ? state.chats.map(chat => `
              <div class="chat-list-row ${chat.id === activeChat?.id ? 'active' : ''}">
                <button class="chat-list-select" data-action="select-chat" data-id="${esc(chat.id)}">
                  <strong>${esc(chat.title || 'New chat')}</strong>
                  <span>${(chat.messages || []).length} message${(chat.messages || []).length === 1 ? '' : 's'}</span>
                </button>
                <button class="chat-list-delete" title="Delete chat" aria-label="Delete ${esc(chat.title || 'chat')}" data-action="delete-chat" data-id="${esc(chat.id)}">×</button>
              </div>
            `).join('') : '<div class="empty">Start a new conversation.</div>'}
          </div>
        </div>
        <div class="card card-pad"><div class="section-title">Grounding</div><div class="note" style="margin-top:12px">The Node backend always works with uploaded text. If the optional Python RAG service is running, chat uses embeddings + ChromaDB + optional Groq; otherwise it falls back to keyword search.</div></div>
      </div>
    </div>
  `;
}

function messageBubble(message) {
  if (message.role === 'user') return `<div class="msg user"><div class="bubble">${esc(message.text)}</div></div>`;
  const sourceHtml = message.sources?.length ? `<div class="sources">${message.sources.map(s => {
    const label = typeof s === 'string' ? s : `${s.source || 'source'}${s.location ? ` · ${s.location}` : ''}`;
    return `<span class="source">${esc(label)}</span>`;
  }).join('')}</div>` : '';
  const mode = message.usedRag ? ' · RAG' : message.mode ? ` · ${message.mode}` : '';
  return `<div class="msg carlo"><div class="bot-avatar">🤖</div><div class="bubble">${esc(message.text || '')}${message.confidence ? `\n\nConfidence: ${esc(message.confidence)}${esc(mode)}` : ''}${sourceHtml}</div></div>`;
}

function cardsView() {
  if (!state.flashcards.length) return emptyGeneratedView('Flashcards', 'Upload files first. The backend will generate flashcards from extracted text.', 'upload');
  const index = Math.min(state.cardIndex, state.flashcards.length - 1);
  const card = state.flashcards[index];
  return `
    <div class="card card-pad">
      <div class="section-head"><div><div class="section-title">Flashcards</div><div class="section-sub">Card ${index + 1} of ${state.flashcards.length} · source: ${esc(card.source)}</div></div><button class="btn soft" data-action="regenerate-cards">Regenerate</button></div>
      <button class="flashcard" data-action="flip-card">
        <div class="card-type" style="background:var(--blue-soft);color:var(--blue-dark)">${esc(card.type || 'Concept')}</div>
        ${state.flipped ? `<div class="back-text">${esc(card.back)}</div>` : `<div class="front-text">${esc(card.front)}</div><div class="section-sub" style="margin-top:16px">Click to flip</div>`}
        <div class="source-line">${esc(card.source)}</div>
      </button>
      <div class="cards-controls">
        <button class="btn soft" data-action="prev-card">← Previous</button>
        <button class="btn green" data-action="known-card">I know this</button>
        <button class="btn soft" data-action="next-card">Next →</button>
      </div>
    </div>
  `;
}

function quizView() {
  if (!state.quiz.length) return emptyGeneratedView('Quiz', 'Upload documents with enough distinct facts. Carlo will generate and save grounded quiz questions from their content.', 'upload');
  if (state.quizResult) return quizResultsView();
  return `
    <div class="card card-pad">
      <div class="section-head"><div><div class="section-title">Generated quiz</div><div class="section-sub">${Object.keys(state.quizAnswers).length}/${state.quiz.length} answered · based on uploaded files</div></div><button class="btn soft" data-action="reset-quiz-local">Reset</button></div>
      <div class="quiz-options">
        ${state.quiz.map((question, qIndex) => `
          <div class="card card-pad" style="box-shadow:none">
            <div class="section-title" style="font-size:16px">${qIndex + 1}. ${esc(question.question)}</div>
            <div class="section-sub" style="margin-bottom:10px">Topic: ${esc(question.topic)} · Source: ${esc(question.source)}</div>
            ${question.options.map((option, oIndex) => `<button class="option ${Number(state.quizAnswers[question.id]) === oIndex ? 'selected' : ''}" data-action="pick-answer" data-qid="${esc(question.id)}" data-index="${oIndex}"><span class="letter">${'ABCD'[oIndex] || '?'}</span><span>${esc(option)}</span></button>`).join('')}
          </div>
        `).join('')}
      </div>
      <div class="quiz-foot"><div class="section-sub">Submitting updates XP and weak topics in the backend.</div><button class="btn primary" data-action="submit-quiz" ${Object.keys(state.quizAnswers).length < state.quiz.length || !state.connected ? 'disabled' : ''}>Submit quiz</button></div>
    </div>
  `;
}

function quizResultsView() {
  const result = state.quizResult;
  return `
    <div class="grid-2">
      <div class="card card-pad">
        <div class="section-title">Quiz results</div>
        <div style="display:flex;align-items:center;gap:18px;margin:20px 0">
          <div class="metric-num">${result.score}/${result.total}</div>
          <div><div style="font-weight:1000;font-size:19px">${result.percent}%</div><div class="section-sub">Progress saved to backend</div></div>
        </div>
        ${result.review.map(row => `<div class="review-row ${row.correct ? 'ok' : 'bad'}"><div>${row.correct ? '✅' : '⚠️'}</div><div><strong>${esc(row.topic)}</strong><div class="section-sub">Correct answer: option ${Number(row.correctIndex) + 1}</div></div></div>`).join('')}
        <button class="btn primary" data-action="reset-quiz-local">Retake quiz</button>
      </div>
      <div class="card card-pad"><div class="section-title">Updated weaknesses</div>${weaknessList()}</div>
    </div>
  `;
}

function deadlinesView() {
  if (!state.deadlines.length) return emptyGeneratedView('Deadlines', 'No deadlines detected yet. Upload a syllabus or assignment brief containing due dates.', 'upload');
  return `
    <div class="card card-pad">
      <div class="section-head"><div><div class="section-title">Detected deadlines</div><div class="section-sub">Extracted from uploaded files using simple deadline/date rules.</div></div><button class="btn primary" data-action="go" data-view="plan">Generate study plan</button></div>
      <div class="deadline-list">
        ${state.deadlines.map(d => `<div class="deadline"><div class="date-pill">${d.date ? esc(new Date(d.date).toLocaleDateString(undefined, { month:'short', day:'numeric' })) : '?'}</div><div style="flex:1"><div class="deadline-title">${esc(d.title)}</div><div class="deadline-meta">Source: ${esc(d.source)} · ${esc(d.status)}</div></div></div>`).join('')}
      </div>
    </div>
  `;
}

function planView() {
  const plan = state.studyPlan;
  return `
    ${statusNote()}
    <div class="grid-2">
      <div class="card card-pad">
        <div class="section-head"><div><div class="section-title">Adaptive study path</div><div class="section-sub">Generated by the backend from files, deadlines, and weak topics.</div></div></div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px">
          ${[['1day','1 day'],['3days','3 days'],['1week','1 week']].map(([value,label]) => `<button class="btn ${state.planWindow === value ? 'primary' : 'soft'}" data-action="plan-window" data-value="${value}">${label}</button>`).join('')}
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:18px">
          ${[['easy','Easy'],['medium','Medium'],['exam','Exam-level']].map(([value,label]) => `<button class="btn ${state.planLevel === value ? 'primary' : 'soft'}" data-action="plan-level" data-value="${value}">${label}</button>`).join('')}
        </div>
        ${state.loading ? '<div class="empty"><span class="spinner"></span> Loading plan…</div>' : plan?.tasks?.length ? `<div class="timeline">${plan.tasks.map(task => `<div class="timeline-row"><div class="timeline-dot"></div><div class="timeline-content"><strong>Day ${task.day}: ${esc(task.title)}</strong><div class="section-sub">${esc(task.description)}</div></div></div>`).join('')}</div>` : '<div class="empty">No plan yet. Upload files or click a plan option.</div>'}
      </div>
      <div class="side-stack">
        <div class="card card-pad"><div class="section-title">Based on</div><div class="note" style="margin-top:12px">Files: ${plan?.basedOn?.files ?? state.files.length}<br>Weak topics: ${esc((plan?.basedOn?.weakTopics || state.progress.weakTopics || []).join(', ') || 'none yet')}<br>Deadlines: ${esc((plan?.basedOn?.deadlines || []).join('; ') || 'none detected')}</div></div>
        <button class="btn green block" data-action="load-plan">Refresh plan</button>
      </div>
    </div>
  `;
}

function progressView() {
  const history = state.progress.quizHistory || [];
  return `
    <div class="grid-2">
      <div class="card card-pad">
        <div class="section-title">Progress</div>
        <div class="grid-3" style="margin-top:16px">${metric('XP', state.progress.xp || 0, 'Saved in backend')}${metric('Level', state.progress.level || 1, 'Calculated from XP')}${metric('Quizzes', history.length, 'Submitted attempts')}</div>
        <div style="margin-top:18px"><div class="section-title" style="font-size:16px">Quiz history</div>${history.length ? history.slice().reverse().map(h => `<div class="review-row"><div>✅</div><div><strong>${h.score}/${h.total} · ${h.percent}%</strong><div class="section-sub">${esc(new Date(h.createdAt).toLocaleString())}</div></div></div>`).join('') : '<div class="empty">No quiz attempts yet.</div>'}</div>
      </div>
      <div class="card card-pad"><div class="section-title">Weakness detector</div>${weaknessList()}</div>
    </div>
  `;
}

function weaknessList() {
  const weak = state.progress.weakTopics || [];
  return weak.length ? weak.map(topic => `<div class="review-row bad"><div>⚠️</div><div><strong>${esc(topic)}</strong><div class="section-sub">Detected from wrong quiz answers.</div></div></div>`).join('') : '<div class="empty">No weak topics yet. Submit a quiz to generate this.</div>';
}

function settingsView() {
  return `
    <div class="card card-pad">
      <div class="section-title">Backend connection</div>
      <div class="section-sub" style="margin-bottom:16px">Use this when you deploy the backend or change local ports.</div>
      <div class="settings-row">
        <input id="apiBaseInput" value="${esc(state.apiBase)}" />
        <button class="btn primary" data-action="save-api-base">Save & reconnect</button>
      </div>
      <div class="note" style="margin-top:16px">
        Local default: <code>http://localhost:3001/api</code><br>
        Later deployed example: <code>https://your-backend.com/api</code><br><br>
        Optional RAG service: ${state.ragStatus?.available ? `connected at <code>${esc(state.ragStatus.url)}</code>` : `not connected yet. Start Python service on <code>http://localhost:8000</code> for embeddings/Chroma.`}
      </div>
      <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:18px">
        <button class="btn soft" data-action="reconnect">Reconnect</button>
        <button class="btn danger" data-action="reset-backend">Reset backend data</button>
      </div>
    </div>
  `;
}

function emptyGeneratedView(title, message, nextView) {
  return `
    ${statusNote()}
    <div class="card card-pad"><div class="empty"><h2>${esc(title)}</h2><p>${esc(message)}</p><button class="btn primary" data-action="go" data-view="${nextView}">Go to upload</button></div></div>
  `;
}

async function handleUpload(files) {
  const supportedExtensions = new Set(['pdf', 'pptx', 'docx', 'txt', 'md', 'csv', 'json']);
  const selected = [...files].filter(file => {
    const extension = file.name.toLowerCase().split('.').pop();
    return supportedExtensions.has(extension);
  });
  if (!selected.length) return toast('No supported course files were found in that selection.');
  state.loading = true;
  render();
  try {
    const formData = new FormData();
    selected.forEach(file => formData.append('files', file, file.name));
    const data = await api('/files', { method: 'POST', body: formData });
    applyServerState(data.state);
    setView('upload');
    const mode = data.generation?.mode === 'groq_generation' ? 'AI-generated' : 'document-generated';
    toast(`Uploaded ${data.uploaded.length} file(s). ${data.generation?.flashcardCount || 0} flashcards and ${data.generation?.quizCount || 0} quiz questions ${mode}.`);
  } catch (error) {
    toast(error.message);
  } finally {
    state.loading = false;
    render();
  }
}

async function deleteFile(id) {
  if (!state.connected) return;
  state.loading = true;
  render();
  try {
    const data = await api(`/files/${encodeURIComponent(id)}`, { method: 'DELETE' });
    applyServerState(data);
    toast('File deleted. Saved flashcards and quiz were regenerated from the remaining documents.');
  } catch (error) {
    toast(error.message);
  } finally {
    state.loading = false;
    render();
  }
}

async function sendChat(message) {
  state.loading = true;
  render();
  try {
    const item = await api('/chat', {
      method: 'POST',
      body: JSON.stringify({ message, chatId: state.activeChatId }),
    });
    let chat = state.chats.find(entry => entry.id === item.chatId);
    if (!chat) {
      chat = {
        id: item.chatId,
        title: message.slice(0, 60),
        createdAt: item.createdAt,
        updatedAt: item.createdAt,
        messages: [],
      };
      state.chats = [chat, ...state.chats];
    }
    chat.messages = [...(chat.messages || []), item].slice(-50);
    chat.updatedAt = item.createdAt;
    if (chat.title === 'New chat') chat.title = message.slice(0, 60);
    state.activeChatId = chat.id;
    state.chatHistory = chat.messages;
    state.insights.questionsAsked = (state.insights.questionsAsked || 0) + 1;
  } catch (error) {
    toast(error.message);
  } finally {
    state.loading = false;
    render();
    const box = document.getElementById('messages');
    if (box) box.scrollTop = box.scrollHeight;
  }
}

async function submitQuiz() {
  state.loading = true;
  render();
  try {
    const result = await api('/quiz/submit', { method: 'POST', body: JSON.stringify({ answers: state.quizAnswers }) });
    state.quizResult = result;
    state.progress = result.progress || state.progress;
    toast('Quiz submitted. Progress updated.');
  } catch (error) {
    toast(error.message);
  } finally {
    state.loading = false;
    render();
  }
}

async function loadStudyPlan() {
  if (!state.connected) return;
  state.loading = true;
  render();
  try {
    state.studyPlan = await api(`/study-plan?window=${encodeURIComponent(state.planWindow)}&level=${encodeURIComponent(state.planLevel)}`);
  } catch (error) {
    toast(error.message);
  } finally {
    state.loading = false;
    render();
  }
}

async function regenerateCards() {
  state.loading = true;
  render();
  try {
    const data = await api('/flashcards/generate', { method: 'POST' });
    state.flashcards = data.flashcards || [];
    state.quiz = data.quiz || [];
    state.quizAnswers = {};
    state.quizResult = null;
    const mode = data.generation?.mode === 'groq_generation' ? 'with AI' : 'from document facts';
    toast(`Generated ${state.flashcards.length} flashcards and ${state.quiz.length} quiz questions ${mode}.`);
  } catch (error) {
    toast(error.message);
  } finally {
    state.loading = false;
    render();
  }
}

async function createChat() {
  try {
    const chat = await api('/chats', { method: 'POST', body: JSON.stringify({}) });
    state.chats = [chat, ...state.chats.filter(item => item.id !== chat.id)];
    state.activeChatId = chat.id;
    state.chatHistory = [];
    render();
  } catch (error) {
    toast(error.message);
  }
}

function selectChat(id) {
  const chat = state.chats.find(item => item.id === id);
  if (!chat) return;
  state.activeChatId = chat.id;
  state.chatHistory = chat.messages || [];
  render();
}

async function deleteChat(id) {
  if (!confirm('Delete this chat?')) return;
  try {
    const data = await api(`/chats/${encodeURIComponent(id)}`, { method: 'DELETE' });
    applyServerState(data);
    render();
  } catch (error) {
    toast(error.message);
  }
}

function bindEvents() {
  document.querySelectorAll('[data-action]').forEach(el => {
    el.addEventListener('click', async (event) => {
      const action = el.dataset.action;
      if (action === 'chat-form') return;
      if (['open-upload','open-file-dialog'].includes(action)) {
        if (!state.connected) return toast('Start the backend first, then upload files.');
        document.getElementById('fileInput').click();
      }
      if (action === 'open-folder-dialog') {
        if (!state.connected) return toast('Start the backend first, then upload files.');
        document.getElementById('folderInput').click();
      }
      if (action === 'go') setView(el.dataset.view);
      if (action === 'new-chat') createChat();
      if (action === 'select-chat') selectChat(el.dataset.id);
      if (action === 'delete-chat') deleteChat(el.dataset.id);
      if (action === 'delete-file') deleteFile(el.dataset.id);
      if (action === 'flip-card') { state.flipped = !state.flipped; render(); }
      if (action === 'next-card') { state.cardIndex = (state.cardIndex + 1) % Math.max(state.flashcards.length, 1); state.flipped = false; render(); }
      if (action === 'prev-card') { state.cardIndex = (state.cardIndex - 1 + Math.max(state.flashcards.length, 1)) % Math.max(state.flashcards.length, 1); state.flipped = false; render(); }
      if (action === 'known-card') { state.cardIndex = (state.cardIndex + 1) % Math.max(state.flashcards.length, 1); state.flipped = false; toast('Nice — move to the next card.'); render(); }
      if (action === 'pick-answer') { state.quizAnswers[el.dataset.qid] = Number(el.dataset.index); render(); }
      if (action === 'submit-quiz') submitQuiz();
      if (action === 'reset-quiz-local') { state.quizAnswers = {}; state.quizResult = null; render(); }
      if (action === 'plan-window') { state.planWindow = el.dataset.value; await loadStudyPlan(); }
      if (action === 'plan-level') { state.planLevel = el.dataset.value; await loadStudyPlan(); }
      if (action === 'load-plan') loadStudyPlan();
      if (action === 'regenerate-cards') regenerateCards();
      if (action === 'save-api-base') {
        const input = document.getElementById('apiBaseInput');
        state.apiBase = input.value.replace(/\/+$/, '');
        localStorage.setItem(API_BASE_KEY, state.apiBase);
        await connectAndLoad();
      }
      if (action === 'reconnect') connectAndLoad();
      if (action === 'reset-backend') {
        if (!confirm('Reset all uploaded files and generated data in the local backend?')) return;
        try { const data = await api('/reset', { method: 'POST' }); applyServerState(data); toast('Backend data reset.'); } catch (error) { toast(error.message); }
        render();
      }
    });
  });

  const forms = document.querySelectorAll('form[data-action="chat-form"]');
  forms.forEach(form => {
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const input = form.elements.message;
      const message = input.value.trim();
      if (!message) return;
      input.value = '';
      sendChat(message);
    });
  });
}

const fileInput = document.getElementById('fileInput');
fileInput.addEventListener('change', (event) => {
  handleUpload(event.target.files);
  event.target.value = '';
});

const folderInput = document.getElementById('folderInput');
folderInput.addEventListener('change', (event) => {
  handleUpload(event.target.files);
  event.target.value = '';
});

render();
connectAndLoad();
