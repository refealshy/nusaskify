// The API documentation: the OpenAPI document behind /api-docs, and the page itself.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { before, test } from 'node:test';
import type { Environment } from './environment.js';

export function apiDocsChecks({ api }: Environment) {
  // The OpenAPI document is read field by field, so it is left untyped.
  let spec: any;

  before(async () => {
    const res = await api('GET', '/api-docs.json', { tenant: null });
    assert.equal(res.status, 200);
    spec = res.body;
  });

  test('every endpoint is listed, and nothing else', () => {
    const listed = Object.entries(spec.paths).map(([path, methods]) => [path, Object.keys(methods as object).sort()]);
    assert.deepEqual(Object.fromEntries(listed), {
      '/api/ask': ['post'],
      '/api/documents': ['get', 'post'],
      '/api/documents/{id}': ['delete'],
      '/api/documents/{id}/chunks': ['get'],
      '/api/health': ['get'],
      '/api/search': ['post'],
    });
  });

  test('the shared pieces are there: the schemas, the tenant header and the document id', () => {
    assert.deepEqual(Object.keys(spec.components.schemas).sort(), [
      'Chunk',
      'Citation',
      'Document',
      'Error',
      'Health',
      'QuestionRequest',
      'RetrievedChunk',
      'Strategy',
    ]);
    const { TenantId, DocumentId } = spec.components.parameters;
    assert.deepEqual([TenantId.name, TenantId.in, TenantId.required], ['X-Tenant-Id', 'header', true]);
    assert.deepEqual([DocumentId.name, DocumentId.in, DocumentId.required], ['id', 'path', true]);
  });

  test('every reference points at something that exists', () => {
    const references = [...JSON.stringify(spec).matchAll(/"\$ref":"#\/components\/(\w+)\/(\w+)"/g)].map(([, group, name]) => `${group}/${name}`);
    assert.ok(references.length > 10, `only ${references.length} references`);
    const dangling = references.filter((reference) => {
      const [group, name] = reference.split('/');
      return !spec.components[group]?.[name];
    });
    assert.deepEqual(dangling, []);
  });

  test("every endpoint that works with a tenant's data asks for the X-Tenant-Id header", () => {
    const without: string[] = [];
    for (const [path, methods] of Object.entries(spec.paths)) {
      if (path === '/api/health') continue;
      for (const [method, operation] of Object.entries(methods as Record<string, { parameters?: { $ref?: string }[] }>)) {
        const asksForIt = operation.parameters?.some((parameter) => parameter.$ref === '#/components/parameters/TenantId');
        if (!asksForIt) without.push(`${method.toUpperCase()} ${path}`);
      }
    }
    assert.deepEqual(without, []);
  });

  test('every error code the API can answer with is in the documentation', async () => {
    // The codes are read from the source: each error is made with new HttpError(status, 'code', ...).
    const sourceDir = new URL('../../src/', import.meta.url);
    const files = (await readdir(sourceDir, { recursive: true })).filter((file) => file.endsWith('.ts'));
    const codes = new Set<string>();
    for (const file of files) {
      const source = await readFile(new URL(file.replaceAll('\\', '/'), sourceDir), 'utf8');
      for (const [, code] of source.matchAll(/new HttpError\(\s*[^,()]+,\s*'([a-z_]+)'/g)) codes.add(code);
    }
    assert.ok(codes.size >= 20, `only ${codes.size} codes found in the source: ${[...codes].join(', ')}`);

    const text = JSON.stringify(spec);
    const missing = [...codes].filter((code) => !text.includes(`\`${code}\``));
    assert.deepEqual(missing, []);
  });

  test('POST /api/search and POST /api/ask take the same body: a question and the documents to look in', () => {
    const body = { $ref: '#/components/schemas/QuestionRequest' };
    assert.deepEqual(spec.paths['/api/search'].post.requestBody.content['application/json'].schema, body);
    assert.deepEqual(spec.paths['/api/ask'].post.requestBody.content['application/json'].schema, body);

    const request = spec.components.schemas.QuestionRequest;
    assert.deepEqual(request.required, ['question', 'document_ids']);
    assert.deepEqual(Object.keys(request.properties), ['question', 'document_ids', 'top_k', 'strategy']);
    assert.deepEqual([request.properties.top_k.minimum, request.properties.top_k.maximum], [1, 20]);
    assert.ok(request.properties.top_k.description.includes('Default 5'), request.properties.top_k.description);
  });

  test('POST /api/search is described: its tag and the chunk it returns', () => {
    const operation = spec.paths['/api/search'].post;
    assert.deepEqual(operation.tags, ['Search']);
    assert.ok(JSON.stringify(operation.responses).includes('#/components/schemas/RetrievedChunk'));
  });

  test('POST /api/ask is described: the answer, its citations, the chunks, and every reason for "not enough information"', () => {
    const operation = spec.paths['/api/ask'].post;
    assert.deepEqual(operation.tags, ['Ask']);
    assert.deepEqual(Object.keys(operation.responses), ['200', '400', '415', '502', '503']);

    const answer = operation.responses['200'].content['application/json'].schema.properties;
    assert.deepEqual(Object.keys(answer), [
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
    assert.deepEqual(answer.status.enum, ['answered', 'not_enough_info']);
    const reasons = ['nothing_retrieved', 'low_score', 'no_answer_in_chunks', 'answer_not_cited'];
    assert.deepEqual(answer.reason.enum, [...reasons, null]);
    for (const reason of reasons) assert.ok(operation.description.includes(`\`${reason}\``), `${reason} is not explained`);
    assert.equal(answer.citations.items.$ref, '#/components/schemas/Citation');
    assert.equal(answer.chunks.items.$ref, '#/components/schemas/RetrievedChunk');
  });

  test('the two chunking strategies are described, and which one is the default', () => {
    const uploadText: string = spec.paths['/api/documents'].post.description;
    assert.ok(uploadText.includes('`semantic`') && uploadText.includes('`structure`'), uploadText);
    const { strategy } = spec.components.schemas.QuestionRequest.properties;
    assert.ok(strategy.description.includes('Default `semantic`'), strategy.description);
    // What "Try it out" on the page fills in must be that default too.
    assert.equal(strategy.example, 'semantic');
  });

  test('the health check is described with the body it answers with', () => {
    const { responses } = spec.paths['/api/health'].get;
    for (const status of ['200', '503']) {
      assert.equal(responses[status].content['application/json'].schema.$ref, '#/components/schemas/Health');
    }
    assert.deepEqual(Object.keys(spec.components.schemas.Health.properties), ['ok', 'database', 'ollama']);
  });

  test('the Swagger UI page loads', async () => {
    const res = await api('GET', '/api-docs/', { tenant: null });
    assert.equal(res.status, 200);
    assert.match(res.contentType ?? '', /^text\/html/);
  });
}
