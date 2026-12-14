// The end-to-end checks: the whole API, run for real against Postgres and Ollama.
//
//   pnpm test:e2e
//
// They need the database server (pnpm db:up) and Ollama with both models. They work in
// a database of their own, which they create and drop, so the documents you uploaded
// yourself are not touched. See environment.ts.
//
// The parts run in this order, one check after the other. Within a part, a check may
// build on what the checks before it stored.
import { after, describe } from 'node:test';
import { apiDocsChecks } from './api-docs.js';
import { askChecks } from './ask.js';
import { chunkingChecks } from './chunking.js';
import { documentChecks } from './documents.js';
import { startEnvironment } from './environment.js';
import { failureChecks } from './failures.js';
import { retrievalChecks } from './retrieval.js';
import { schemaChecks } from './schema.js';
import { searchChecks } from './search.js';
import { serviceChecks } from './service.js';

// Before any check is set up: when the database or Ollama is not there, one line that
// says so is more use than every check failing for the same reason.
const env = await startEnvironment().catch((err: unknown) => {
  console.error(`\nThe end-to-end checks cannot start: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
after(() => env.stop());

describe('service', () => serviceChecks(env));
describe('database schema', () => schemaChecks(env));
describe('documents', () => documentChecks(env));
describe('search', () => searchChecks(env));
describe('ask', () => askChecks(env));
describe('chunking strategies', () => chunkingChecks(env));
describe('retrieval, strategy by strategy', () => retrievalChecks(env));
describe('when something fails', () => failureChecks(env));
describe('API documentation', () => apiDocsChecks(env));
