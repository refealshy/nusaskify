import { Router } from 'express';
import { config } from '../config.js';
import { DEFAULT_STRATEGY } from '../ingestion/strategies.js';
import { requireJson } from '../middleware/json.js';
import { logQuery } from '../query-logs.js';
import { retrieve } from '../search.js';
import { readSearchInput } from '../validation.js';

export const searchRouter = Router();

/**
 * @openapi
 * /api/search:
 *   post:
 *     summary: Semantic search only (no LLM) - the chunks closest in meaning to a question
 *     description: |
 *       Embeds the question and returns the most similar chunks, best first, each with its
 *       score. Use it to see what retrieval finds before any answer is written.
 *
 *       Only chunks that may be used are compared at all. The filter is part of the same
 *       database query, applied **before** the top k are taken:
 *       - the caller's tenant only;
 *       - the documents listed in `document_ids` only;
 *       - documents in effect today only: the newest version of a policy, inside its validity
 *         period. Expired versions are skipped even when they are listed.
 *
 *       Every call is recorded in the `query_logs` table.
 *     tags: [Search]
 *     parameters:
 *       - $ref: '#/components/parameters/TenantId'
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [question, document_ids]
 *             properties:
 *               question:
 *                 type: string
 *                 maxLength: 1000
 *                 example: Can I work from home?
 *               document_ids:
 *                 type: array
 *                 minItems: 1
 *                 maxItems: 100
 *                 items:
 *                   type: integer
 *                   minimum: 1
 *                 description: The documents to search in, by id (see the document list).
 *                 example: [1, 2]
 *               top_k:
 *                 type: integer
 *                 minimum: 1
 *                 maximum: 20
 *                 description: How many chunks to return at most. Default 5 (`SEARCH_TOP_K`).
 *                 example: 3
 *               strategy:
 *                 allOf:
 *                   - $ref: '#/components/schemas/Strategy'
 *                 description: Which set of chunks to search in. Default `structure`.
 *     responses:
 *       200:
 *         description: The best chunks, best first. The list is empty when no selected document may be used.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 strategy:
 *                   $ref: '#/components/schemas/Strategy'
 *                 top_k:
 *                   type: integer
 *                   example: 3
 *                 chunks:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/RetrievedChunk'
 *                 log_id:
 *                   type: integer
 *                   description: Id of this call's row in `query_logs`.
 *                   example: 17
 *       400:
 *         description: >-
 *           `tenant_required`, `invalid_json`, or `invalid_request` (a field is missing or wrong;
 *           `details` lists each one)
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       415:
 *         description: "`json_required`: the body was not sent as JSON"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       503:
 *         description: "`embedding_unavailable`: the embedding model did not answer"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
searchRouter.post('/search', requireJson, async (req, res) => {
  const input = readSearchInput(req.body, { topK: config.searchTopK, strategy: DEFAULT_STRATEGY });
  const query = { tenantId: req.tenantId, ...input };

  const chunks = await retrieve(query);
  const logId = await logQuery('search', query, chunks);

  res.json({ strategy: query.strategy, top_k: query.topK, chunks, log_id: logId });
});
