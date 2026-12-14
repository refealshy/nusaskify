// Semantic chunking: blocks -> pieces -> similarities -> chunks. No model is needed:
// the similarities are given directly, or come from a made-up embedding function.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import type { Block } from '../src/ingestion/blocks.js';
import {
  chunkBySemantics,
  cosineSimilarity,
  groupPieces,
  isDip,
  type Piece,
  splitIntoPieces,
} from '../src/ingestion/chunk-semantic.js';
import { chunkByStructure } from '../src/ingestion/chunk-structure.js';
import { parseDocument } from '../src/ingestion/parse.js';

const heading = (text: string): Block => ({ kind: 'heading', text });
const paragraph = (text: string): Block => ({ kind: 'paragraph', text });
const item = (text: string): Block => ({ kind: 'list_item', text });

/** A sentence of exactly `length` characters. */
const sentence = (word: string, length: number) => `${word} ${'x'.repeat(length - word.length - 2)}.`;
/** Pieces that continue one paragraph, so they are joined with spaces. */
const inline = (...texts: string[]): Piece[] => texts.map((text) => ({ text, newLine: false }));
const texts = (pieces: Piece[]) => pieces.map((piece) => piece.text);

const sizes = { maxChars: 1200, minChars: 100 };
const noMinimum = { maxChars: 1200, minChars: 0 };

// ---------- step 1: pieces

test('pieces: a paragraph gives its sentences, and a heading stays on top of the sentence after it', () => {
  const pieces = splitIntoPieces(
    [
      heading('Remote Work Policy'),
      heading('1. Purpose'),
      paragraph('This policy explains when employees may work remotely. It applies to every department of the company.'),
      heading('2. Equipment'),
      paragraph('The company provides a laptop and a headset for remote work.'),
    ],
    1200,
  );
  assert.deepEqual(pieces, [
    { text: 'Remote Work Policy\n1. Purpose\nThis policy explains when employees may work remotely.', newLine: true },
    { text: 'It applies to every department of the company.', newLine: false },
    { text: '2. Equipment\nThe company provides a laptop and a headset for remote work.', newLine: true },
  ]);
});

test('pieces: a list is one piece, together with the line that introduces it', () => {
  const pieces = splitIntoPieces(
    [
      paragraph('Employees must use the company VPN whenever they work outside the office.'),
      paragraph('Employees are responsible for:'),
      item('- a quiet place to work'),
      item('- a stable internet connection'),
      paragraph('Confidential documents must not be printed at home.'),
    ],
    1200,
  );
  assert.deepEqual(texts(pieces), [
    'Employees must use the company VPN whenever they work outside the office.',
    'Employees are responsible for:\n- a quiet place to work\n- a stable internet connection',
    'Confidential documents must not be printed at home.',
  ]);
  assert.ok(pieces.every((piece) => piece.newLine));
});

test('pieces: a heading ends a list, and a heading with a list under it tops that list', () => {
  const pieces = splitIntoPieces([item('- one'), item('- two'), heading('Next steps'), item('- three'), item('- four')], 1200);
  assert.deepEqual(texts(pieces), ['- one\n- two', 'Next steps\n- three\n- four']);
});

test('pieces: a sentence too short to compare joins its neighbour', () => {
  // The splitter stops after "Mr.", and "See No. 5." says little on its own.
  const split = splitIntoPieces(
    [paragraph('Requests go to Mr. Tan in the finance team. See No. 5. Late claims are refused without exception.')],
    1200,
  );
  assert.deepEqual(texts(split), [
    'Requests go to Mr. Tan in the finance team.',
    'See No. 5. Late claims are refused without exception.',
  ]);

  // At the end of a paragraph there is no next sentence: it joins the one before.
  const ending = splitIntoPieces([paragraph('Claims are paid with the next salary of the employee. No exceptions.')], 1200);
  assert.deepEqual(texts(ending), ['Claims are paid with the next salary of the employee. No exceptions.']);

  // A short paragraph stays a piece: it has no other sentence to join.
  assert.deepEqual(texts(splitIntoPieces([paragraph('Meals | 50 dollars')], 1200)), ['Meals | 50 dollars']);
});

test('pieces: headings with nothing under them are not lost', () => {
  const trailing = splitIntoPieces([paragraph(sentence('Alpha', 50)), heading('Appendix')], 1200);
  assert.deepEqual(texts(trailing), [`${sentence('Alpha', 50)}\nAppendix`]);

  assert.deepEqual(splitIntoPieces([heading('Only a title')], 1200), [{ text: 'Only a title', newLine: true }]);
  assert.deepEqual(splitIntoPieces([], 1200), []);
});

