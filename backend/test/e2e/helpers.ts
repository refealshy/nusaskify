// Small tools shared by the end-to-end checks.
import assert from 'node:assert/strict';
import type { ApiResponse, FoundChunkJson } from './environment.js';

// Qwen3 embedding models want a question introduced like this. It is written out here,
// not taken from the app, so that scores can be worked out independently of it.
export const QUESTION_PREFIX =
  'Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery: ';

/**
 * The response must be an error in the API's one error format, with this status and
 * code and, when `fields` is given, complaints about exactly these fields.
 */
export function assertError(res: ApiResponse, status: number, code: string, fields?: string[]): void {
  assert.deepEqual(
    { status: res.status, code: res.body?.error?.code },
    { status, code },
    `expected ${status} ${code}, got ${res.status} ${JSON.stringify(res.body)}`,
  );
  assert.equal(typeof res.body.error.message, 'string');
  if (fields) {
    const details: { field: string }[] = res.body.error.details ?? [];
    assert.deepEqual(
      details.map((detail) => detail.field),
      fields,
      JSON.stringify(res.body.error),
    );
  }
}

/** 0, 1, 2 ... up to, but not including, `length`. */
export const range = (length: number) => Array.from({ length }, (_, i) => i);

/** Texts as one line with single spaces: to compare text whatever its line breaks. */
export const oneLine = (texts: string[]) => texts.join(' ').replace(/\s+/g, ' ').trim();

/** True when the scores go down, or stay equal, from the first chunk to the last. */
export const bestFirst = (chunks: FoundChunkJson[]) =>
  chunks.every((chunk, i) => i === 0 || chunks[i - 1].score >= chunk.score);

/** How alike two vectors point: 1 for the same direction. Worked out here, without the database. */
export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let squaresA = 0;
  let squaresB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    squaresA += a[i] * a[i];
    squaresB += b[i] * b[i];
  }
  return dot / Math.sqrt(squaresA * squaresB);
}
