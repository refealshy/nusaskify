# NUSAskify

Internal policy Q&A built with retrieval-augmented generation (RAG): upload policy documents, choose which ones to search, ask a question, and get an answer that cites the source chunks.

NUS AI Training, RAG assignment.

## Tech stack

| Layer | Choice |
|---|---|
| Backend API | Node.js 22 + TypeScript, Express 5, Swagger UI (swagger-jsdoc + swagger-ui-express) |
| Frontend | React 19 + Vite 8, TypeScript |
| Database / vector store | PostgreSQL 18 + pgvector 1.0, in Docker |
| Embedding model | `qwen3-embedding:0.6b` via Ollama (1024 dimensions) |
| Chat model | `qwen3:4b-instruct` via Ollama |

## Run locally

Requires Node.js 22+, pnpm, Docker and [Ollama](https://ollama.com).

```sh
# 1. Models (once)
ollama pull qwen3-embedding:0.6b
ollama pull qwen3:4b-instruct

# 2. Database: Postgres + pgvector on localhost:5432
pnpm db:up

# 3. Dependencies (once)
pnpm install

# 4. Backend and frontend, in watch mode
pnpm dev
```

| URL | What |
|---|---|
| http://localhost:5173 | Web UI |
| http://localhost:3000/api-docs | API docs (Swagger UI) |
| http://localhost:3000/api/health | Health check: database, pgvector and Ollama models |

Every setting has a default that matches the steps above. To change one, copy `.env.example` to `.env` and edit it.

## Scripts

| Command | What it does |
|---|---|
| `pnpm dev` | Backend (port 3000) and frontend (port 5173) in watch mode |
| `pnpm build` | Type-check and build both apps |
| `pnpm typecheck` | Type-check both apps |
| `pnpm test` | Unit tests of the backend: parsing, chunking, validation, settings, checking the chat model's reply (no database or Ollama needed) |
| `pnpm test:e2e` | End-to-end checks of the whole API, run for real: upload, versions, tenants, search, answers with citations, both chunking strategies, failures (needs `pnpm db:up` and Ollama with both models) |
| `pnpm samples:load` | Upload the six sample documents in `samples/` through the API, each under its tenant (needs `pnpm dev` running) |
| `pnpm samples:questions` | Ask the 39 sample questions through the API and report, per scenario: where the right chunk was retrieved, whether the answer is right, and whether a filter let anything through |
| `pnpm db:up` / `pnpm db:down` | Start / stop the database container (data is kept) |
| `pnpm db:psql` | Open `psql` in the database |

The SQL files in `db/init/` run only when the database volume is first created. After changing them, recreate the database with `docker compose down -v` then `pnpm db:up`. This deletes all data.

The sample set, and what each document and question is in it for, is described in [samples/README.md](samples/README.md).

`pnpm test:e2e` does not touch your documents. It creates a database of its own next to the real one (the same name plus `_e2e`), fills it through the API and drops it at the end. It starts the API itself, on a free port, so `pnpm dev` does not have to be running. It takes about a minute, longer when Ollama runs without a GPU.

## Project structure

```
backend/               Express API
  src/config.ts        settings from the environment / .env, with defaults
  src/db.ts            Postgres connection pool (pgvector types registered)
  src/ollama.ts        Ollama client
  src/embedding.ts     texts and questions -> vectors, with the embedding model
  src/openapi.ts       OpenAPI spec, built from @openapi comments in src/routes
  src/errors.ts        HttpError and the handler that turns errors into JSON responses
  src/validation.ts    checks on what the client sends (upload metadata, search input, ids)
  src/documents.ts     SQL for documents and chunks, including the version rule
  src/search.ts        semantic search: one SQL query that filters, then takes the top k
  src/answer.ts        retrieved chunks -> an answer with checked citations, or "not enough information"
  src/query-logs.ts    writes one query_logs row per question
  src/middleware/      request middleware (tenant from the X-Tenant-Id header, JSON body)
  src/routes/          one file per group of endpoints
  src/ingestion/       upload pipeline: parse (PDF, DOCX) -> chunk (semantic and structure-based) -> embed -> store
  test/                unit tests (*.test.ts), and the sample files the tests read (test/fixtures)
  test/e2e/            end-to-end checks, one file per part; run.ts runs them, environment.ts sets up what they run against
  scripts/             clients of the running API: load the sample set, ask the sample questions
frontend/              React app; /api requests are proxied to the backend
samples/               sample documents (PDF, DOCX), their metadata, and the questions with known answers
db/init/               SQL run when the database is first created: pgvector, then the tables
compose.yaml           Postgres 18 + pgvector
```

## Report

### Flow diagram

_TODO_

### Database diagram

_TODO_

### Semantic vs. structure-based chunking

_TODO_

### Test results (TC1–TC8)

_TODO_