test('pieces: a piece longer than a chunk is cut, a list between its items and a sentence at spaces', () => {
  const items = ['- first item of the list', '- second item of a list', '- third item of the list'];
  const list = splitIntoPieces(items.map(item), 60);
  assert.deepEqual(texts(list), [`${items[0]}\n${items[1]}`, items[2]]);

  const long = 'Word '.repeat(40).trim(); // 199 characters, no sentence end to cut at
  const cut = splitIntoPieces([paragraph(long)], 60);
  assert.ok(cut.length >= 4);
  assert.ok(cut.every((piece) => piece.text.length <= 60));
  assert.equal(texts(cut).join(' '), long);
});

// ---------- step 3: similarity

test('cosine similarity: 1 for the same direction, 0 for unrelated, -1 for opposite', () => {
  assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.equal(cosineSimilarity([1, 0], [-1, 0]), -1);
  // The length of a vector does not matter, only its direction.
  assert.ok(Math.abs(cosineSimilarity([1, 2, 3], [2, 4, 6]) - 1) < 1e-12);
  assert.ok(Math.abs(cosineSimilarity([3, 4], [4, 3]) - 0.96) < 1e-12);
  assert.equal(cosineSimilarity([0, 0], [1, 0]), 0);
});

// ---------- step 4: where does the similarity drop?

test('a similarity is low where it dips: lower than the gap before and the gap after', () => {
  const dips = (similarities: number[]) => similarities.map((_, gap) => isDip(similarities, gap));

  assert.deepEqual(dips([0.8, 0.3, 0.7]), [false, true, false]);
  // Low, but next to a lower one: the drop is counted once, at its lowest point.
  assert.deepEqual(dips([0.9, 0.3, 0.2, 0.8]), [false, false, true, false]);
  // The same value in a text where everything scores lower is not a drop at all.
  assert.deepEqual(dips([0.2, 0.3, 0.25, 0.3]), [true, false, true, false]);
  // The first and the last gap have one neighbour only.
  assert.deepEqual(dips([0.2, 0.9]), [true, false]);
  assert.deepEqual(dips([0.9, 0.2]), [false, true]);
  // Nothing to compare with, or nothing lower than its neighbours.
  assert.deepEqual(dips([0.1]), [false]);
  assert.deepEqual(dips([0.5, 0.5, 0.5]), [false, false, false]);
});

test('grouping: a new chunk starts where the similarity dips', () => {
  const [a, b, c, d, e, f] = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot'].map((word) => sentence(word, 50));
  const chunks = groupPieces(inline(a, b, c, d, e, f), [0.8, 0.7, 0.2, 0.75, 0.8], noMinimum);
  assert.deepEqual(chunks, [`${a} ${b} ${c}`, `${d} ${e} ${f}`]);
});

test('grouping: without a dip the text stays one chunk, with the line breaks of the document', () => {
  const pieces: Piece[] = [
    { text: 'Travel policy\nFlights are booked by the travel desk.', newLine: true },
    { text: 'Economy class is the rule.', newLine: false },
    { text: '- trains for trips under 4 hours', newLine: true },
  ];
  assert.deepEqual(groupPieces(pieces, [0.5, 0.5], noMinimum), [
    'Travel policy\nFlights are booked by the travel desk. Economy class is the rule.\n- trains for trips under 4 hours',
  ]);
  assert.deepEqual(groupPieces(pieces.slice(0, 1), [], noMinimum), ['Travel policy\nFlights are booked by the travel desk.']);
  assert.deepEqual(groupPieces([], [], noMinimum), []);
});

test('grouping: a chunk that would become too long is closed, however similar the next piece is', () => {
  const pieces = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo'].map((word) => sentence(word, 50));
  // Two pieces and a space are 101 characters; a third would make 152.
  const chunks = groupPieces(inline(...pieces), [0.9, 0.9, 0.9, 0.9], { maxChars: 120, minChars: 0 });
  assert.deepEqual(chunks, [`${pieces[0]} ${pieces[1]}`, `${pieces[2]} ${pieces[3]}`, pieces[4]]);

  // The last chunk is short, but joining it to the one before would break the limit.
  const withMinimum = groupPieces(inline(...pieces), [0.9, 0.9, 0.9, 0.9], { maxChars: 120, minChars: 60 });
  assert.deepEqual(withMinimum, chunks);
});

