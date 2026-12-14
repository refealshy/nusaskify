// The service as a whole: the health check, and the rules every /api request meets.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Environment } from './environment.js';
import { assertError } from './helpers.js';

export function serviceChecks({ api }: Environment) {
  test('health check: the database with pgvector and Ollama with both models are ready', async () => {
    const res = await api('GET', '/api/health', { tenant: null });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.ok, true);
    assert.match(res.body.database.pgvector, /^\d+\.\d+/);
    assert.deepEqual(res.body.ollama.missing, []);
  });

  test('an address that does not exist under /api gets the JSON error format, not an HTML page', async () => {
    const res = await api('GET', '/api/nothing-here');
    assertError(res, 404, 'not_found');
    assert.match(res.contentType ?? '', /^application\/json/);
  });

  test('a tenant name longer than 100 characters is refused', async () => {
    assertError(await api('GET', '/api/documents', { tenant: 'x'.repeat(101) }), 400, 'tenant_invalid');
  });
}
