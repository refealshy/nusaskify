// When something the API depends on fails: the caller is told what is wrong, and
// nothing is stored half-way.
import assert from 'node:assert/strict';
import { afterEach, before, test, type TestContext } from 'node:test';
import { type DocumentJson, type Environment, SETTINGS, TENANT } from './environment.js';
import { assertError } from './helpers.js';

export function failureChecks({ api, upload, store, sql, reset, fixture, ollama, app }: Environment) {
  const sickLeave = { title: 'Sick Leave Policy', version: '1', valid_from: '2026-01-01' };
  let pdf: Buffer;
  let leave: DocumentJson; // the one document that is stored, and must stay as it is
  let stored: { documents: number; chunks: number; logs: number };

  const count = async () =>
    (
      await sql<typeof stored>(
        `SELECT (SELECT count(*)::int FROM documents) AS documents,
                (SELECT count(*)::int FROM chunks) AS chunks,
                (SELECT count(*)::int FROM query_logs) AS logs`,
      )
    )[0];
  const uploadSickLeave = () => upload(sickLeave, { name: 'sick-leave-policy.pdf', content: pdf });
  // The app writes every failure of its own (status 500 and up) to its log. Here that
  // is expected, so it is counted instead of printed.
  const serverLog = (t: TestContext) => t.mock.method(console, 'error', () => {});

  before(async () => {
    await reset();
    pdf = await fixture('annual-leave-policy.pdf');
    leave = await store('annual-leave-policy.pdf', { title: 'Annual Leave Policy', version: '1', valid_from: '2026-01-01' });
    stored = await count();
  });
  afterEach(() => {
    ollama.restore();
    app.config.embeddingModel = SETTINGS.embeddingModel;
    app.config.chatModel = SETTINGS.chatModel;
  });
  const askAboutLeave = () =>
    api('POST', '/api/ask', { json: { question: 'How many days of annual leave do employees get?', document_ids: [leave.id] } });

  test('the embedding model is not pulled: an upload gets 503 that names the model, and the failure is logged', async (t) => {
    const log = serverLog(t);
    app.config.embeddingModel = 'no-such-model';
    const res = await uploadSickLeave();
    assertError(res, 503, 'embedding_unavailable');
    assert.match(res.body.error.message, /"no-such-model"/);
    assert.equal(log.mock.callCount(), 1);
  });

  test('the embedding model is not pulled: the health check says which model is missing', async () => {
    app.config.embeddingModel = 'no-such-model';
    const res = await api('GET', '/api/health', { tenant: null });
    assert.equal(res.status, 503);
    assert.deepEqual([res.body.ok, res.body.database.ok, res.body.ollama.ok, res.body.ollama.missing], [false, true, false, ['no-such-model']]);
  });

  test('Ollama is not running: an upload gets 503', async (t) => {
    serverLog(t);
    ollama.cutOff();
    assertError(await uploadSickLeave(), 503, 'embedding_unavailable');
  });

  test('Ollama is not running: a search gets 503 and is not logged as a query', async (t) => {
    serverLog(t);
    ollama.cutOff();
    const res = await api('POST', '/api/search', { json: { question: 'How many days of leave do I get?', document_ids: [leave.id] } });
    assertError(res, 503, 'embedding_unavailable');
    assert.equal((await count()).logs, stored.logs);
  });

  test('Ollama is not running: the health check says so, and the database is still reported as ready', async () => {
    ollama.cutOff();
    const res = await api('GET', '/api/health', { tenant: null });
    assert.equal(res.status, 503);
    assert.deepEqual([res.body.ok, res.body.database.ok, res.body.ollama.ok], [false, true, false]);
    assert.equal(typeof res.body.ollama.error, 'string');
  });

  test('the model stops in the middle of an upload, after two embedding calls: 503', async (t) => {
    serverLog(t);
    ollama.failEmbeddingsAfter(2);
    assertError(await uploadSickLeave(), 503, 'embedding_unavailable');
  });

  test('the chat model is not pulled: a question gets 503 that names the model', async (t) => {
    const log = serverLog(t);
    app.config.chatModel = 'no-such-model';
    const res = await askAboutLeave();
    assertError(res, 503, 'chat_unavailable');
    assert.match(res.body.error.message, /"no-such-model"/);
    assert.equal(log.mock.callCount(), 1);
  });

  test('the chat model is not pulled: the health check says which model is missing', async () => {
    app.config.chatModel = 'no-such-model';
    const res = await api('GET', '/api/health', { tenant: null });
    assert.equal(res.status, 503);
    assert.deepEqual(res.body.ollama.missing, ['no-such-model']);
  });

  test('the chat model stops while it writes the answer: a question gets 503', async (t) => {
    serverLog(t);
    ollama.failChat();
    assertError(await askAboutLeave(), 503, 'chat_unavailable');
    assert.equal(ollama.chatCalls().length, 1); // retrieval worked, and the model was asked
  });

  test('Ollama is not running: a question gets 503 at its first step, the embedding of the question', async (t) => {
    serverLog(t);
    ollama.cutOff();
    assertError(await askAboutLeave(), 503, 'embedding_unavailable');
  });

  test('none of the failed requests left anything in the database, the query log included', async () => {
    assert.deepEqual(await count(), stored);
  });

  test('the database closes the connections the API holds: the API stays up and serves the next request', async (t) => {
    const log = serverLog(t);
    // After this request the API keeps its connection open, waiting for the next query.
    assert.equal((await api('GET', '/api/documents')).status, 200);

    // What a restart of the database does to every connection but the one of this check.
    const [{ closed }] = await sql<{ closed: number }>(
      `SELECT count(*)::int AS closed
       FROM (SELECT pg_terminate_backend(pid) FROM pg_stat_activity
             WHERE datname = current_database() AND pid <> pg_backend_pid()) AS terminated`,
    );
    assert.ok(closed >= 1, 'the API held no connection');
    await new Promise((resolve) => setTimeout(resolve, 300)); // until the API has noticed

    assert.ok(log.mock.callCount() >= 1, 'the lost connection was not reported');
    const res = await api('GET', '/api/documents');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.documents.length, stored.documents);
  });

  test('a failure while the chunks are written undoes the whole upload: the version in effect stays in effect', async () => {
    const versionInEffect = () =>
      sql("SELECT id, version FROM documents WHERE tenant_id = $1 AND doc_key = 'annual-leave-policy' AND status = 'active'", [TENANT]);
    assert.deepEqual(await versionInEffect(), [{ id: leave.id, version: 1 }]);

    // By the time the database refuses the chunk (a vector of 3 numbers, where 1024 are
    // wanted), version 1 has been marked expired and the row of version 2 is written.
    await assert.rejects(
      app.saveDocument(
        {
          tenantId: TENANT,
          docKey: 'annual-leave-policy',
          title: 'Annual Leave Policy',
          version: 2,
          validFrom: '2026-06-01',
          validTo: null,
          fileName: 'annual-leave-policy-v2.pdf',
          fileType: 'pdf',
        },
        [{ strategy: 'structure', chunks: [{ content: 'a chunk', embedding: [0.1, 0.2, 0.3] }] }],
      ),
      /expected 1024 dimensions/,
    );
    assert.deepEqual(await versionInEffect(), [{ id: leave.id, version: 1 }]);
    assert.deepEqual(await count(), stored);
  });

  test('once Ollama answers again, the same upload is stored', async () => {
    const res = await uploadSickLeave();
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal((await count()).documents, stored.documents + 1);
  });
}
