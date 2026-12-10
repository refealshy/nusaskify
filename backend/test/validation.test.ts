// Validation of what the client sends along with an upload.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HttpError } from '../src/errors.js';
import { isDate, readId, readStrategy, readUploadMetadata, slugify } from '../src/validation.js';

const valid = { title: 'Annual Leave Policy', version: '2', valid_from: '2026-01-01' };

/** The fields that readUploadMetadata complains about. */
function rejectedFields(body: unknown): string[] {
  try {
    readUploadMetadata(body);
  } catch (err) {
    assert.ok(err instanceof HttpError);
    assert.equal(err.status, 400);
    assert.equal(err.code, 'invalid_metadata');
    return (err.details ?? []).map((detail) => detail.field);
  }
  return [];
}

test('complete metadata is accepted; the doc_key comes from the title', () => {
  assert.deepEqual(readUploadMetadata({ ...valid, valid_to: '2026-12-31' }), {
    title: 'Annual Leave Policy',
    docKey: 'annual-leave-policy',
    version: 2,
    validFrom: '2026-01-01',
    validTo: '2026-12-31',
  });
  // No end date, and an explicit doc_key in any spelling.
  assert.deepEqual(readUploadMetadata({ ...valid, valid_to: '', doc_key: ' Annual_Leave ' }), {
    title: 'Annual Leave Policy',
    docKey: 'annual-leave',
    version: 2,
    validFrom: '2026-01-01',
    validTo: null,
  });
});

test('a document without title, version or validity start date is rejected, with every problem listed', () => {
  assert.deepEqual(rejectedFields({}), ['title', 'version', 'valid_from']);
  assert.deepEqual(rejectedFields(undefined), ['title', 'version', 'valid_from']);
  assert.deepEqual(rejectedFields({ ...valid, valid_from: '   ' }), ['valid_from']);
  // A form field that was sent twice arrives as a list.
  assert.deepEqual(rejectedFields({ ...valid, title: ['Annual Leave Policy', 'Sick Leave Policy'] }), ['title']);
});

test('dates must be real dates in YYYY-MM-DD, and the end must not be before the start', () => {
  assert.deepEqual(rejectedFields({ ...valid, valid_from: '01/01/2026' }), ['valid_from']);
  assert.deepEqual(rejectedFields({ ...valid, valid_from: '2026-02-30' }), ['valid_from']);
  assert.deepEqual(rejectedFields({ ...valid, valid_to: 'next year' }), ['valid_to']);
  assert.deepEqual(rejectedFields({ ...valid, valid_to: '2025-12-31' }), ['valid_to']);
  assert.deepEqual(rejectedFields({ ...valid, valid_to: '2026-01-01' }), []); // valid for one day

  assert.ok(isDate('2028-02-29'));
  assert.ok(!isDate('2026-02-29'));
  assert.ok(!isDate('2026-1-5'));
});

test('the version must be a whole number from 1', () => {
  for (const version of ['0', '-1', '1.5', 'v2', '']) {
    assert.deepEqual(rejectedFields({ ...valid, version }), ['version'], `version "${version}"`);
  }
  assert.equal(readUploadMetadata({ ...valid, version: '10' }).version, 10);
});

test('a doc_key is made of lowercase letters, digits and hyphens', () => {
  assert.equal(slugify('Annual Leave Policy (2026)'), 'annual-leave-policy-2026');
  assert.equal(slugify('Chính sách nghỉ phép'), 'chinh-sach-nghi-phep');
  assert.equal(slugify('Quy định Đi làm từ xa'), 'quy-dinh-di-lam-tu-xa');
  // Nothing to build a key from: the client has to give one.
  assert.deepEqual(rejectedFields({ ...valid, title: '休暇規程' }), ['doc_key']);
  assert.equal(readUploadMetadata({ ...valid, title: '休暇規程', doc_key: 'leave' }).docKey, 'leave');
});

test('ids and strategies from the URL are checked', () => {
  assert.equal(readId('42'), 42);
  for (const id of ['0', '-3', '1.5', 'abc', '', '12345678901']) {
    assert.throws(() => readId(id), (err) => err instanceof HttpError && err.code === 'invalid_id', `id "${id}"`);
  }
  assert.equal(readStrategy('semantic'), 'semantic');
  assert.equal(readStrategy(undefined), undefined);
  assert.throws(() => readStrategy('random'), (err) => err instanceof HttpError && err.code === 'invalid_strategy');
});
