// POST /api/ask: an answer from the selected documents with its sources, "not enough
// information" instead of a guess, how the chat model's reply is checked, what is logged.
//
// Some checks let the real chat model answer: they show that the whole chain works.
// The others put a written reply in its place (see OllamaStandIn.replyToChat), to see
// what the API does with replies the real model seldom gives, such as a citation of a
// chunk that it never got.
import assert from 'node:assert/strict';
import { afterEach, before, describe, test } from 'node:test';
import {
  type ApiResponse,
  type DocumentJson,
  type Environment,
  type FoundChunkJson,
  OTHER_TENANT,
  type RequestOptions,
  SETTINGS,
  TENANT,
} from './environment.js';
import { assertError } from './helpers.js';

type CitationJson = {
  chunk_id: number;
  document_id: number;
  document_title: string;
  document_version: number;
  chunk_index: number;
};

const LEAVE_QUESTION = 'How many vacation days do I get each year?';
const SICK_LEAVE_QUESTION = 'How many days of sick leave do I get?';
const FAR_OFF_QUESTION = 'What is the capital of France?';

/** A reply as the chat model writes it. Without arguments: an answer that cites the first chunk. */
const reply = (fields: Record<string, unknown> = {}) =>
  JSON.stringify({ answer: 'Employees get 14 days.', answerable: true, citations: [1], ...fields });
/** A chunk as the chat model is shown it, as number `position` in the list. */
const excerpt = (chunk: FoundChunkJson, position: number) => `[${position}] ${chunk.document_title}\n${chunk.content}`;

