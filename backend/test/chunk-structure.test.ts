// Structure-based chunking: blocks -> chunks.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import type { Block } from '../src/ingestion/blocks.js';
import { chunkByStructure } from '../src/ingestion/chunk-structure.js';
import { parseDocument } from '../src/ingestion/parse.js';

const heading = (text: string): Block => ({ kind: 'heading', text });
const paragraph = (text: string): Block => ({ kind: 'paragraph', text });
const item = (text: string): Block => ({ kind: 'list_item', text });

/** A sentence of exactly `length` characters. */
const sentence = (word: string, length: number) => `${word} ${'x'.repeat(length - word.length - 2)}.`;

test('with headings: one chunk per section, and a title joins the first section', () => {
  const chunks = chunkByStructure(
    [
      heading('Remote Work Policy'),
      heading('1. Purpose'),
      paragraph('Why this policy exists.'),
      heading('2. Equipment'),
      paragraph('Employees are responsible for:'),
      item('- a quiet place to work'),
      item('- a stable internet connection'),
    ],
    { maxChars: 1200, minChars: 100 },
  );
  assert.deepEqual(chunks, [
    'Remote Work Policy\n1. Purpose\nWhy this policy exists.',
    '2. Equipment\nEmployees are responsible for:\n- a quiet place to work\n- a stable internet connection',
  ]);
});

test('a section too long for one chunk is split between paragraphs, and every part keeps the heading', () => {
  const [first, second, third] = [sentence('First', 90), sentence('Second', 90), sentence('Third', 90)];
  const chunks = chunkByStructure(
    [heading('Rules'), paragraph(first), paragraph(second), paragraph(third), heading('Contact'), paragraph('Ask HR.')],
    { maxChars: 200, minChars: 50 },
  );
  assert.deepEqual(chunks, [`Rules\n${first}\n${second}`, `Rules\n${third}`, 'Contact\nAsk HR.']);
  assert.ok(chunks.every((chunk) => chunk.length <= 200));
});

test('a paragraph too long for one chunk is split between sentences, never inside one', () => {
  const sentences = [sentence('One', 80), sentence('Two', 80), sentence('Three', 80), sentence('Four', 80)];
  const chunks = chunkByStructure(
    [heading('Rules'), paragraph(sentences.join(' ')), heading('Contact'), paragraph('Ask HR.')],
    { maxChars: 200, minChars: 50 },
  );
  assert.deepEqual(chunks, [
    `Rules\n${sentences[0]} ${sentences[1]}`,
    `Rules\n${sentences[2]} ${sentences[3]}`,
    'Contact\nAsk HR.',
  ]);
});

test('without headings: one chunk per paragraph, and a list stays with the paragraph that introduces it', () => {
  const [first, second] = [sentence('First', 120), sentence('Second', 120)];
  const chunks = chunkByStructure(
    [paragraph(first), paragraph('Before the laptop leaves the office, make sure that the following is true:'), item('- the disk is encrypted'), item('- the VPN client is installed'), paragraph(second)],
    { maxChars: 1200, minChars: 100 },
  );
  assert.deepEqual(chunks, [
    first,
    'Before the laptop leaves the office, make sure that the following is true:\n- the disk is encrypted\n- the VPN client is installed',
    second,
  ]);
});

test('without headings: a very short paragraph joins the next one, and at the end the one before', () => {
  const [first, second] = [sentence('First', 120), sentence('Second', 120)];
  const chunks = chunkByStructure(
    [paragraph('Please note:'), paragraph(first), paragraph(second), paragraph('Thank you.')],
    { maxChars: 1200, minChars: 100 },
  );
  assert.deepEqual(chunks, [`Please note:\n${first}`, `${second}\nThank you.`]);
});

test('a title with no other heading does not turn the whole document into one section', () => {
  const [first, second] = [sentence('First', 120), sentence('Second', 120)];
  const chunks = chunkByStructure([heading('Company Laptop Guidelines'), paragraph(first), paragraph(second)], {
    maxChars: 1200,
    minChars: 100,
  });
  assert.deepEqual(chunks, [`Company Laptop Guidelines\n${first}`, second]);
});

test('real files: no text is lost and no chunk is too long', async () => {
  const sizes = { maxChars: 1200, minChars: 100 };
  const expected = {
    'annual-leave-policy.pdf': 8, // one per numbered section
    'company-laptop-guidelines.pdf': 9, // no headings: by paragraph
    'remote-work-policy.docx': 7,
    'expense-claims-policy.docx': 3,
  };
  for (const [name, count] of Object.entries(expected)) {
    const buffer = await readFile(new URL(`./fixtures/${name}`, import.meta.url));
    const { blocks } = await parseDocument({ name, buffer });
    const chunks = chunkByStructure(blocks, sizes);

    assert.equal(chunks.length, count, name);
    assert.ok(chunks.every((chunk) => chunk.length > 0 && chunk.length <= sizes.maxChars), name);
    // Put back together, the chunks are the document: every block, once, in order.
    assert.equal(chunks.join('\n'), blocks.map((block) => block.text).join('\n'), name);
  }
});
