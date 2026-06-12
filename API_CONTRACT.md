# Carlo & Co. API Contract

Base Node API:

```text
http://localhost:3001/api
```

The Node process also serves the frontend at:

```text
http://localhost:3001
```

Optional Python RAG service:

```text
http://localhost:8000
```

---

## Node backend endpoints

### `GET /api/health`

Checks if the Node backend is running.

Response:

```json
{
  "ok": true,
  "name": "Carlo & Co backend",
  "version": "0.1.0",
  "environment": "development",
  "uptimeSeconds": 12,
  "port": 3001,
  "ragServiceUrl": "http://localhost:8000",
  "storageDriver": "postgres"
}
```

Every API response includes an `x-request-id` header. API requests are rate-limited, and browser origins must be included in `FRONTEND_URLS`.

### `GET /api/ready`

Checks whether the configured persistence driver is reachable.

```json
{
  "ok": true,
  "storage": {
    "ok": true,
    "driver": "postgres",
    "database": "carlo"
  }
}
```

Returns HTTP `503` when persistence is unavailable.

### `GET /api/rag/status`

Checks if the optional Python RAG service is available.

Response when connected:

```json
{
  "available": true,
  "url": "http://localhost:8000",
  "ok": true,
  "service": "carlo-rag-service",
  "hasGroqKey": true,
  "collections": ["default_course"]
}
```

Response when not connected:

```json
{
  "available": false,
  "url": "http://localhost:8000",
  "error": "fetch failed"
}
```

### `GET /api/state`

Returns frontend state: files, flashcards, quiz, deadlines, progress, and chat history.

### `POST /api/files`

Uploads course files.

Supported extensions are PDF, DOCX, TXT, MD, CSV, and JSON. Size and file-count limits are configurable through backend environment variables.

Request:

```text
multipart/form-data
files: File[]
```

Response:

```json
{
  "uploaded": [],
  "state": {},
  "rag": {
    "available": true,
    "indexed": true,
    "indexedChunkCount": 12
  }
}
```

### `DELETE /api/files/:id`

Deletes an uploaded file and regenerates derived study data.

### `POST /api/chat`

Asks Carlo a question.

Request:

```json
{
  "chatId": "uuid",
  "message": "What is the deadline for the assignment?"
}
```

Response:

```json
{
  "id": "uuid",
  "chatId": "uuid",
  "message": "What is the deadline for the assignment?",
  "answer": "...",
  "confidence": "medium",
  "sources": [],
  "usedRag": true,
  "mode": "groq_rag",
  "createdAt": "2026-06-12T..."
}
```

If the RAG service is not running, `usedRag` becomes `false` and the Node backend falls back to keyword search.

For questions about a diagram, graph, chart, table, figure, screenshot, or image
on a named PDF page, the RAG agent can render that exact uploaded page and use a
cached Groq vision description. This requires `GROQ_API_KEY`.

### `POST /api/rag/reindex`

Rebuilds the RAG collection from all currently uploaded files, including PDF
page paths and image metadata.

### `POST /api/chats`

Creates a new independent chat thread.

### `DELETE /api/chats/:id`

Deletes one chat thread and returns the updated frontend state.

### `GET /api/flashcards`

Returns generated flashcards.

### `POST /api/flashcards/generate`

Regenerates and persists both flashcards and quiz questions from uploaded file text. Uses the RAG service generator when configured and a document-only fallback otherwise.

### `GET /api/quiz`

Returns generated quiz questions.

### `POST /api/quiz/submit`

Submits quiz answers and updates progress/weaknesses.

### `GET /api/deadlines`

Returns detected deadlines.

### `GET /api/study-plan?window=3days&level=medium`

Returns an adaptive study plan.

### `POST /api/reset`

Deletes local uploaded data and resets JSON state.

This endpoint is intentionally retained for prototype development. It must require authentication and authorization before public deployment.

---

## Python RAG service endpoints

### `GET /health`

Checks the RAG service.

### `POST /index-texts`

Indexes extracted text into ChromaDB.

Request:

```json
{
  "courseId": "default_course",
  "files": [
    {
      "id": "file-id",
      "name": "lecture1.pdf",
      "mimeType": "application/pdf",
      "text": "Extracted text..."
    }
  ]
}
```

### `POST /generate-study-materials`

Generates structured flashcards and multiple-choice quiz questions using only supplied uploaded-document text. Requires `GROQ_API_KEY`; the Node backend uses its document-only fallback when this endpoint is unavailable.

### `POST /answer`

Retrieves relevant chunks and optionally asks Groq for a grounded answer.

Request:

```json
{
  "courseId": "default_course",
  "question": "Explain regular expressions",
  "k": 4,
  "useContext": true
}
```

`useContext` includes adjacent chunks from the same page, slide, section, or uploaded-text sequence around each semantic match.