test('grouping: a chunk too short to stand alone joins the neighbour it is more similar to', () => {
  const [a, b, e, f] = ['Alpha', 'Bravo', 'Echo', 'Foxtrot'].map((word) => sentence(word, 60));
  const [c, d] = ['Charlie', 'Delta'].map((word) => sentence(word, 20));
  const pieces = inline(a, b, c, d, e, f);
  const limits = { maxChars: 1200, minChars: 50 };

  // Dips on both sides of "c d" (41 characters): it is closer to what follows.
  assert.deepEqual(groupPieces(pieces, [0.9, 0.3, 0.8, 0.5, 0.9], limits), [`${a} ${b}`, `${c} ${d} ${e} ${f}`]);
  // The same text with the similarities the other way round: closer to what came before.
  assert.deepEqual(groupPieces(pieces, [0.9, 0.5, 0.8, 0.3, 0.9], limits), [`${a} ${b} ${c} ${d}`, `${e} ${f}`]);
  // Without a minimum size it stays a chunk of its own.
  assert.deepEqual(groupPieces(pieces, [0.9, 0.3, 0.8, 0.5, 0.9], noMinimum), [`${a} ${b}`, `${c} ${d}`, `${e} ${f}`]);

  // A short chunk at the start or at the end has one neighbour to join.
  assert.deepEqual(groupPieces(inline(c, a, b), [0.2, 0.9], limits), [`${c} ${a} ${b}`]);
  assert.deepEqual(groupPieces(inline(a, b, c), [0.9, 0.2], limits), [`${a} ${b} ${c}`]);
});

// ---------- the four steps together

/** A made-up embedding: one direction per topic word, so that same topic = similarity 1, other topic = 0. */
const topicEmbedding = (topics: string[]) => {
  const calls: string[][] = [];
  const embed = async (input: string[]) => {
    calls.push(input);
    return input.map((text) => topics.map((topic) => (text.toLowerCase().includes(topic) ? 1 : 0)));
  };
  return { embed, calls };
};

test('semantic chunking cuts one long paragraph where its topic changes; structure-based chunking cannot', async () => {
  const leave = [
    'Full-time employees are entitled to 14 days of paid annual leave per year.',
    'Unused leave of up to 5 days can be carried over to the next year.',
    'Requests for leave are approved by the line manager.',
  ];
  const laptop = [
    'Every employee receives a company laptop on the first day.',
    'A laptop is replaced after 4 years of use.',
    'A lost laptop must be reported to the IT Service Desk within 24 hours.',
  ];
  const expenses = [
    'Travel expenses are claimed with the original receipts.',
    'An expense claim must be handed in within 30 days.',
  ];
  // One paragraph, no heading, no line break: the layout says nothing about the three topics.
  const blocks = [paragraph([...leave, ...laptop, ...expenses].join(' '))];
  const { embed, calls } = topicEmbedding(['leave', 'laptop', 'expense']);

  const chunks = await chunkBySemantics(blocks, sizes, embed);

  assert.deepEqual(chunks, [leave.join(' '), laptop.join(' '), expenses.join(' ')]);
  assert.deepEqual(calls, [[...leave, ...laptop, ...expenses]], 'every piece is embedded, in one call');
  assert.deepEqual(chunkByStructure(blocks, sizes), [blocks[0].text]);
});

test('semantic chunking of an empty document gives no chunks and embeds nothing', async () => {
  const { embed, calls } = topicEmbedding(['leave']);
  assert.deepEqual(await chunkBySemantics([], sizes, embed), []);
  assert.deepEqual(calls, []);
});

test('sample files: semantic chunks hold the whole text once, in order, within the size limit', async () => {
  // Any similarities must give this result, so the vectors only need to differ from text to text.
  const embed = async (input: string[]) => input.map((text) => [text.length % 7, text.charCodeAt(0) % 5, text.length % 3, 1]);
  const oneLine = (chunks: string[]) => chunks.join(' ').replace(/\s+/g, ' ');

  for (const name of [
    'annual-leave-policy.pdf',
    'company-laptop-guidelines.pdf',
    'remote-work-policy.docx',
    'expense-claims-policy.docx',
  ]) {
    const buffer = await readFile(new URL(`./fixtures/${name}`, import.meta.url));
    const { blocks } = await parseDocument({ name, buffer });

    const semantic = await chunkBySemantics(blocks, sizes, embed);

    assert.ok(semantic.length >= 2, `${name}: ${semantic.length} chunks`);
    assert.ok(semantic.every((chunk) => chunk.length <= sizes.maxChars && chunk.trim() !== ''), name);
    // Structure-based chunking of these files repeats no heading, so both hold the same text.
    assert.equal(oneLine(semantic), oneLine(chunkByStructure(blocks, sizes)), name);
  }
});
