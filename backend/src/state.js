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
    chatHistory: [],
  };
}

function normalizeState(value = {}) {
  const defaults = emptyState();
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
    chatHistory: Array.isArray(value.chatHistory) ? value.chatHistory : defaults.chatHistory,
  };
}

module.exports = { emptyState, normalizeState };
