function emptyState() {
  return {
    files: [],
    flashcards: [],
    quiz: [],
    deadlines: [],
    progress: {
      xp: 0,
      streak: 0,
      level: 1,
      weakTopics: [],
      completedTasks: [],
      quizHistory: [],
      activityLog: [],
      reviewedCards: [],
      lastActivityDate: null,
    },
    chats: [],
    activeChatId: null,
    chatHistory: [],
  };
}

function normalizeState(value = {}) {
  const defaults = emptyState();
  let chats = Array.isArray(value.chats) ? value.chats.map((chat) => ({
    id: chat.id,
    title: chat.title || 'New chat',
    createdAt: chat.createdAt || new Date().toISOString(),
    updatedAt: chat.updatedAt || chat.createdAt || new Date().toISOString(),
    messages: Array.isArray(chat.messages) ? chat.messages : [],
  })) : [];

  if (!chats.length && Array.isArray(value.chatHistory) && value.chatHistory.length) {
    const createdAt = value.chatHistory[0]?.createdAt || new Date().toISOString();
    chats = [{
      id: '00000000-0000-4000-8000-000000000003',
      title: 'Previous chat',
      createdAt,
      updatedAt: value.chatHistory.at(-1)?.createdAt || createdAt,
      messages: value.chatHistory,
    }];
  }
  const activeChatId = chats.some((chat) => chat.id === value.activeChatId)
    ? value.activeChatId
    : chats[0]?.id || null;
  const chatHistory = chats.find((chat) => chat.id === activeChatId)?.messages || [];

  return {
    ...defaults,
    ...value,
    files: Array.isArray(value.files) ? value.files : defaults.files,
    flashcards: Array.isArray(value.flashcards) ? value.flashcards : defaults.flashcards,
    quiz: Array.isArray(value.quiz) ? value.quiz : defaults.quiz,
    deadlines: Array.isArray(value.deadlines) ? value.deadlines : defaults.deadlines,
    progress: {
      ...defaults.progress,
      ...(value.progress || {}),
      weakTopics: Array.isArray(value.progress?.weakTopics) ? value.progress.weakTopics : [],
      completedTasks: Array.isArray(value.progress?.completedTasks) ? value.progress.completedTasks : [],
      quizHistory: Array.isArray(value.progress?.quizHistory) ? value.progress.quizHistory : [],
      activityLog: Array.isArray(value.progress?.activityLog) ? value.progress.activityLog : [],
      reviewedCards: Array.isArray(value.progress?.reviewedCards) ? value.progress.reviewedCards : [],
      lastActivityDate: value.progress?.lastActivityDate || null,
    },
    chats,
    activeChatId,
    chatHistory,
  };
}

module.exports = { emptyState, normalizeState };
