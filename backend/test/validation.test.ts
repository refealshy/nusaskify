// Validation of what the client sends along with an upload.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HttpError } from '../src/errors.js';
import { isDate, readId, readSearchInput, readStrategy, readUploadMetadata, slugify } from '../src/validation.js';

const valid = { title: 'Annual Leave Policy', version: '2', valid_from: '2026-01-01' };
const searchDefaults = { topK: 5, strategy: 'structure' } as const;

/** The fields a reader complains about: [] when it accepts the input. */
function fieldsRejectedBy(read: () => unknown, code: string): string[] {
  try {
    read();
  } catch (err) {
    assert.ok(err instanceof HttpError);
    assert.equal(err.status, 400);
    assert.equal(err.code, code);
    return (err.details ?? []).map((detail) => detail.field);
  }
  return [];
}
const rejectedFields = (body: unknown) => fieldsRejectedBy(() => readUploadMetadata(body), 'invalid_metadata');
const rejectedSearchFields = (body: unknown) =>
  fieldsRejectedBy(() => readSearchInput(body, searchDefaults), 'invalid_request');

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

test('a title too long to make a doc_key from needs one given: two long titles must not share a key by accident', () => {
  const start = 'Policy on travel, accommodation and daily allowances for business trips abroad, for the staff of the Faculty of ';
  assert.ok(slugify(start).length > 100);
  // Cut to 100 characters, these two titles would get the same key and count as two versions of one policy.
  assert.deepEqual(rejectedFields({ ...valid, title: `${start}Engineering` }), ['doc_key']);
  assert.deepEqual(rejectedFields({ ...valid, title: `${start}Medicine` }), ['doc_key']);
  assert.equal(readUploadMetadata({ ...valid, title: `${start}Medicine`, doc_key: 'travel-medicine' }).docKey, 'travel-medicine');

  // A title that is itself too long is reported as that, once.
  assert.deepEqual(rejectedFields({ ...valid, title: 'a'.repeat(201) }), ['title']);
  // The longest title there may be is fine, once it comes with a key.
  assert.equal(readUploadMetadata({ ...valid, title: 'a'.repeat(200), doc_key: 'a' }).docKey, 'a');

  // A key of exactly 100 characters is the longest one, made or given.
  assert.equal(readUploadMetadata({ ...valid, title: 'a'.repeat(100) }).docKey, 'a'.repeat(100));
  assert.deepEqual(rejectedFields({ ...valid, title: 'a'.repeat(101) }), ['doc_key']);
  assert.deepEqual(rejectedFields({ ...valid, doc_key: 'a'.repeat(101) }), ['doc_key']);
});

test('a search needs a question and at least one document; top_k and strategy have defaults', () => {
  assert.deepEqual(readSearchInput({ question: '  Can I work\nfrom home? ', document_ids: [2, 1, 2] }, searchDefaults), {
    question: 'Can I work from home?',
    documentIds: [2, 1], // the duplicate is dropped
    topK: 5,
    strategy: 'structure',
  });
  assert.deepEqual(
    readSearchInput({ question: 'Leave?', document_ids: [7], top_k: 3, strategy: 'semantic' }, searchDefaults),
    { question: 'Leave?', documentIds: [7], topK: 3, strategy: 'semantic' },
  );

  assert.deepEqual(rejectedSearchFields({}), ['question', 'document_ids']);
  assert.deepEqual(rejectedSearchFields('just text'), ['question', 'document_ids']);
  assert.deepEqual(rejectedSearchFields({ question: '   ', document_ids: [1] }), ['question']);
  assert.deepEqual(rejectedSearchFields({ question: 42, document_ids: [1] }), ['question']);
  assert.deepEqual(rejectedSearchFields({ question: 'x'.repeat(1001), document_ids: [1] }), ['question']);
});

test('a search with a wrong document list, top_k or strategy is rejected', () => {
  const search = { question: 'Can I work from home?', document_ids: [1] };

  for (const document_ids of [[], 'all', 5, [1, '2'], [1.5], [0], [-1], Array.from({ length: 101 }, (_, i) => i + 1)]) {
    assert.deepEqual(rejectedSearchFields({ ...search, document_ids }), ['document_ids'], JSON.stringify(document_ids).slice(0, 40));
  }
  for (const top_k of [0, 21, 2.5, '3']) {
    assert.deepEqual(rejectedSearchFields({ ...search, top_k }), ['top_k'], `top_k ${JSON.stringify(top_k)}`);
  }
  assert.equal(readSearchInput({ ...search, top_k: 20 }, searchDefaults).topK, 20);
  assert.deepEqual(rejectedSearchFields({ ...search, strategy: 'random' }), ['strategy']);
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
