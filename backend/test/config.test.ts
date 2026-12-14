// Settings read from the environment or the .env file.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { numberSetting } from '../src/config.js';

test('a number setting that is left out, or left empty, gets the default', () => {
  assert.equal(numberSetting({}, 'CHUNK_MAX_CHARS', 1200), 1200);
  assert.equal(numberSetting({ CHUNK_MAX_CHARS: '' }, 'CHUNK_MAX_CHARS', 1200), 1200); // "CHUNK_MAX_CHARS=" in .env
  assert.equal(numberSetting({ CHUNK_MAX_CHARS: '  ' }, 'CHUNK_MAX_CHARS', 1200), 1200);
});

test('a number setting is read as a number', () => {
  assert.equal(numberSetting({ SEARCH_TOP_K: ' 3 ' }, 'SEARCH_TOP_K', 5, { min: 1, max: 20, whole: true }), 3);
  assert.equal(numberSetting({ ASK_MIN_SCORE: '0.4' }, 'ASK_MIN_SCORE', 0.35, { min: -1, max: 1 }), 0.4);
  assert.equal(numberSetting({ ASK_MIN_SCORE: '0' }, 'ASK_MIN_SCORE', 0.35, { min: -1, max: 1 }), 0); // 0 is a value, not "empty"
});

test('a number setting that is not a number in range stops the start, and the message names it', () => {
  const topK = (value: string) => () => numberSetting({ SEARCH_TOP_K: value }, 'SEARCH_TOP_K', 5, { min: 1, max: 20, whole: true });
  for (const value of ['five', '0', '21', '2.5', '5 chunks']) {
    assert.throws(topK(value), new RegExp(`SEARCH_TOP_K must be a whole number from 1 to 20, but it is "${value}"`), value);
  }
  assert.throws(
    () => numberSetting({ CHUNK_MAX_CHARS: '50' }, 'CHUNK_MAX_CHARS', 1200, { min: 100, whole: true }),
    /CHUNK_MAX_CHARS must be a whole number of at least 100, but it is "50"/,
  );
});
