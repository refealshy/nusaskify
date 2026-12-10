import pgvector from 'pgvector/pg';
import { pool } from './db.js';
import { searchableOn, today } from './documents.js';
import { embedQuestion } from './embedding.js';
import type { Strategy } from './ingestion/strategies.js';

export type SearchQuery = {
  tenantId: string;
  question: string;
  /** The documents the user selected. */
  documentIds: number[];
  /** How many chunks to return at most. */
  topK: number;
  strategy: Strategy;
};

/** A chunk found by a search, as the API returns it. */
export type RetrievedChunk = {
  id: number;
  document_id: number;
  document_title: string;
  document_version: number;
  chunk_index: number;
  /** Cosine similarity between the question and the chunk. Higher is closer in meaning; 1 is the maximum. */
  score: number;
  content: string;
};

/**
 * Semantic search: the chunks whose meaning is closest to the question, best first.
 *
 * The question becomes a vector, and the database compares it with the vector of every
 * chunk that may be used. Which chunks may be used is decided by the WHERE clause, in
 * the same query and before the top k are taken:
 * - only the caller's tenant,
 * - only the documents the user selected,
 * - only documents that are in effect today (newest version, inside its validity period).
 *
 * Filtering after taking the top k would be wrong: chunks that may not be used would
 * take places among the k, and the right chunk could fall out of the result.
 */
export async function retrieve(query: SearchQuery): Promise<RetrievedChunk[]> {
  const questionVector = await embedQuestion(query.question);

  // "<=>" is pgvector's cosine distance: 0 for the same direction, up to 2 for opposite.
  // Similarity = 1 - distance.
  const { rows } = await pool.query<RetrievedChunk>(
    `SELECT c.id, d.id AS document_id, d.title AS document_title, d.version AS document_version,
            c.chunk_index, 1 - (c.embedding <=> $1::vector) AS score, c.content
     FROM chunks c
     JOIN documents d ON d.id = c.document_id
     WHERE d.tenant_id = $2
       AND d.id = ANY ($3::int[])
       AND ${searchableOn('$4')}
       AND c.strategy = $5
     ORDER BY c.embedding <=> $1::vector, c.id
     LIMIT $6`,
    [pgvector.toSql(questionVector), query.tenantId, query.documentIds, today(), query.strategy, query.topK],
  );
  return rows.map((row) => ({ ...row, score: Math.round(row.score * 10000) / 10000 }));
}
