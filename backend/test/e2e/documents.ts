// Documents through the API: upload, list, look at the chunks, versions, tenants, delete.
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import {
  type ApiResponse,
  type ChunkJson,
  type DocumentJson,
  type Environment,
  OTHER_TENANT,
  SETTINGS,
  TENANT,
} from './environment.js';
import { assertError, range } from './helpers.js';

export function documentChecks({ api, upload, sql, reset, fixture, app }: Environment) {
  // The four sample files, read once before the first check.
  let leavePdf: Buffer;
  let laptopPdf: Buffer;
  let remoteDocx: Buffer;
  let expenseDocx: Buffer;
  const leave = { title: 'Annual Leave Policy', version: '1', valid_from: '2026-01-01' };

  // Documents that later checks come back to.
  let leaveV1: DocumentJson;
  let leaveV2: DocumentJson;
  let remote: DocumentJson;

  const countRows = async (table: 'documents' | 'chunks') =>
    (await sql<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`))[0].n;
  const listed = async (tenant: string = TENANT): Promise<DocumentJson[]> =>
    (await api('GET', '/api/documents', { tenant })).body.documents;
  /** The versions of the leave policy in the order of the list, as [version, status, searchable]. */
  const leaveVersions = async () =>
    (await listed()).filter((doc) => doc.doc_key === 'annual-leave-policy').map((doc) => [doc.version, doc.status, doc.searchable]);

  before(async () => {
    await reset();
    [leavePdf, laptopPdf, remoteDocx, expenseDocx] = await Promise.all(
      ['annual-leave-policy.pdf', 'company-laptop-guidelines.pdf', 'remote-work-policy.docx', 'expense-claims-policy.docx'].map(fixture),
    );
  });

  describe('upload and list', () => {
    test('the list is empty at the start', async () => {
      const res = await api('GET', '/api/documents');
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { documents: [] });
    });

    test('a PDF is stored: 201 with the document, active, searchable and chunked in both ways', async (t) => {
      const res = await upload(leave, { name: 'annual-leave-policy.pdf', content: leavePdf });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      leaveV1 = res.body.document;
      const { id, created_at, chunk_counts, ...rest } = leaveV1;
      assert.deepEqual(rest, {
        doc_key: 'annual-leave-policy',
        title: 'Annual Leave Policy',
        version: 1,
        valid_from: '2026-01-01',
        valid_to: null,
        status: 'active',
        searchable: true,
        file_name: 'annual-leave-policy.pdf',
        file_type: 'pdf',
      });
      assert.ok(Number.isInteger(id) && typeof created_at === 'string');
      assert.equal(chunk_counts.structure, 8); // one per section of the file
      assert.ok(chunk_counts.semantic >= 1); // how many depends on the embedding model
      t.diagnostic(`${res.ms} ms: ${chunk_counts.structure} structure chunks, ${chunk_counts.semantic} semantic chunks`);
    });

    test('a DOCX is stored, with an end date', async (t) => {
      const res = await upload(
        { title: 'Remote Work Policy', version: '1', valid_from: '2026-01-01', valid_to: '2099-12-31' },
        { name: 'remote-work-policy.docx', content: remoteDocx },
      );
      assert.equal(res.status, 201, JSON.stringify(res.body));
      remote = res.body.document;
      assert.deepEqual(
        [remote.doc_key, remote.file_type, remote.valid_to, remote.searchable, remote.chunk_counts.structure],
        ['remote-work-policy', 'docx', '2099-12-31', true, 7],
      );
      t.diagnostic(`${res.ms} ms: ${remote.chunk_counts.structure} structure chunks, ${remote.chunk_counts.semantic} semantic chunks`);
    });

    test('the list shows both documents, the policies in alphabetical order', async () => {
      const res = await api('GET', '/api/documents');
      assert.equal(res.status, 200);
      assert.deepEqual(
        (res.body.documents as DocumentJson[]).map((doc) => [doc.id, doc.doc_key]),
        [
          [leaveV1.id, 'annual-leave-policy'],
          [remote.id, 'remote-work-policy'],
        ],
      );
    });

    test('created_at is an ISO timestamp', async () => {
      assert.match((await listed())[0].created_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d+Z$/);
    });
  });

  describe('the chunks of a document', () => {
    test('without a filter: the semantic chunks, then the structure chunks, each set in reading order', async () => {
      const res = await api('GET', `/api/documents/${leaveV1.id}/chunks`);
      assert.equal(res.status, 200);
      const { semantic, structure } = leaveV1.chunk_counts;
      assert.deepEqual(
        (res.body.chunks as ChunkJson[]).map((chunk) => `${chunk.strategy} ${chunk.chunk_index}`),
        [...range(semantic).map((i) => `semantic ${i}`), ...range(structure).map((i) => `structure ${i}`)],
      );
    });

    test('strategy=structure: the 8 structure chunks with their text, and without their vectors', async () => {
      const res = await api('GET', `/api/documents/${leaveV1.id}/chunks?strategy=structure`);
      assert.equal(res.status, 200);
      assert.equal(res.body.document.id, leaveV1.id);
      const chunks: ChunkJson[] = res.body.chunks;
      assert.deepEqual(
        chunks.map((chunk) => [chunk.strategy, chunk.chunk_index]),
        range(8).map((i) => ['structure', i]),
      );
      for (const chunk of chunks) {
        assert.ok(chunk.content.length > 0);
        assert.deepEqual(Object.keys(chunk), ['id', 'strategy', 'chunk_index', 'content']);
      }
    });

    test('strategy=structure for the DOCX: its 7 chunks', async () => {
      const res = await api('GET', `/api/documents/${remote.id}/chunks?strategy=structure`);
      assert.equal(res.status, 200);
      assert.equal(res.body.chunks.length, 7);
    });

    test('strategy=semantic: the semantic chunks only', async () => {
      const res = await api('GET', `/api/documents/${leaveV1.id}/chunks?strategy=semantic`);
      assert.equal(res.status, 200);
      assert.deepEqual(
        (res.body.chunks as ChunkJson[]).map((chunk) => [chunk.strategy, chunk.chunk_index]),
        range(leaveV1.chunk_counts.semantic).map((i) => ['semantic', i]),
      );
    });

    test('a strategy that does not exist is refused', async () => {
      assertError(await api('GET', `/api/documents/${leaveV1.id}/chunks?strategy=random`), 400, 'invalid_strategy');
    });

    test('in the database every chunk has a vector of 1024 numbers and of length 1', async () => {
      const rows = await sql(
        `SELECT strategy, count(*)::int AS chunks, min(vector_dims(embedding)) AS shortest, max(vector_dims(embedding)) AS longest,
                bool_and(abs(vector_norm(embedding) - 1) < 0.001) AS length_one
         FROM chunks GROUP BY strategy ORDER BY strategy`,
      );
      assert.deepEqual(rows, [
        {
          strategy: 'semantic',
          chunks: leaveV1.chunk_counts.semantic + remote.chunk_counts.semantic,
          shortest: 1024,
          longest: 1024,
          length_one: true,
        },
        { strategy: 'structure', chunks: 8 + 7, shortest: 1024, longest: 1024, length_one: true },
      ]);
    });
  });

  describe('uploads that are refused', () => {
    const plainText = Buffer.from('Annual leave is 14 days per year.');
    // The first bytes of every Word file from before 2007 (.doc), followed by nothing useful.
    const oldWordFile = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(600)]);
    // A correct PDF of one empty page: what a scan without text recognition looks like.
    const pdfWithoutText = Buffer.from(
      '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n' +
        '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
    );
    // A version that is not there yet, so that only the problem being tried is in the way.
    const version3 = { ...leave, version: '3' };
    const pdf = (name = 'a.pdf') => ({ name, content: leavePdf });
    let stored: { documents: number; chunks: number };

    before(async () => {
      stored = { documents: await countRows('documents'), chunks: await countRows('chunks') };
    });

    const refused: { what: string; send: () => Promise<ApiResponse>; status: number; code: string; fields?: string[]; says?: RegExp }[] = [
      {
        what: 'a .txt file',
        send: () => upload({ ...leave, title: 'Notes' }, { name: 'notes.txt', content: plainText }),
        status: 415,
        code: 'unsupported_file_type',
      },
      {
        what: 'a text file renamed to .pdf',
        send: () => upload({ ...leave, title: 'Notes' }, { name: 'notes.pdf', content: plainText }),
        status: 415,
        code: 'unsupported_file_type',
      },
      {
        what: 'an old .doc file, with advice to save it as .docx',
        send: () => upload({ ...leave, title: 'Old' }, { name: 'policy.doc', content: oldWordFile }),
        status: 415,
        code: 'unsupported_file_type',
        says: /docx/,
      },
      {
        what: 'a damaged PDF',
        send: () => upload({ ...leave, title: 'Broken' }, { name: 'broken.pdf', content: Buffer.from('%PDF-1.7\nnot really a pdf') }),
        status: 422,
        code: 'file_unreadable',
      },
      {
        what: 'a PDF without text, like a scan',
        send: () => upload({ ...leave, title: 'Scan' }, { name: 'scan.pdf', content: pdfWithoutText }),
        status: 422,
        code: 'file_has_no_text',
      },
      {
        what: 'no start date',
        send: () => upload({ title: 'Annual Leave Policy', version: '3' }, pdf()),
        status: 400,
        code: 'invalid_metadata',
        fields: ['valid_from'],
      },
      {
        what: 'no title, version or start date: all three are listed',
        send: () => upload({}, pdf()),
        status: 400,
        code: 'invalid_metadata',
        fields: ['title', 'version', 'valid_from'],
      },
      {
        what: 'a date that does not exist (30 February)',
        send: () => upload({ ...version3, valid_from: '2026-02-30' }, pdf()),
        status: 400,
        code: 'invalid_metadata',
        fields: ['valid_from'],
      },
      {
        what: 'an end date before the start date',
        send: () => upload({ ...version3, valid_to: '2025-01-01' }, pdf()),
        status: 400,
        code: 'invalid_metadata',
        fields: ['valid_to'],
      },
      { what: 'no X-Tenant-Id header', send: () => upload(version3, pdf(), { tenant: null }), status: 400, code: 'tenant_required' },
      { what: 'no file', send: () => upload(version3, null), status: 400, code: 'file_required' },
      {
        what: 'a JSON body instead of a form',
        send: () => api('POST', '/api/documents', { json: version3 }),
        status: 400,
        code: 'file_required',
      },
      {
        what: 'the file in a form field with another name',
        send: () => upload(version3, { ...pdf(), field: 'document' }),
        status: 400,
        code: 'unexpected_file',
      },
      {
        what: 'an empty file',
        send: () => upload(version3, { name: 'empty.pdf', content: Buffer.alloc(0) }),
        status: 400,
        code: 'file_empty',
      },
      {
        what: 'a file over the size limit',
        send: () => upload(version3, { name: 'big.pdf', content: Buffer.concat([leavePdf, Buffer.alloc(SETTINGS.maxUploadBytes + 1)]) }),
        status: 413,
        code: 'file_too_large',
      },
      { what: 'a version that is already stored', send: () => upload(leave, pdf('again.pdf')), status: 409, code: 'version_exists' },
      {
        what: 'a title too long to make a doc_key from, with no doc_key given',
        send: () => upload({ ...version3, title: `Policy on ${'travel and accommodation '.repeat(5)}abroad` }, pdf()),
        status: 400,
        code: 'invalid_metadata',
        fields: ['doc_key'],
      },
      {
        what: 'a form field of more than 10 kB',
        send: () => upload({ ...version3, title: 'x'.repeat(11 * 1024) }, pdf()),
        status: 400,
        code: 'invalid_upload',
      },
      {
        what: 'more than 20 form fields',
        send: () => upload({ ...version3, ...Object.fromEntries(range(21).map((i) => [`extra_${i}`, 'x'])) }, pdf()),
        status: 400,
        code: 'invalid_upload',
      },
    ];
    for (const { what, send, status, code, fields, says } of refused) {
      test(`refused: ${what}`, async (t) => {
        t.mock.method(console, 'warn', () => {}); // the app notes each file it cannot read; that is not news here
        const res = await send();
        assertError(res, status, code, fields);
        if (says) assert.match(res.body.error.message, says);
      });
    }

    test('refused: a file that holds more text than the limit, however small the file is', async (t) => {
      t.after(() => {
        app.config.maxDocumentChars = SETTINGS.maxDocumentChars;
      });
      app.config.maxDocumentChars = 1000; // the leave policy holds about 1,900 characters
      const res = await upload(version3, pdf());
      assertError(res, 413, 'document_too_long');
      assert.match(res.body.error.message, /The limit is 1000/);
    });

    test('none of them left anything in the database', async () => {
      assert.deepEqual({ documents: await countRows('documents'), chunks: await countRows('chunks') }, stored);
      assert.equal(stored.documents, 2);
    });
  });

  describe('versions of one policy', () => {
    test('version 2 becomes the active one', async () => {
      const res = await upload({ ...leave, version: '2', valid_from: '2026-07-01' }, { name: 'annual-leave-policy-v2.pdf', content: leavePdf });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      leaveV2 = res.body.document;
      assert.deepEqual([leaveV2.version, leaveV2.status, leaveV2.searchable], [2, 'active', true]);
    });

    test('version 1 is now expired and not searchable, and the newest version is listed first', async () => {
      assert.deepEqual(await leaveVersions(), [
        [2, 'active', true],
        [1, 'expired', false],
      ]);
    });

    test('an older version uploaded after the newer one is stored as expired', async () => {
      const expenses = { title: 'Expense Claims Policy', valid_from: '2026-01-01' };
      const newer = await upload({ ...expenses, version: '2' }, { name: 'expense-claims-policy.docx', content: expenseDocx });
      const older = await upload({ ...expenses, version: '1' }, { name: 'expense-claims-policy-old.docx', content: expenseDocx });
      assert.deepEqual([newer.status, older.status], [201, 201]);
      assert.equal(newer.body.document.status, 'active');
      assert.deepEqual([older.body.document.status, older.body.document.searchable], ['expired', false]);
    });

    test('a document that starts in the future is active, but not searchable yet', async () => {
      const res = await upload(
        { title: 'Laptop Guidelines', version: '1', valid_from: '2099-01-01' },
        { name: 'company-laptop-guidelines.pdf', content: laptopPdf },
      );
      assert.equal(res.status, 201, JSON.stringify(res.body));
      const doc: DocumentJson = res.body.document;
      assert.deepEqual([doc.status, doc.searchable, doc.chunk_counts.structure], ['active', false, 9]);
    });

    test('a document whose end date has passed is active, but not searchable', async () => {
      const res = await upload(
        { title: 'Old Laptop Guidelines', version: '1', valid_from: '2024-01-01', valid_to: '2024-12-31' },
        { name: 'old.pdf', content: laptopPdf },
      );
      assert.equal(res.status, 201, JSON.stringify(res.body));
      assert.deepEqual([res.body.document.status, res.body.document.searchable], ['active', false]);
    });

    test('the same version uploaded twice at the same moment: one is stored, the other gets 409', async () => {
      const pair = await Promise.all([
        upload({ ...leave, version: '3' }, { name: 'v3-a.pdf', content: leavePdf }),
        upload({ ...leave, version: '3' }, { name: 'v3-b.pdf', content: leavePdf }),
      ]);
      assert.deepEqual(pair.map((res) => res.status).sort(), [201, 409]);
      const refusal = pair.find((res) => res.status === 409);
      assert.ok(refusal);
      assertError(refusal, 409, 'version_exists');
    });

    test('versions 4 and 5 uploaded at the same moment: both are stored, and only version 5 is active', async () => {
      const pair = await Promise.all([
        upload({ ...leave, version: '5' }, { name: 'v5.pdf', content: leavePdf }),
        upload({ ...leave, version: '4' }, { name: 'v4.pdf', content: leavePdf }),
      ]);
      assert.deepEqual(
        pair.map((res) => res.status),
        [201, 201],
      );
      const active = await sql(
        "SELECT version FROM documents WHERE tenant_id = $1 AND doc_key = 'annual-leave-policy' AND status = 'active'",
        [TENANT],
      );
      assert.deepEqual(active, [{ version: 5 }]);
    });
  });

  describe('tenants are kept apart', () => {
    let theirs: DocumentJson;

    test('another tenant sees an empty list', async () => {
      const res = await api('GET', '/api/documents', { tenant: OTHER_TENANT });
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { documents: [] });
    });

    test("another tenant cannot read this tenant's chunks: 404, as if the document did not exist", async () => {
      assertError(await api('GET', `/api/documents/${leaveV1.id}/chunks`, { tenant: OTHER_TENANT }), 404, 'document_not_found');
    });

    test("another tenant cannot delete this tenant's document", async () => {
      assertError(await api('DELETE', `/api/documents/${leaveV1.id}`, { tenant: OTHER_TENANT }), 404, 'document_not_found');
      assert.ok((await listed()).some((doc) => doc.id === leaveV1.id));
    });

    test('another tenant can upload the same policy and version: it is their own', async () => {
      const res = await upload(leave, { name: 'acme-leave.pdf', content: leavePdf }, { tenant: OTHER_TENANT });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      theirs = res.body.document;
      assert.deepEqual([theirs.version, theirs.status], [1, 'active']);
    });

    test('and they see only their own document', async () => {
      assert.deepEqual(
        (await listed(OTHER_TENANT)).map((doc) => doc.id),
        [theirs.id],
      );
    });
  });

  describe('delete', () => {
    test('removes the document with its chunks of both strategies, and answers 204 without a body', async () => {
      const chunksOfIt = async () =>
        (await sql<{ n: number }>('SELECT count(*)::int AS n FROM chunks WHERE document_id = $1', [leaveV2.id]))[0].n;
      const chunksBefore = await chunksOfIt();
      const res = await api('DELETE', `/api/documents/${leaveV2.id}`);
      assert.deepEqual([res.status, res.body], [204, null]);
      assert.deepEqual([chunksBefore, await chunksOfIt()], [8 + leaveV2.chunk_counts.semantic, 0]);
    });

    test('the chunks of a deleted document are not found', async () => {
      assertError(await api('GET', `/api/documents/${leaveV2.id}/chunks`), 404, 'document_not_found');
    });

    test('deleting it again is 404', async () => {
      assertError(await api('DELETE', `/api/documents/${leaveV2.id}`), 404, 'document_not_found');
    });

    test('the other versions are left as they were: deleting does not bring an expired version back', async () => {
      assert.deepEqual(
        (await leaveVersions()).map(([version, status]) => [version, status]),
        [
          [5, 'active'],
          [4, 'expired'],
          [3, 'expired'],
          [1, 'expired'],
        ],
      );
    });

    for (const id of ['abc', '0', '1.5', '-1']) {
      test(`"${id}" as the id in the address is refused`, async () => {
        assertError(await api('GET', `/api/documents/${id}/chunks`), 400, 'invalid_id');
      });
    }

    test('deleting an id that does not exist is 404', async () => {
      assertError(await api('DELETE', '/api/documents/999999'), 404, 'document_not_found');
    });
  });

  describe('names', () => {
    test('a Vietnamese title and file name are kept, and the doc_key is made from the title', async () => {
      const res = await upload(
        { title: 'Chính sách nghỉ phép', version: '1', valid_from: '2026-01-01' },
        { name: 'chính-sách-nghỉ-phép.pdf', content: leavePdf },
      );
      assert.equal(res.status, 201, JSON.stringify(res.body));
      const doc: DocumentJson = res.body.document;
      assert.deepEqual(
        [doc.title, doc.file_name, doc.doc_key],
        ['Chính sách nghỉ phép', 'chính-sách-nghỉ-phép.pdf', 'chinh-sach-nghi-phep'],
      );
    });

    test('a NUL character in the title and a whole path as the file name are cleaned up', async () => {
      const res = await upload(
        { title: `Travel${String.fromCharCode(0)} Policy`, version: '1', valid_from: '2026-01-01', doc_key: ' Travel_Policy ' },
        { name: 'C:\\Users\\someone\\Desktop\\travel.docx', content: remoteDocx },
      );
      assert.equal(res.status, 201, JSON.stringify(res.body));
      const doc: DocumentJson = res.body.document;
      assert.deepEqual([doc.title, doc.doc_key, doc.file_name], ['Travel Policy', 'travel-policy', 'travel.docx']);
    });
  });

  test('at the end the database is consistent: no chunk without a document, no policy with two active versions', async () => {
    const [orphans] = await sql(
      'SELECT count(*)::int AS n FROM chunks c WHERE NOT EXISTS (SELECT 1 FROM documents d WHERE d.id = c.document_id)',
    );
    const twiceActive = await sql(
      "SELECT tenant_id, doc_key FROM documents WHERE status = 'active' GROUP BY tenant_id, doc_key HAVING count(*) > 1",
    );
    assert.deepEqual({ orphans: orphans.n, twiceActive }, { orphans: 0, twiceActive: [] });
  });
}
