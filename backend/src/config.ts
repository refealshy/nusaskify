import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Load the repo-root .env if it exists. Variables already set in the shell win.
const envFile = fileURLToPath(new URL('../../.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

const env = process.env;

export const config = {
  port: Number(env.PORT ?? 3000),
  databaseUrl: env.DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/nusaskify',
  ollamaHost: env.OLLAMA_HOST ?? 'http://127.0.0.1:11434',
  embeddingModel: env.EMBEDDING_MODEL ?? 'qwen3-embedding:0.6b',
  // Must equal the embedding model's output size and the vector(N) column.
  embeddingDim: Number(env.EMBEDDING_DIM ?? 1024),
  chatModel: env.CHAT_MODEL ?? 'qwen3:4b-instruct',
  // Largest file POST /api/documents accepts.
  maxUploadBytes: Number(env.MAX_UPLOAD_MB ?? 10) * 1024 * 1024,
  // Chunk sizes, in characters, for both strategies. See ChunkSizes in src/ingestion/chunk-structure.ts.
  chunkMaxChars: Number(env.CHUNK_MAX_CHARS ?? 1200),
  chunkMinChars: Number(env.CHUNK_MIN_CHARS ?? 100),
  // How many chunks a search returns when the request does not say.
  searchTopK: Number(env.SEARCH_TOP_K ?? 5),
};
