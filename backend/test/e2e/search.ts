// POST /api/search: what comes back, what may be searched, what is refused, what is logged.
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import {
  type ApiResponse,
  type DocumentJson,
  type Environment,
  type FoundChunkJson,
  OTHER_TENANT,
  type RequestOptions,
  TENANT,
} from './environment.js';
import { assertError, bestFirst, cosine, QUESTION_PREFIX } from './helpers.js';

const LEAVE_QUESTION = 'How many days of annual leave do employees get per year?';
const HOME_QUESTION = 'Can I work from home?';

export function searchChecks({ api, store, sql, reset, embed }: Environment) {
  let leaveOld: DocumentJson; // version 1 of the leave policy: expired
  let leave: DocumentJson; // version 2: the one in effect
  let remote: DocumentJson;
  let future: DocumentJson; // starts in 2099
  let lapsed: DocumentJson; // ended in 2024
  let theirRemote: DocumentJson; // the other tenant's

  // What the first two searches returned: later checks compare with them.
  let firstLogId: number;
  let firstChunks: FoundChunkJson[];
  let homeChunks: FoundChunkJson[];

  // Searches answered with 200, per tenant. Each must be in the log exactly once.
  const answered: Record<string, number> = { [TENANT]: 0, [OTHER_TENANT]: 0 };
  async function post(options: RequestOptions): Promise<ApiResponse> {
    const res = await api('POST', '/api/search', options);
    if (res.status === 200) answered[options.tenant ?? TENANT] += 1;
    return res;
  }
  // These checks count chunks, so unless they say otherwise they search the
  // structure-based ones: how many of those there are does not depend on the model.
  const search = (body: Record<string, unknown>, options: RequestOptions = {}) =>
    post({ ...options, json: { strategy: 'structure', ...body } });
  const countLogs = async () => (await sql<{ n: number }>('SELECT count(*)::int AS n FROM query_logs'))[0].n;

  before(async () => {
    await reset();
    const from2026 = { version: '1', valid_from: '2026-01-01' };
    leaveOld = await store('annual-leave-policy.pdf', { title: 'Annual Leave Policy', version: '1', valid_from: '2025-01-01' });
    leave = await store('annual-leave-policy.pdf', { title: 'Annual Leave Policy', version: '2', valid_from: '2026-01-01' });
    remote = await store('remote-work-policy.docx', { title: 'Remote Work Policy', ...from2026 });
    future = await store('company-laptop-guidelines.pdf', { title: 'Laptop Guidelines', version: '1', valid_from: '2099-01-01' });
    lapsed = await store('expense-claims-policy.docx', {
      title: 'Expense Claims Policy',
      version: '1',
      valid_from: '2024-01-01',
      valid_to: '2024-12-31',
    });
    theirRemote = await store('remote-work-policy.docx', { title: 'Remote Work Policy', ...from2026 }, { tenant: OTHER_TENANT });
  });

  describe('what a search returns', () => {
    test('the five best chunks, best first, with the strategy, top_k and the id of the log entry', async (t) => {
      const res = await search({ question: LEAVE_QUESTION, document_ids: [leave.id, remote.id] });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      firstChunks = res.body.chunks;
      firstLogId = res.body.log_id;
      assert.deepEqual([firstChunks.length, res.body.top_k, res.body.strategy], [5, 5, 'structure']);
      assert.ok(Number.isInteger(firstLogId));
      assert.ok(bestFirst(firstChunks));
      t.diagnostic(`${res.ms} ms; scores ${firstChunks.map((chunk) => chunk.score).join(', ')}`);
    });

    test('the best chunk is the section that answers the question, and says which document and version it is from', () => {
      const [best] = firstChunks;
      assert.deepEqual(Object.keys(best), ['id', 'document_id', 'document_title', 'document_version', 'chunk_index', 'score', 'content']);
      assert.deepEqual([best.document_id, best.document_title, best.document_version], [leave.id, 'Annual Leave Policy', 2]);
      assert.ok(best.content.includes('14 days'), best.content);
      assert.equal(typeof best.score, 'number');
    });

    test('a question in other words finds the right policy: "work from home" for "remote work"', async () => {
      const res = await search({ question: HOME_QUESTION, document_ids: [leave.id, remote.id], top_k: 3 });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      homeChunks = res.body.chunks;
      assert.equal(homeChunks.length, 3);
      assert.equal(homeChunks[0].document_id, remote.id);
      // Found by meaning, not by shared words: the chunk never says "work from home".
      assert.doesNotMatch(homeChunks[0].content, /work from home/i);
    });

    test('the same question again gives the same chunks and scores', async () => {
      const res = await search({ question: HOME_QUESTION, document_ids: [remote.id, leave.id], top_k: 3 });
      assert.deepEqual(res.body.chunks, homeChunks);
    });

    test('the ids and scores equal cosine similarity worked out outside the database', async (t) => {
      const [question] = await embed([QUESTION_PREFIX + HOME_QUESTION]);
      const stored = await sql<{ id: number; vector: string }>(
        "SELECT id, embedding::text AS vector FROM chunks WHERE strategy = 'structure' AND document_id = ANY ($1::int[])",
        [[leave.id, remote.id]],
      );
      const byHand = stored
        .map((row) => ({ id: row.id, score: cosine(question, JSON.parse(row.vector)) }))
        .sort((a, b) => b.score - a.score)
        .slice(0, 3);
      assert.deepEqual(
        byHand.map((hit) => hit.id),
        homeChunks.map((chunk) => chunk.id),
      );
      byHand.forEach((hit, i) => {
        assert.ok(Math.abs(hit.score - homeChunks[i].score) < 0.0005, `chunk ${hit.id}: ${hit.score} by hand, ${homeChunks[i].score} from the API`);
      });

      // For the record: what the question prefix is worth.
      const [plainQuestion] = await embed([HOME_QUESTION]);
      const best = stored.find((row) => row.id === homeChunks[0].id);
      assert.ok(best);
      const withoutPrefix = cosine(plainQuestion, JSON.parse(best.vector)).toFixed(4);
      t.diagnostic(`the best chunk scores ${homeChunks[0].score}; without the question prefix it would score ${withoutPrefix}`);
    });
  });

  describe('only what may be used is searched', () => {
    test('only the selected document: a question about leave, with the remote work policy selected, gets its 7 chunks only', async () => {
      const res = await search({ question: LEAVE_QUESTION, document_ids: [remote.id], top_k: 20 });
      const chunks: FoundChunkJson[] = res.body.chunks;
      assert.deepEqual([res.status, chunks.length], [200, 7]);
      assert.ok(chunks.every((chunk) => chunk.document_id === remote.id));
    });

    test('an expired and the current version both selected: only the current version is used', async () => {
      const res = await search({ question: LEAVE_QUESTION, document_ids: [leaveOld.id, leave.id], top_k: 20 });
      const chunks: FoundChunkJson[] = res.body.chunks;
      assert.deepEqual([res.status, chunks.length], [200, 8]);
      assert.ok(chunks.every((chunk) => chunk.document_id === leave.id && chunk.document_version === 2));
    });

    const nothingFound: [what: string, question: string, ids: () => number[], tenant?: string][] = [
      ['only an expired version selected', LEAVE_QUESTION, () => [leaveOld.id]],
      ['a document that starts in the future', 'When are laptops replaced?', () => [future.id]],
      ['a document whose validity has ended', 'What is the daily limit for meals?', () => [lapsed.id]],
      ["another tenant selecting this tenant's documents", HOME_QUESTION, () => [leave.id, remote.id, leaveOld.id], OTHER_TENANT],
      ["this tenant selecting the other tenant's document", HOME_QUESTION, () => [theirRemote.id]],
      ['an id that does not exist', HOME_QUESTION, () => [999999]],
    ];
    for (const [what, question, ids, tenant] of nothingFound) {
      test(`${what}: no chunks, and still 200`, async () => {
        const res = await search({ question, document_ids: ids() }, { tenant });
        assert.deepEqual([res.status, res.body.chunks], [200, []]);
      });
    }

    test('the other tenant searching its own document gets its own chunks only', async () => {
      const res = await search({ question: HOME_QUESTION, document_ids: [theirRemote.id, remote.id] }, { tenant: OTHER_TENANT });
      const chunks: FoundChunkJson[] = res.body.chunks;
      assert.deepEqual([res.status, chunks.length], [200, 5]);
      assert.ok(chunks.every((chunk) => chunk.document_id === theirRemote.id));
    });
  });

  describe('top_k and strategy', () => {
    test('top_k 1 gives one chunk', async () => {
      const res = await search({ question: HOME_QUESTION, document_ids: [leave.id, remote.id], top_k: 1 });
      assert.deepEqual([res.status, res.body.chunks.length, res.body.top_k], [200, 1, 1]);
    });

    test('top_k 20 with 15 chunks to choose from gives all 15', async () => {
      const res = await search({ question: HOME_QUESTION, document_ids: [leave.id, remote.id], top_k: 20 });
      assert.deepEqual([res.status, res.body.chunks.length], [200, 15]);
    });

    test('strategy "structure" searches the structure-based chunks', async () => {
      const res = await search({ question: HOME_QUESTION, document_ids: [leave.id, remote.id], strategy: 'structure' });
      const chunks: FoundChunkJson[] = res.body.chunks;
      assert.deepEqual([res.status, res.body.strategy, chunks.length], [200, 'structure', 5]);
      const strategies = await sql('SELECT DISTINCT strategy FROM chunks WHERE id = ANY ($1::int[])', [chunks.map((chunk) => chunk.id)]);
      assert.deepEqual(strategies, [{ strategy: 'structure' }]);
    });
  });

  describe('unusual questions', () => {
    test('a question full of SQL is only text: it is answered, and the chunks table is intact', async () => {
      const countChunks = async () => (await sql<{ n: number }>('SELECT count(*)::int AS n FROM chunks'))[0].n;
      const chunksBefore = await countChunks();
      const res = await search({ question: 'Robert\'); DROP TABLE chunks; -- " OR 1=1', document_ids: [leave.id, remote.id], top_k: 2 });
      assert.deepEqual([res.status, res.body.chunks.length], [200, 2]);
      assert.ok(chunksBefore > 0);
      assert.equal(await countChunks(), chunksBefore);
    });

    test('a question in Vietnamese about working from home still finds the remote work policy', async (t) => {
      const res = await search({ question: 'Tôi có được làm việc tại nhà không?', document_ids: [leave.id, remote.id], top_k: 3 });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.chunks[0].document_id, remote.id);
      t.diagnostic(`best score ${res.body.chunks[0].score}`);
    });

    test('a question of almost 1000 characters is accepted', async () => {
      const question = 'Can I work from home? '.repeat(45).trim();
      const res = await search({ question, document_ids: [leave.id, remote.id], top_k: 1 });
      assert.deepEqual([res.status, res.body.chunks.length], [200, 1]);
    });

    test('extra white space in the question changes nothing', async () => {
      const res = await search({ question: '  Can I work\tfrom\n home?  ', document_ids: [leave.id, remote.id], top_k: 3 });
      assert.deepEqual(res.body.chunks, homeChunks);
    });

    test('strategy null means the default, which is "semantic"', async () => {
      const res = await search({ question: HOME_QUESTION, document_ids: [leave.id, remote.id], top_k: 3, strategy: null });
      assert.deepEqual([res.status, res.body.strategy, res.body.chunks.length], [200, 'semantic', 3]);
    });

    test('a Content-Type with a charset is still JSON', async () => {
      const res = await post({
        raw: JSON.stringify({ question: HOME_QUESTION, document_ids: [remote.id] }),
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.ok(res.body.chunks.length > 0);
    });
  });

  describe('requests that are refused', () => {
    let logsBefore: number;
    before(async () => {
      logsBefore = await countLogs();
    });

    const asked = { question: HOME_QUESTION };
    const refused: { what: string; send: () => Promise<ApiResponse>; status: number; code: string; fields?: string[] }[] = [
      {
        what: 'no X-Tenant-Id header',
        send: () => search({ ...asked, document_ids: [remote.id] }, { tenant: null }),
        status: 400,
        code: 'tenant_required',
      },
      {
        what: 'neither question nor documents: both are listed',
        send: () => search({}),
        status: 400,
        code: 'invalid_request',
        fields: ['question', 'document_ids'],
      },
      {
        what: 'a question of spaces only',
        send: () => search({ question: '   ', document_ids: [remote.id] }),
        status: 400,
        code: 'invalid_request',
        fields: ['question'],
      },
      {
        what: 'no document selected',
        send: () => search({ ...asked, document_ids: [] }),
        status: 400,
        code: 'invalid_request',
        fields: ['document_ids'],
      },
      {
        what: 'document ids that are not numbers',
        send: () => search({ ...asked, document_ids: ['1', 2] }),
        status: 400,
        code: 'invalid_request',
        fields: ['document_ids'],
      },
      {
        what: 'a document id too large for the database: refused as input, not as a database error',
        send: () => search({ ...asked, document_ids: [2147483648] }),
        status: 400,
        code: 'invalid_request',
        fields: ['document_ids'],
      },
      {
        what: 'top_k 0',
        send: () => search({ ...asked, document_ids: [remote.id], top_k: 0 }),
        status: 400,
        code: 'invalid_request',
        fields: ['top_k'],
      },
      {
        what: 'top_k 21',
        send: () => search({ ...asked, document_ids: [remote.id], top_k: 21 }),
        status: 400,
        code: 'invalid_request',
        fields: ['top_k'],
      },
      {
        what: 'a strategy that does not exist',
        send: () => search({ ...asked, document_ids: [remote.id], strategy: 'random' }),
        status: 400,
        code: 'invalid_request',
        fields: ['strategy'],
      },
      {
        what: 'a question longer than 1000 characters',
        send: () => search({ question: 'x'.repeat(1001), document_ids: [remote.id] }),
        status: 400,
        code: 'invalid_request',
        fields: ['question'],
      },
      {
        what: 'a JSON list instead of an object',
        send: () => post({ json: [1, 2] }),
        status: 400,
        code: 'invalid_request',
        fields: ['question', 'document_ids'],
      },
      {
        what: 'an empty body declared as JSON',
        send: () => post({ raw: '', headers: { 'Content-Type': 'application/json' } }),
        status: 400,
        code: 'invalid_request',
        fields: ['question', 'document_ids'],
      },
      {
        what: 'JSON that is cut off',
        send: () => post({ raw: '{"question": "Can I', headers: { 'Content-Type': 'application/json' } }),
        status: 400,
        code: 'invalid_json',
      },
      {
        what: 'the body sent as a form instead of JSON',
        send: () =>
          post({ raw: 'question=Can+I+work+from+home&document_ids=3', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }),
        status: 415,
        code: 'json_required',
      },
      { what: 'no body at all', send: () => post({}), status: 415, code: 'json_required' },
      { what: 'GET instead of POST', send: () => api('GET', '/api/search'), status: 404, code: 'not_found' },
    ];
    for (const { what, send, status, code, fields } of refused) {
      test(`refused: ${what}`, async () => {
        assertError(await send(), status, code, fields);
      });
    }

    test('refused requests are not logged', async () => {
      assert.equal(await countLogs(), logsBefore);
    });
  });

  describe('the query log', () => {
    test('the first search was logged: tenant, question, selected documents, strategy and top_k', async () => {
      const [log] = await sql('SELECT * FROM query_logs WHERE id = $1', [firstLogId]);
      const { tenant_id, endpoint, question, document_ids, strategy, top_k, status, answer, cited_chunk_ids } = log;
      assert.deepEqual(
        { tenant_id, endpoint, question, document_ids, strategy, top_k, status, answer, cited_chunk_ids },
        {
          tenant_id: TENANT,
          endpoint: 'search',
          question: LEAVE_QUESTION,
          document_ids: [leave.id, remote.id],
          strategy: 'structure',
          top_k: 5,
          // Filled in only for questions that are answered, by /api/ask.
          status: null,
          answer: null,
          cited_chunk_ids: null,
        },
      );
    });

    test('the log holds the retrieved chunk ids and their scores, in the order of the response', async () => {
      const [log] = await sql<{ retrieved_chunk_ids: number[]; scores: number[] }>(
        'SELECT retrieved_chunk_ids, scores FROM query_logs WHERE id = $1',
        [firstLogId],
      );
      assert.deepEqual(
        log.retrieved_chunk_ids,
        firstChunks.map((chunk) => chunk.id),
      );
      log.scores.forEach((score, i) => {
        assert.ok(Math.abs(score - firstChunks[i].score) < 0.0001, `${score} logged, ${firstChunks[i].score} returned`);
      });
    });

    test('a search that found nothing is logged too, with empty lists', async () => {
      const [log] = await sql(
        'SELECT retrieved_chunk_ids, scores FROM query_logs WHERE tenant_id = $1 AND document_ids = $2::int[] ORDER BY id DESC LIMIT 1',
        [TENANT, [999999]],
      );
      assert.deepEqual(log, { retrieved_chunk_ids: [], scores: [] });
    });

    test('one log entry for each answered search, under the tenant that asked', async () => {
      const rows = await sql<{ tenant_id: string; n: number }>('SELECT tenant_id, count(*)::int AS n FROM query_logs GROUP BY tenant_id');
      assert.deepEqual(Object.fromEntries(rows.map((row) => [row.tenant_id, row.n])), answered);
    });

    test('deleting a document keeps the log entries that mention it', async () => {
      const logs = await countLogs();
      assert.equal((await api('DELETE', `/api/documents/${remote.id}`)).status, 204);
      const [mentions] = await sql('SELECT count(*)::int AS n FROM query_logs WHERE $1 = ANY (document_ids)', [remote.id]);
      assert.ok(mentions.n > 0);
      assert.equal(await countLogs(), logs);
    });

    test('after the delete, a search no longer returns its chunks', async () => {
      const res = await search({ question: HOME_QUESTION, document_ids: [leave.id, remote.id], top_k: 20 });
      const chunks: FoundChunkJson[] = res.body.chunks;
      assert.deepEqual([res.status, chunks.length], [200, 8]);
      assert.ok(chunks.every((chunk) => chunk.document_id === leave.id));
    });
  });
}
