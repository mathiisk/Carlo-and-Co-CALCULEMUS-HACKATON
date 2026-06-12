# Production Roadmap

The current application is a working single-user prototype. Production work should be delivered in bounded migrations so the demo remains usable throughout the transition.

## Phase 0: Foundation

Status: started in this version.

- Single-process local startup
- Environment-driven configuration
- HTTP security headers and CORS allowlist
- Rate limiting
- Upload validation
- Structured request logs and request IDs
- Graceful shutdown
- Smoke tests
- Repository and secret hygiene

Exit criteria:

- `npm run check` and `npm test` pass
- The frontend and API run from one command
- No known npm vulnerabilities

## Phase 1: PostgreSQL

Status: in progress.

- [x] Add PostgreSQL and checksum-verified migrations
- [x] Introduce JSON and PostgreSQL persistence drivers
- [x] Model users, courses, memberships, files, chunks, flashcards, quizzes, deadlines, progress, and chat messages
- [x] Add a one-time JSON import command
- [x] Serialize concurrent JSON writes and use PostgreSQL transactions/advisory locks
- [x] Keep the public API contract stable during migration
- [x] Add transaction and concurrency tests
- [ ] Move endpoints from whole-state persistence to resource repositories
- [ ] Add production backup and restore procedures
- [ ] Add deployment-time migration execution

Recommended exit criteria:

- No runtime writes to `backend/data/db.json`
- Every record is scoped to a course and user
- Database migrations run automatically in CI and deployment
- Backup and restore are documented and tested

## Phase 2: Authentication and Authorization

- Add email/password or managed identity authentication
- Store passwords only through a mature password-hashing library
- Add secure session cookies or short-lived tokens with rotation
- Enforce course membership and resource ownership in every query
- Add CSRF protection when cookie authentication is used
- Add password reset, email verification, and audit events

Recommended exit criteria:

- Cross-user data access tests pass
- Reset and destructive endpoints require explicit authorization
- Secrets are managed by the deployment platform

## Phase 3: Background Processing and File Storage

- Store original files in S3-compatible object storage
- Queue parsing, chunking, embedding, and study-content generation
- Return upload job status instead of blocking the request
- Add retries, idempotency keys, dead-letter handling, and job observability
- Scan uploads for malware before processing

Recommended exit criteria:

- Upload requests return quickly for large documents
- Failed jobs can be retried safely
- Web instances do not depend on local disk

## Phase 4: RAG and LLM Quality

- Persist chunk and embedding metadata in PostgreSQL
- Choose a production vector store or PostgreSQL vector extension
- Version prompts, embedding models, and generated content
- Generate flashcards, quizzes, and deadlines through queued AI jobs
- Add source citation checks, evaluation datasets, and cost controls
- Add provider timeouts, retries, and circuit breakers

## Phase 5: Frontend and Delivery

- Move the frontend to React/Vite or Next.js
- Add typed API clients and schema validation
- Add loading, retry, empty, and failure states
- Add accessibility and responsive-browser testing
- Containerize services
- Add CI for linting, tests, migrations, dependency auditing, and image scanning
- Add staging and production environments with HTTPS
- Add metrics, tracing, error reporting, dashboards, and alerts

## Immediate Next Milestone

The next implementation milestone is to finish Phase 1 and begin Phase 2:

1. Replace whole-state reads/writes with resource-specific repositories.
2. Add backup, restore, and deployment migration procedures.
3. Introduce authenticated users and secure sessions.
4. Resolve course scope from authenticated membership instead of environment defaults.
5. Require authorization for uploads, chat history, progress, deletion, and reset operations.
