# Carlo & Co. Prototype 

## Quick start

Requirements: Node.js 18 or newer and npm.

```bash
npm run setup
npm start
```

Open `http://localhost:3001` and upload `sample_course_notes.txt`.

The default `json` storage driver needs no database. Run checks with:

```bash
npm run check
npm test
```

## Folder structure

```text
CarloAndCo_backend_ready_RAG/
├── frontend/
│   ├── index.html
│   ├── styles.css
│   └── app.js
├── backend/
│   ├── server.js
│   ├── package.json
│   ├── migrations/
│   ├── src/storage/
│   ├── uploads/
│   └── data/db.json
├── rag_service/
│   ├── ingest.py
│   ├── rag.py
│   ├── rag_service.py
│   ├── test_pipeline.py
│   ├── requirements.txt
│   └── .env.example
├── docs/
│   └── PRODUCTION_ROADMAP.md
├── API_CONTRACT.md
└── sample_course_notes.txt
```

## PostgreSQL mode

PostgreSQL support now includes normalized tables, checksum-verified migrations, transactional updates, concurrency tests, and a one-time JSON importer.

With Docker installed:

```bash
docker compose up -d postgres
cp backend/.env.example backend/.env
```

Set these values in `backend/.env`:

```text
STORAGE_DRIVER=postgres
DATABASE_URL=postgresql://carlo:carlo_local_only@127.0.0.1:5432/carlo
```

Prepare the database:

```bash
npm run db:check
npm run db:migrate
```

Import existing `backend/data/db.json` data once:

```bash
npm run db:import-json
```

Then run `npm start`. For hosted PostgreSQL, set `DATABASE_SSL=true` and keep certificate verification enabled.

The API exposes:

- `GET /api/health` for process liveness
- `GET /api/ready` for persistence readiness

## Optional RAG service

The app works without Python. To enable semantic retrieval:

```bash
cd rag_service
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
uvicorn rag_service:app --reload --port 8000
```

The Groq key in `rag_service/.env` is optional. With it, the tool-calling study agent produces polished grounded answers, can render and inspect diagrams or figures on requested PDF pages, uploads generate higher-quality flashcards and quizzes, and likely deadline passages receive a second AI cleanup pass. Visual descriptions are cached under `rag_service/data`. Without the key, exact-page text retrieval, semantic search, deterministic deadline parsing, and document-based study-material fallbacks still work. Generated data is persisted in JSON or PostgreSQL and remains available after restart.


## Recommended next step

Next, turn this into a proper app stack:

1. Move frontend into React/Vite or Next.js.
2. Finish moving endpoints from whole-state persistence to resource repositories.
3. Add users/auth.
4. Resolve course and user scope from authenticated memberships.
5. Add background jobs for large-file parsing and study-material generation.
6. Add generation versioning so users can keep multiple card and quiz sets.
