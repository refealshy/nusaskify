import { pool } from './db.js';
import type { RetrievedChunk, SearchQuery } from './search.js';

/**
 * Keeps a record of one question: what was asked, in which documents, and which chunks
 * came back with which scores. When an answer is wrong, the record shows where it went
 * wrong: if the right chunk is not among the retrieved ones, retrieval failed; if it is
 * there, the mistake was made afterwards. Returns the id of the record.
 */
export async function logQuery(endpoint: 'search', query: SearchQuery, chunks: RetrievedChunk[]): Promise<number> {
  const { rows } = await pool.query<{ id: number }>(
    `INSERT INTO query_logs (tenant_id, endpoint, question, document_ids, strategy, top_k, retrieved_chunk_ids, scores)
     VALUES ($1, $2, $3, $4::int[], $5, $6, $7::int[], $8::real[])
     RETURNING id`,
    [
      query.tenantId,
      endpoint,
      query.question,
      query.documentIds,
      query.strategy,
      query.topK,
      chunks.map((chunk) => chunk.id), // best first
      chunks.map((chunk) => chunk.score), // same order
    ],
  );
  return rows[0].id;
}
