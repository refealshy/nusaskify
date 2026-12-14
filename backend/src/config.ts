import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Load the repo-root .env if it exists. Variables already set in the shell win.
const envFile = fileURLToPath(new URL('../../.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

const env = process.env;

/** The most chunks one search may ask for. */
export const MAX_TOP_K = 20;

type NumberRange = { min?: number; max?: number; whole?: boolean };

/**
 * Reads a setting that is a number. Left out, or left empty, it gets the default.
 * Anything else that is not a number in range stops the server as it starts, with a
 * message that names the setting. Otherwise the mistake shows up much later and far
 * from its cause: an empty CHUNK_MAX_CHARS would be read as 0, and the first upload
 * would never end.
 */
export function numberSetting(
  values: Record<string, string | undefined>,
  name: string,
  fallback: number,
  { min = -Infinity, max = Infinity, whole = false }: NumberRange = {},
): number {
  const text = values[name]?.trim() ?? '';
  if (text === '') return fallback;

  const value = Number(text);
  if (Number.isNaN(value) || value < min || value > max || (whole && !Number.isInteger(value))) {
    const kind = whole ? 'a whole number' : 'a number';
    const range = max === Infinity ? `of at least ${min}` : `from ${min} to ${max}`;
    throw new Error(`The setting ${name} must be ${kind} ${range}, but it is "${text}"`);
  }
  return value;
}
const number = (name: string, fallback: number, range?: NumberRange) => numberSetting(env, name, fallback, range);

const chunkMaxChars = number('CHUNK_MAX_CHARS', 1200, { min: 100, whole: true });

export const config = {
  port: number('PORT', 3000, { min: 0, max: 65535, whole: true }),
  databaseUrl: env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/nusaskify',
  ollamaHost: env.OLLAMA_HOST || 'http://127.0.0.1:11434',
  embeddingModel: env.EMBEDDING_MODEL || 'qwen3-embedding:0.6b',
  // Must equal the embedding model's output size and the vector(N) column.
  embeddingDim: number('EMBEDDING_DIM', 1024, { min: 1, whole: true }),
  chatModel: env.CHAT_MODEL || 'qwen3:4b-instruct',
  // Largest file POST /api/documents accepts.
  maxUploadBytes: Math.round(number('MAX_UPLOAD_MB', 10, { min: 0.001 }) * 1024 * 1024),
  // Most text one document may hold, in characters. A small file can hold a lot of it.
  maxDocumentChars: number('MAX_DOCUMENT_CHARS', 1_000_000, { min: 1000, whole: true }),
  // Chunk sizes, in characters, for both strategies. See ChunkSizes in src/ingestion/chunk-structure.ts.
  chunkMaxChars,
  chunkMinChars: number('CHUNK_MIN_CHARS', 100, { min: 0, max: chunkMaxChars, whole: true }),
  // How many chunks a search returns when the request does not say.
  searchTopK: number('SEARCH_TOP_K', 5, { min: 1, max: MAX_TOP_K, whole: true }),
  // /api/ask: when even the best chunk scores below this, the answer is "not enough
  // information" and the chat model is not asked. See src/answer.ts.
  askMinScore: number('ASK_MIN_SCORE', 0.35, { min: -1, max: 1 }),
  // /api/ask: the chat model is given the best chunks that fit in this many characters.
  // Must leave room in the context window below for the instructions, the question and the answer.
  askContextChars: number('ASK_CONTEXT_CHARS', 8000, { min: 100, whole: true }),
  // The context window asked of Ollama for the chat model, in tokens.
  chatContextTokens: number('CHAT_CONTEXT_TOKENS', 4096, { min: 512, whole: true }),
};
