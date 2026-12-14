import { Router } from 'express';
import { answerQuestion } from '../answer.js';
import { config } from '../config.js';
import { DEFAULT_STRATEGY } from '../ingestion/strategies.js';
import { requireJson } from '../middleware/json.js';
import { logQuery } from '../query-logs.js';
import { retrieve } from '../search.js';
import { readSearchInput } from '../validation.js';

export const askRouter = Router();

/**
 * @openapi
 * /api/ask:
 *   post:
 *     summary: Ask a question - an answer written from the selected documents, with citations
 *     description: |
 *       Retrieves chunks exactly as `/api/search` does: the same body, and the same filter
 *       inside the retrieval query, before the top k are taken (the caller's tenant, the
 *       selected documents, documents in effect today). Then the chat model writes an
 *       answer **from those chunks only**, and names the chunks it took the answer from.
 *
 *       **Not enough information.** Instead of a made-up answer, `status` is
 *       `not_enough_info` and `answer` is null. `reason` says where that was decided:
 *       - `nothing_retrieved`: none of the selected documents may be used (another tenant's,
 *         expired, not in effect today, or not there), so there is nothing to answer from;
 *       - `low_score`: even the best chunk is far from the question: its score is below
 *         `min_score` (the `ASK_MIN_SCORE` setting);
 *       - `no_answer_in_chunks`: the chat model read the chunks and found no answer in them;
 *       - `answer_not_cited`: the chat model answered without naming a chunk it was given.
 *         An answer that cannot be traced to a source is not passed on.
 *
 *       The first two are decided by retrieval, and the chat model is not asked. The last
 *       two are decided by what the chat model replied.
 *
 *       **Citations.** Every citation is one of the entries of `chunks`: the chat model can
 *       only name chunks by their place in the list it was given, and a name that is not in
 *       that list is dropped. Read the cited chunk to see whether it supports the answer.
 *
 *       Every call that gets a 200 is recorded in the `query_logs` table, with the answer
 *       and the cited chunks.
 *     tags: [Ask]
 *     parameters:
 *       - $ref: '#/components/parameters/TenantId'
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/QuestionRequest'
 *     responses:
 *       200:
 *         description: >-
 *           The answer with its sources, or `not_enough_info`. Both are a 200: the question was
 *           handled, and "the documents do not say" is a result, not a failure.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   enum: [answered, not_enough_info]
 *                 reason:
 *                   type: string
 *                   nullable: true
 *                   enum: [nothing_retrieved, low_score, no_answer_in_chunks, answer_not_cited, null]
 *                   description: Why there is no answer. null when `status` is `answered`.
 *                   example: null
 *                 answer:
 *                   type: string
 *                   nullable: true
 *                   description: In the language of the question. null when `status` is `not_enough_info`.
 *                   example: Full-time employees who have completed their probation period may work remotely up to 2 days per week.
 *                 citations:
 *                   type: array
 *                   description: The chunks the answer is taken from. Empty when there is no answer.
 *                   items:
 *                     $ref: '#/components/schemas/Citation'
 *                 chunks:
 *                   type: array
 *                   description: The retrieved chunks, best first - what `/api/search` returns for the same body.
 *                   items:
 *                     $ref: '#/components/schemas/RetrievedChunk'
 *                 chunks_in_prompt:
 *                   type: integer
 *                   description: >-
 *                     How many of `chunks`, counted from the first, the chat model was given. 0 when it
 *                     was not asked. Less than the number of chunks when they do not all fit in the
 *                     room the prompt has for them (the `ASK_CONTEXT_CHARS` setting).
 *                   example: 3
 *                 strategy:
 *                   $ref: '#/components/schemas/Strategy'
 *                 top_k:
 *                   type: integer
 *                   example: 3
 *                 min_score:
 *                   type: number
 *                   description: The lowest score the best chunk may have for the chat model to be asked.
 *                   example: 0.35
 *                 log_id:
 *                   type: integer
 *                   description: Id of this call's row in `query_logs`.
 *                   example: 18
 *       400:
 *         description: >-
 *           `tenant_required`, `tenant_invalid`, `invalid_json`, or `invalid_request` (a field is
 *           missing or wrong; `details` lists each one)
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
 *       502:
 *         description: "`chat_reply_invalid`: the chat model did not reply in the format it was asked for"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       503:
 *         description: "`embedding_unavailable` or `chat_unavailable`: that model did not answer"
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
askRouter.post('/ask', requireJson, async (req, res) => {
  const input = readSearchInput(req.body, { topK: config.searchTopK, strategy: DEFAULT_STRATEGY });
  const query = { tenantId: req.tenantId, ...input };

  const chunks = await retrieve(query);
  const result = await answerQuestion(query.question, chunks);
  const logId = await logQuery(query, chunks, result);

  res.json({
    status: result.status,
    reason: result.reason,
    answer: result.answer,
    citations: result.citations,
    chunks,
    chunks_in_prompt: result.chunksInPrompt,
    strategy: query.strategy,
    top_k: query.topK,
    min_score: config.askMinScore,
    log_id: logId,
  });
});
