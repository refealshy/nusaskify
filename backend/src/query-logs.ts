import type { Answer } from './answer.js';
import { pool } from './db.js';
import type { RetrievedChunk, SearchQuery } from './search.js';

/**
 * Keeps a record of one question: what was asked, in which documents, and which chunks
 * came back with which scores. For /api/ask, pass the answer too: the record then also
 * holds what was answered and which chunks were cited.
 *
 * When an answer is wrong, the record shows where it went wrong: if the right chunk is
 * not among the retrieved ones, retrieval failed; if it is there, the mistake was made
 * afterwards, by the chat model. Returns the id of the record.
 */
export async function logQuery(query: SearchQuery, chunks: RetrievedChunk[], answer?: Answer): Promise<number> {
  const { rows } = await pool.query<{ id: number }>(
    `INSERT INTO query_logs (tenant_id, endpoint, question, document_ids, strategy, top_k,
                             retrieved_chunk_ids, scores, status, answer, cited_chunk_ids)
     VALUES ($1, $2, $3, $4::int[], $5, $6, $7::int[], $8::real[], $9, $10, $11::int[])
     RETURNING id`,
    [
      query.tenantId,
      answer ? 'ask' : 'search',
      query.question,
      query.documentIds,
      query.strategy,
      query.topK,
      chunks.map((chunk) => chunk.id), // best first
      chunks.map((chunk) => chunk.score), // same order
      // The last three stay empty (NULL) for a search.
      answer?.status ?? null,
      answer?.answer ?? null,
      answer ? answer.citations.map((citation) => citation.chunk_id) : null,
    ],
  );
  return rows[0].id;
}
