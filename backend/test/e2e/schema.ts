// The tables themselves: what the database refuses even if the application has a bug.
// These checks write rows with SQL, past the API.
import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import type { Environment } from './environment.js';

// The error codes Postgres gives (SQLSTATE).
const UNIQUE = '23505';
const NOT_NULL = '23502';
const CHECK = '23514';
const FOREIGN_KEY = '23503';
const BAD_DATA = '22000';

export function schemaChecks({ sql, reset }: Environment) {
  // A vector of the size the chunks table wants, written the way pgvector reads it.
  const vector = `[${Array.from({ length: 1024 }, () => 0.1).join(',')}]`;
  const newDocument = 'INSERT INTO documents (tenant_id, doc_key, title, version, valid_from, valid_to, status, file_name, file_type)';
  const newLog =
    'INSERT INTO query_logs (tenant_id, endpoint, question, document_ids, strategy, top_k, retrieved_chunk_ids, scores, status, answer, cited_chunk_ids)';
  const travelPolicy = "(SELECT id FROM documents WHERE doc_key = 'travel-expense')";

  before(async () => {
    await reset();
    // Two versions of one policy (the older one expired) and one more policy, with three
    // chunks per strategy each.
    await sql(
      `${newDocument} VALUES
         ('nus-hr', 'annual-leave',   'Annual Leave Policy',   1, '2024-01-01', '2025-12-31', 'expired', 'annual-leave-v1.pdf', 'pdf'),
         ('nus-hr', 'annual-leave',   'Annual Leave Policy',   2, '2026-01-01', NULL,         'active',  'annual-leave-v2.pdf', 'pdf'),
         ('nus-hr', 'travel-expense', 'Travel Expense Policy', 1, '2025-06-01', NULL,         'active',  'travel-expense.docx', 'docx')`,
    );
    await sql(
      `INSERT INTO chunks (document_id, strategy, chunk_index, content, embedding)
       SELECT d.id, s.strategy, i, 'chunk ' || i, $1::vector
       FROM documents d
       CROSS JOIN (VALUES ('structure'), ('semantic')) AS s(strategy)
       CROSS JOIN generate_series(0, 2) AS i`,
      [vector],
    );
  });

  const refused: [what: string, code: string, statement: string, params?: unknown[]][] = [
    [
      'the same version of a policy twice',
      UNIQUE,
      `${newDocument} VALUES ('nus-hr', 'annual-leave', 'Annual Leave Policy', 2, '2026-01-01', NULL, 'expired', 'x.pdf', 'pdf')`,
    ],
    [
      'a second active version of the same policy',
      UNIQUE,
      `${newDocument} VALUES ('nus-hr', 'annual-leave', 'Annual Leave Policy', 3, '2027-01-01', NULL, 'active', 'x.pdf', 'pdf')`,
    ],
    ['a document without a tenant', NOT_NULL, `${newDocument} VALUES (NULL, 'k', 't', 1, '2026-01-01', NULL, 'active', 'x.pdf', 'pdf')`],
    ['a document with an empty tenant', CHECK, `${newDocument} VALUES ('', 'k', 't', 1, '2026-01-01', NULL, 'active', 'x.pdf', 'pdf')`],
    ['a document without a start date', NOT_NULL, `${newDocument} VALUES ('nus-hr', 'k', 't', 1, NULL, NULL, 'active', 'x.pdf', 'pdf')`],
    [
      'an end date before the start date',
      CHECK,
      `${newDocument} VALUES ('nus-hr', 'k', 't', 1, '2026-01-01', '2025-01-01', 'active', 'x.pdf', 'pdf')`,
    ],
    [
      'a file type other than pdf and docx',
      CHECK,
      `${newDocument} VALUES ('nus-hr', 'k', 't', 1, '2026-01-01', NULL, 'active', 'x.txt', 'txt')`,
    ],
    [
      'a vector of the wrong size',
      BAD_DATA,
      `INSERT INTO chunks (document_id, strategy, chunk_index, content, embedding) VALUES (${travelPolicy}, 'semantic', 99, 'bad', '[1,2,3]')`,
    ],
    [
      'a chunk of a document that does not exist',
      FOREIGN_KEY,
      "INSERT INTO chunks (document_id, strategy, chunk_index, content, embedding) VALUES (999999, 'semantic', 0, 'orphan', $1::vector)",
      [vector],
    ],
    [
      'a log with three chunk ids and two scores',
      CHECK,
      `${newLog} VALUES ('nus-hr', 'search', 'q', '{1}', 'semantic', 3, '{1,2,3}', '{0.9,0.8}', NULL, NULL, NULL)`,
    ],
    [
      'a log that cites a chunk which was not retrieved',
      CHECK,
      `${newLog} VALUES ('nus-hr', 'ask', 'q', '{1}', 'semantic', 3, '{1,2,3}', '{0.9,0.8,0.7}', 'answered', 'a', '{2,7}')`,
    ],
  ];
  for (const [what, code, statement, params] of refused) {
    test(`refused: ${what}`, async () => {
      await assert.rejects(sql(statement, params), (err: { code?: string; message?: string }) => {
        assert.equal(err.code, code, err.message);
        return true;
      });
    });
  }

  test('accepted: the log of a search, of an answer with a citation, and of "not enough information"', async () => {
    await sql(`${newLog} VALUES ('nus-hr', 'search', 'q1', '{1,3}', 'semantic', 3, '{1,2,3}', '{0.9,0.8,0.7}', NULL, NULL, NULL)`);
    await sql(`${newLog} VALUES ('nus-hr', 'ask', 'q2', '{1,3}', 'semantic', 3, '{1,2,3}', '{0.9,0.8,0.7}', 'answered', 'a', '{2}')`);
    await sql(`${newLog} VALUES ('nus-hr', 'ask', 'q3', '{1,3}', 'semantic', 3, '{}', '{}', 'not_enough_info', NULL, '{}')`);
    assert.deepEqual(await sql('SELECT question, status FROM query_logs ORDER BY id'), [
      { question: 'q1', status: null },
      { question: 'q2', status: 'answered' },
      { question: 'q3', status: 'not_enough_info' },
    ]);
  });

  test('a new version can replace the active one: expire the old, insert the new, in one transaction', async () => {
    await sql('BEGIN');
    await sql("UPDATE documents SET status = 'expired' WHERE tenant_id = 'nus-hr' AND doc_key = 'annual-leave' AND status = 'active'");
    await sql(`${newDocument} VALUES ('nus-hr', 'annual-leave', 'Annual Leave Policy', 3, '2026-07-01', NULL, 'active', 'annual-leave-v3.pdf', 'pdf')`);
    await sql('COMMIT');
    assert.deepEqual(await sql("SELECT version, status FROM documents WHERE doc_key = 'annual-leave' ORDER BY version"), [
      { version: 1, status: 'expired' },
      { version: 2, status: 'expired' },
      { version: 3, status: 'active' },
    ]);
  });

  test('deleting a document deletes its chunks and keeps the logs', async () => {
    const chunksOfTravelPolicy = `SELECT count(*)::int AS n FROM chunks WHERE document_id = ${travelPolicy}`;
    const [chunksBefore] = await sql(chunksOfTravelPolicy);
    const [deleted] = await sql<{ id: number }>("DELETE FROM documents WHERE doc_key = 'travel-expense' RETURNING id");
    const [chunksAfter] = await sql('SELECT count(*)::int AS n FROM chunks WHERE document_id = $1', [deleted.id]);
    const [logs] = await sql('SELECT count(*)::int AS n FROM query_logs');
    assert.deepEqual({ chunksBefore: chunksBefore.n, chunksAfter: chunksAfter.n, logs: logs.n }, { chunksBefore: 6, chunksAfter: 0, logs: 3 });
  });
}