export function askChecks({ api, store, sql, reset, ollama, app }: Environment) {
  let leaveOld: DocumentJson; // version 1 of the leave policy: expired
  let leave: DocumentJson; // version 2: the one in effect
  let remote: DocumentJson;
  let theirRemote: DocumentJson; // the other tenant's
  let all: number[]; // this tenant's four policies in effect

  // Answers that later checks come back to.
  let answered: ApiResponse; // by the real chat model
  let noAnswer: ApiResponse; // "not enough information", decided by the chat model
  let lowScore: ApiResponse; // the same, decided by the scores

  // Questions answered with 200, per tenant. Each must be in the log exactly once.
  const handled: Record<string, number> = { [TENANT]: 0, [OTHER_TENANT]: 0 };
  async function ask(body: Record<string, unknown>, options: RequestOptions = {}): Promise<ApiResponse> {
    const res = await api('POST', '/api/ask', { ...options, json: body });
    if (res.status === 200) handled[options.tenant ?? TENANT] += 1;
    return res;
  }
  const countLogs = async () => (await sql<{ n: number }>('SELECT count(*)::int AS n FROM query_logs'))[0].n;
  const chunkIds = (res: ApiResponse) => (res.body.chunks as FoundChunkJson[]).map((chunk) => chunk.id);
  const citedIds = (res: ApiResponse) => (res.body.citations as CitationJson[]).map((citation) => citation.chunk_id);
  /** status, reason, answer and citations of a response, to compare in one go. */
  const outcome = (res: ApiResponse) => [res.status, res.body.status, res.body.reason, res.body.answer, res.body.citations];

  before(async () => {
    await reset();
    const from2026 = { version: '1', valid_from: '2026-01-01' };
    leaveOld = await store('annual-leave-policy.pdf', { title: 'Annual Leave Policy', version: '1', valid_from: '2025-01-01' });
    leave = await store('annual-leave-policy.pdf', { title: 'Annual Leave Policy', version: '2', valid_from: '2026-01-01' });
    remote = await store('remote-work-policy.docx', { title: 'Remote Work Policy', ...from2026 });
    const expenses = await store('expense-claims-policy.docx', { title: 'Expense Claims Policy', ...from2026 });
    const laptops = await store('company-laptop-guidelines.pdf', { title: 'Company Laptop Guidelines', ...from2026 });
    theirRemote = await store('remote-work-policy.docx', { title: 'Remote Work Policy', ...from2026 }, { tenant: OTHER_TENANT });
    all = [leave.id, remote.id, expenses.id, laptops.id];
  });
  afterEach(() => {
    ollama.restore();
    app.config.askContextChars = SETTINGS.askContextChars;
  });

  describe('an answer from the documents', () => {
    test('a question in other words is answered: the answer, its sources and the retrieved chunks come back', async (t) => {
      const res = await ask({ question: LEAVE_QUESTION, document_ids: all });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      answered = res;

      assert.deepEqual(Object.keys(res.body), [
        'status',
        'reason',
        'answer',
        'citations',
        'chunks',
        'chunks_in_prompt',
        'strategy',
        'top_k',
        'min_score',
        'log_id',
      ]);
      assert.deepEqual([res.body.status, res.body.reason], ['answered', null], JSON.stringify(res.body));
      assert.match(res.body.answer, /\b14\b/);
      const { chunks, chunks_in_prompt, strategy, top_k, min_score } = res.body;
      assert.deepEqual([chunks.length, chunks_in_prompt, strategy, top_k, min_score], [5, 5, 'semantic', 5, 0.35]);
      assert.ok(Number.isInteger(res.body.log_id));
      t.diagnostic(`${res.ms} ms, the first answer of the chat model: "${res.body.answer}"`);
    });

    test('every citation is one of the retrieved chunks, names its document and version, and the cited text holds the answer', () => {
      const chunks: FoundChunkJson[] = answered.body.chunks;
      const citations: CitationJson[] = answered.body.citations;
      assert.ok(citations.length >= 1);

      const cited = citations.map((citation) => {
        const chunk = chunks.find((retrieved) => retrieved.id === citation.chunk_id);
        assert.ok(chunk, `chunk ${citation.chunk_id} is cited but was not retrieved`);
        assert.deepEqual(citation, {
          chunk_id: chunk.id,
          document_id: chunk.document_id,
          document_title: chunk.document_title,
          document_version: chunk.document_version,
          chunk_index: chunk.chunk_index,
        });
        return chunk;
      });
      assert.ok(citations.every((citation) => citation.document_id === leave.id && citation.document_version === 2));
      assert.ok(
        cited.some((chunk) => chunk.content.includes('14 days')),
        cited.map((chunk) => chunk.content).join('\n---\n'),
      );
    });

    test('the retrieved chunks are the ones /api/search gives for the same question', async () => {
      const res = await api('POST', '/api/search', { json: { question: LEAVE_QUESTION, document_ids: all } });
      assert.deepEqual(answered.body.chunks, res.body.chunks);
    });

    test('a question in Vietnamese is answered in Vietnamese', async (t) => {
      const res = await ask({ question: 'Tôi được nghỉ phép bao nhiêu ngày mỗi năm?', document_ids: all });
      assert.deepEqual([res.status, res.body.status], [200, 'answered'], JSON.stringify(res.body));
      assert.match(res.body.answer, /14/);
      assert.match(res.body.answer, /ngày/); // "days"
      assert.ok(citedIds(res).length >= 1);
      t.diagnostic(`"${res.body.answer}"`);
    });

    test('an expired and the current version both selected: only the current version is retrieved and cited', async () => {
      const res = await ask({ question: LEAVE_QUESTION, document_ids: [leaveOld.id, leave.id] });
      assert.deepEqual([res.status, res.body.status], [200, 'answered'], JSON.stringify(res.body));
      const fromCurrent = (source: { document_id: number; document_version: number }) =>
        source.document_id === leave.id && source.document_version === 2;
      assert.ok((res.body.chunks as FoundChunkJson[]).every(fromCurrent));
      assert.ok((res.body.citations as CitationJson[]).every(fromCurrent));
    });

    test("the other tenant is answered from its own document, never from this tenant's", async () => {
      const res = await ask(
        { question: 'Are interns allowed to work from home?', document_ids: [theirRemote.id, remote.id, leave.id] },
        { tenant: OTHER_TENANT },
      );
      assert.deepEqual([res.status, res.body.status], [200, 'answered'], JSON.stringify(res.body));
      assert.ok((res.body.chunks as FoundChunkJson[]).every((chunk) => chunk.document_id === theirRemote.id));
      assert.ok((res.body.citations as CitationJson[]).every((citation) => citation.document_id === theirRemote.id));
    });
  });

  describe('not enough information, instead of a made-up answer', () => {
    test('a question about something else altogether: the scores are poor, and the chat model is not asked', async (t) => {
      const res = await ask({ question: FAR_OFF_QUESTION, document_ids: all });
      lowScore = res;
      assert.deepEqual(outcome(res), [200, 'not_enough_info', 'low_score', null, []], JSON.stringify(res.body));
      // The chunks are shown all the same: they are what the decision was made on.
      const chunks: FoundChunkJson[] = res.body.chunks;
      assert.deepEqual([chunks.length, res.body.chunks_in_prompt], [5, 0]);
      assert.ok(chunks[0].score < res.body.min_score);
      assert.equal(ollama.chatCalls().length, 0);
      t.diagnostic(`best score ${chunks[0].score}`);
    });

    test('a question the policies only come close to: the scores are good, the chat model reads the chunks and finds no answer', async (t) => {
      const res = await ask({ question: SICK_LEAVE_QUESTION, document_ids: all });
      noAnswer = res;
      assert.deepEqual(outcome(res), [200, 'not_enough_info', 'no_answer_in_chunks', null, []], JSON.stringify(res.body));
      // The scores alone would have let it through: the leave policy is close in meaning.
      const chunks: FoundChunkJson[] = res.body.chunks;
      assert.ok(chunks[0].score >= res.body.min_score);
      assert.equal(res.body.chunks_in_prompt, 5);
      assert.equal(ollama.chatCalls().length, 1);
      t.diagnostic(`best score ${chunks[0].score}, from "${chunks[0].document_title}"`);
    });

    test('only the remote work policy selected, a question about annual leave: no answer is made from the wrong document', async (t) => {
      const res = await ask({ question: LEAVE_QUESTION, document_ids: [remote.id] });
      assert.deepEqual([res.status, res.body.status, res.body.answer, res.body.citations], [200, 'not_enough_info', null, []], JSON.stringify(res.body));
      const chunks: FoundChunkJson[] = res.body.chunks;
      assert.ok(chunks.length > 0 && chunks.every((chunk) => chunk.document_id === remote.id));
      t.diagnostic(`reason ${res.body.reason}, best score ${chunks[0].score}`);
    });

    const nothingToUse: [what: string, ids: () => number[], tenant?: string][] = [
      ['only an expired version selected', () => [leaveOld.id]],
      ["another tenant selecting this tenant's documents", () => all, OTHER_TENANT],
      ["this tenant selecting the other tenant's document", () => [theirRemote.id]],
      ['an id that does not exist', () => [999999]],
    ];
    for (const [what, ids, tenant] of nothingToUse) {
      test(`${what}: nothing is retrieved, and the chat model is not asked`, async () => {
        const res = await ask({ question: LEAVE_QUESTION, document_ids: ids() }, { tenant });
        assert.deepEqual(outcome(res), [200, 'not_enough_info', 'nothing_retrieved', null, []], JSON.stringify(res.body));
        assert.deepEqual([res.body.chunks, res.body.chunks_in_prompt], [[], 0]);
        assert.equal(ollama.chatCalls().length, 0);
      });
    }
  });

  describe("the chat model's reply is checked", () => {
    test('what the chat model is sent: the retrieved chunks, numbered from the best, and the question', async () => {
      ollama.replyToChat(reply());
      const res = await ask({ question: LEAVE_QUESTION, document_ids: all, top_k: 3 });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const chunks: FoundChunkJson[] = res.body.chunks;
      assert.equal(chunks.length, 3);

      const calls = ollama.chatCalls();
      assert.equal(calls.length, 1);
      const [{ model, messages, format, think, options }] = calls;
      assert.deepEqual([model, think, options?.temperature, options?.num_ctx], [SETTINGS.chatModel, false, 0, SETTINGS.chatContextTokens]);
      assert.equal(typeof format, 'object'); // the shape the reply must have
      assert.deepEqual(
        messages.map((message) => message.role),
        ['system', 'user'],
      );
      const excerpts = chunks.map((chunk, i) => excerpt(chunk, i + 1)).join('\n\n');
      assert.equal(messages[1].content, `Excerpts:\n\n${excerpts}\n\nQuestion: ${LEAVE_QUESTION}`);
    });

    test('a citation of a chunk the model was not given is dropped; the others are kept, each once', async () => {
      ollama.replyToChat(reply({ citations: [2, 9, 2, 1, 0] }));
      const res = await ask({ question: LEAVE_QUESTION, document_ids: all });
      assert.deepEqual([res.status, res.body.status, res.body.answer], [200, 'answered', 'Employees get 14 days.'], JSON.stringify(res.body));
      const ids = chunkIds(res);
      assert.deepEqual(citedIds(res), [ids[1], ids[0]]);
    });

    test('an answer that cites no chunk it was given is not passed on', async () => {
      ollama.replyToChat(reply({ citations: [9] }));
      const res = await ask({ question: LEAVE_QUESTION, document_ids: all });
      assert.deepEqual(outcome(res), [200, 'not_enough_info', 'answer_not_cited', null, []], JSON.stringify(res.body));
      assert.equal(res.body.chunks_in_prompt, 5);
    });

    test('"not answerable" from the model is not enough information, whatever it wrote besides', async () => {
      ollama.replyToChat(reply({ answerable: false, answer: 'The policy does not say.', citations: [1] }));
      const res = await ask({ question: LEAVE_QUESTION, document_ids: all });
      assert.deepEqual(outcome(res), [200, 'not_enough_info', 'no_answer_in_chunks', null, []], JSON.stringify(res.body));
    });

    test('room for two chunks only: the model gets two, all five are returned, and a citation of the third is dropped', async () => {
      const found = await api('POST', '/api/search', { json: { question: LEAVE_QUESTION, document_ids: all } });
      const five: FoundChunkJson[] = found.body.chunks;
      assert.equal(five.length, 5);
      app.config.askContextChars = `${excerpt(five[0], 1)}\n\n${excerpt(five[1], 2)}`.length;

      ollama.replyToChat(reply({ citations: [3, 2] }));
      const res = await ask({ question: LEAVE_QUESTION, document_ids: all });
      assert.deepEqual([res.status, res.body.status, res.body.chunks_in_prompt], [200, 'answered', 2], JSON.stringify(res.body));
      assert.deepEqual(res.body.chunks, five);
      assert.deepEqual(citedIds(res), [five[1].id]);
      const sent = ollama.chatCalls()[0].messages[1].content;
      assert.ok(sent.includes(five[1].content) && !sent.includes(five[2].content), sent);
    });

    test('a reply that is not the JSON that was asked for: 502, and the question is not logged', async (t) => {
      const serverLog = t.mock.method(console, 'error', () => {}); // the app logs each failure of its own
      const logs = await countLogs();

      ollama.replyToChat('Employees get 14 days of annual leave.');
      assertError(await ask({ question: LEAVE_QUESTION, document_ids: all }), 502, 'chat_reply_invalid');
      // A reply that ran into the length limit: Ollama says so, and half an answer is no answer.
      ollama.replyToChat('{"answer": "Employees get 14', 'length');
      assertError(await ask({ question: LEAVE_QUESTION, document_ids: all }), 502, 'chat_reply_invalid');

      assert.equal(await countLogs(), logs);
      assert.equal(serverLog.mock.callCount(), 2);
    });
  });

  describe('requests that are refused', () => {
    let logsBefore: number;
    before(async () => {
      logsBefore = await countLogs();
    });

    const question = { question: LEAVE_QUESTION };
    const json = { 'Content-Type': 'application/json' };
    const refused: { what: string; send: () => Promise<ApiResponse>; status: number; code: string; fields?: string[] }[] = [
      {
        what: 'no X-Tenant-Id header',
        send: () => ask({ ...question, document_ids: all }, { tenant: null }),
        status: 400,
        code: 'tenant_required',
      },
      {
        what: 'neither question nor documents: both are listed',
        send: () => ask({}),
        status: 400,
        code: 'invalid_request',
        fields: ['question', 'document_ids'],
      },
      {
        what: 'no document selected',
        send: () => ask({ ...question, document_ids: [] }),
        status: 400,
        code: 'invalid_request',
        fields: ['document_ids'],
      },
      {
        what: 'top_k 21',
        send: () => ask({ ...question, document_ids: all, top_k: 21 }),
        status: 400,
        code: 'invalid_request',
        fields: ['top_k'],
      },
      {
        what: 'a strategy that does not exist',
        send: () => ask({ ...question, document_ids: all, strategy: 'random' }),
        status: 400,
        code: 'invalid_request',
        fields: ['strategy'],
      },
      {
        what: 'JSON that is cut off',
        send: () => api('POST', '/api/ask', { raw: '{"question": "How many', headers: json }),
        status: 400,
        code: 'invalid_json',
      },
      {
        what: 'the body sent as a form instead of JSON',
        send: () =>
          api('POST', '/api/ask', { raw: 'question=How+many+days&document_ids=1', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }),
        status: 415,
        code: 'json_required',
      },
      { what: 'GET instead of POST', send: () => api('GET', '/api/ask'), status: 404, code: 'not_found' },
    ];
    for (const { what, send, status, code, fields } of refused) {
      test(`refused: ${what}`, async () => {
        assertError(await send(), status, code, fields);
        assert.equal(ollama.chatCalls().length, 0);
      });
    }

    test('refused requests are not logged', async () => {
      assert.equal(await countLogs(), logsBefore);
    });
  });

  describe('the query log', () => {
    type LogRow = {
      tenant_id: string;
      endpoint: string;
      question: string;
      document_ids: number[];
      strategy: string;
      top_k: number;
      retrieved_chunk_ids: number[];
      scores: number[];
      status: string | null;
      answer: string | null;
      cited_chunk_ids: number[] | null;
    };
    const logOf = async (res: ApiResponse) => (await sql<LogRow>('SELECT * FROM query_logs WHERE id = $1', [res.body.log_id]))[0];

    test('an answered question is logged with its answer, the chunks it cites and the chunks that were retrieved', async () => {
      const log = await logOf(answered);
      const { tenant_id, endpoint, question, document_ids, strategy, top_k, status, answer, cited_chunk_ids, retrieved_chunk_ids } = log;
      assert.deepEqual(
        { tenant_id, endpoint, question, document_ids, strategy, top_k, status, answer, cited_chunk_ids, retrieved_chunk_ids },
        {
          tenant_id: TENANT,
          endpoint: 'ask',
          question: LEAVE_QUESTION,
          document_ids: all,
          strategy: 'semantic',
          top_k: 5,
          status: 'answered',
          answer: answered.body.answer,
          cited_chunk_ids: citedIds(answered),
          retrieved_chunk_ids: chunkIds(answered),
        },
      );
      const chunks: FoundChunkJson[] = answered.body.chunks;
      log.scores.forEach((score, i) => {
        assert.ok(Math.abs(score - chunks[i].score) < 0.0001, `${score} logged, ${chunks[i].score} returned`);
      });
    });

    test('"not enough information" is logged as such, with no answer and no citations, whoever decided it', async () => {
      for (const res of [noAnswer, lowScore]) {
        const { endpoint, status, answer, cited_chunk_ids, retrieved_chunk_ids } = await logOf(res);
        assert.deepEqual(
          { endpoint, status, answer, cited_chunk_ids, retrieved_chunk_ids },
          { endpoint: 'ask', status: 'not_enough_info', answer: null, cited_chunk_ids: [], retrieved_chunk_ids: chunkIds(res) },
        );
      }
    });

    test('a question for which nothing was retrieved is logged too, with empty lists', async () => {
      const [log] = await sql<LogRow>(
        "SELECT * FROM query_logs WHERE endpoint = 'ask' AND tenant_id = $1 AND document_ids = $2::int[] ORDER BY id DESC LIMIT 1",
        [TENANT, [999999]],
      );
      const { status, answer, retrieved_chunk_ids, scores, cited_chunk_ids } = log;
      assert.deepEqual(
        { status, answer, retrieved_chunk_ids, scores, cited_chunk_ids },
        { status: 'not_enough_info', answer: null, retrieved_chunk_ids: [], scores: [], cited_chunk_ids: [] },
      );
    });

    test('one log entry for each question that got a 200, under the tenant that asked', async () => {
      const rows = await sql<{ tenant_id: string; n: number }>(
        "SELECT tenant_id, count(*)::int AS n FROM query_logs WHERE endpoint = 'ask' GROUP BY tenant_id",
      );
      assert.deepEqual(Object.fromEntries(rows.map((row) => [row.tenant_id, row.n])), handled);
    });
  });
}
