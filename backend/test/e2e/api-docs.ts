// The API documentation: the OpenAPI document behind /api-docs, and the page itself.
import assert from 'node:assert/strict';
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
      '/api/documents': ['get', 'post'],
      '/api/documents/{id}': ['delete'],
      '/api/documents/{id}/chunks': ['get'],
      '/api/health': ['get'],
      '/api/search': ['post'],
    });
  });

  test('the shared pieces are there: the schemas, the tenant header and the document id', () => {
    assert.deepEqual(Object.keys(spec.components.schemas).sort(), ['Chunk', 'Document', 'Error', 'RetrievedChunk', 'Strategy']);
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

  test('POST /api/search is described: its tag, the fields that are required, the chunk it returns', () => {
    const operation = spec.paths['/api/search'].post;
    assert.deepEqual(operation.tags, ['Search']);
    assert.deepEqual(operation.requestBody.content['application/json'].schema.required, ['question', 'document_ids']);
    assert.ok(JSON.stringify(operation.responses).includes('#/components/schemas/RetrievedChunk'));
  });

  test('the two chunking strategies are described, and which one is the default', () => {
    const uploadText: string = spec.paths['/api/documents'].post.description;
    assert.ok(uploadText.includes('`semantic`') && uploadText.includes('`structure`'), uploadText);
    assert.ok(JSON.stringify(spec.paths['/api/search'].post.requestBody).includes('Default `semantic`'));
  });

  test('the Swagger UI page loads', async () => {
    const res = await api('GET', '/api-docs/', { tenant: null });
    assert.equal(res.status, 200);
    assert.match(res.contentType ?? '', /^text\/html/);
  });
}
