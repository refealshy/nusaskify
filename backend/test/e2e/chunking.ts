// The two chunking strategies side by side: what is stored for each, and how search uses them.
import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import {
  type ChunkJson,
  type DocumentJson,
  type Environment,
  type FoundChunkJson,
  OTHER_TENANT,
  type RequestOptions,
  SETTINGS,
} from './environment.js';
import { bestFirst, cosine, oneLine, QUESTION_PREFIX, range } from './helpers.js';

// The sample files. How many structure chunks each gives is fixed by its headings and
// paragraphs. How many semantic chunks it gives depends on the embedding model, so the
// checks below do not count on a number for those.
const FILES = [
  { name: 'annual-leave-policy.pdf', title: 'Annual Leave Policy', structure: 8 },
  { name: 'remote-work-policy.docx', title: 'Remote Work Policy', structure: 7 },
  { name: 'expense-claims-policy.docx', title: 'Expense Claims Policy', structure: 3 },
  { name: 'company-laptop-guidelines.pdf', title: 'Company Laptop Guidelines', structure: 9 },
];
const LEAVE_QUESTION = 'How many days of annual leave do employees get per year?';

// it-security-handbook.docx is a title and ONE paragraph of 2,782 characters that goes
// through four topics. These are the words each topic opens with, in order.
const HANDBOOK_TOPICS = [
  'Every employee signs in with a personal account', // 1: passwords
  'Most attacks on the company start with an email', // 2: suspicious emails
  'Visitors register at the front desk', // 3: visitors
  'Employees who travel for work take only', // 4: travel
];

/**
 * Which of the handbook's topics each chunk holds text of, for example [[1], [1, 2], [2]].
 * The chunks are consecutive pieces of one text, so a chunk covers every topic from the
 * one its first character is in to the one its last character is in.
 */
function topicsOfChunks(chunks: ChunkJson[]): number[][] {
  const texts = chunks.map((chunk) => oneLine([chunk.content]));
  const whole = texts.join(' ');
  const starts = HANDBOOK_TOPICS.map((opening) => whole.indexOf(opening));
  assert.ok(
    starts.every((start) => start >= 0),
    'the handbook does not hold the opening words of its four topics',
  );
  // The title, before the first topic, counts as part of it.
  const topicAt = (position: number) => Math.max(1, starts.filter((start) => start <= position).length);

  let position = 0;
  return texts.map((text) => {
    const first = topicAt(position);
    const last = topicAt(position + text.length - 1);
    position += text.length + 1;
    return range(last - first + 1).map((i) => first + i);
  });
}

export function chunkingChecks({ api, upload, sql, reset, fixture, embed }: Environment) {
  const docs: Record<string, DocumentJson> = {};
  const idOf = (name: string) => docs[name].id;
  let leaveV2: DocumentJson;

  const chunksOf = async (id: number, strategy?: 'structure' | 'semantic'): Promise<ChunkJson[]> =>
    (await api('GET', `/api/documents/${id}/chunks${strategy ? `?strategy=${strategy}` : ''}`)).body.chunks;
  const contents = (chunks: { content: string }[]) => chunks.map((chunk) => chunk.content);
  const semanticTexts = async (name: string) => contents(await chunksOf(idOf(name), 'semantic'));
  const search = (body: Record<string, unknown>, options: RequestOptions = {}) => api('POST', '/api/search', { ...options, json: body });
  const uploadFixture = async (name: string, fields: Record<string, string>) =>
    upload(fields, { name, content: await fixture(name) });

  before(reset);

  describe('every upload is chunked in both ways', () => {
    for (const { name, title, structure } of FILES) {
      test(`${name}: ${structure} structure chunks, and its semantic chunks`, async (t) => {
        const res = await uploadFixture(name, { title, version: '1', valid_from: '2026-01-01' });
        assert.equal(res.status, 201, JSON.stringify(res.body));
        docs[name] = res.body.document;
        const counts = docs[name].chunk_counts;
        assert.equal(counts.structure, structure);
        assert.ok(counts.semantic >= 1);
        t.diagnostic(`${res.ms} ms: ${counts.semantic} semantic chunks`);
      });
    }
  });

  describe('the semantic chunks', () => {
    for (const { name } of FILES) {
      test(`${name}: numbered in order, none empty, none over ${SETTINGS.chunkMaxChars} characters, no vectors in the response`, async (t) => {
        const semantic = await chunksOf(idOf(name), 'semantic');
        assert.equal(semantic.length, docs[name].chunk_counts.semantic);
        semantic.forEach((chunk, i) => {
          assert.deepEqual([chunk.strategy, chunk.chunk_index], ['semantic', i]);
          assert.ok(chunk.content.trim() !== '', `chunk ${i} is empty`);
          assert.ok(chunk.content.length <= SETTINGS.chunkMaxChars, `chunk ${i} has ${chunk.content.length} characters`);
          assert.deepEqual(Object.keys(chunk), ['id', 'strategy', 'chunk_index', 'content']);
        });
        t.diagnostic(`sizes: ${semantic.map((chunk) => chunk.content.length).join(' ')}`);
      });

      test(`${name}: both strategies hold the same text, nothing lost and nothing twice`, async () => {
        const semantic = oneLine(contents(await chunksOf(idOf(name), 'semantic')));
        const structure = oneLine(contents(await chunksOf(idOf(name), 'structure')));
        assert.equal(semantic, structure);
      });
    }

    test('the chunks endpoint without a filter returns both sets', async () => {
      const leave = docs['annual-leave-policy.pdf'];
      const all = await chunksOf(leave.id);
      assert.equal(all.length, 8 + leave.chunk_counts.semantic);
      assert.equal(all.filter((chunk) => chunk.strategy === 'semantic').length, leave.chunk_counts.semantic);
    });

    test('a heading stays on top of its text', async () => {
      const texts = await semanticTexts('annual-leave-policy.pdf');
      assert.ok(
        texts.some((text) => text.includes('2. Entitlement\nFull-time employees')),
        JSON.stringify(texts),
      );
    });

    test('a list stays whole, with the line that introduces it', async () => {
      const list =
        'Employees are responsible for:\n- a quiet place to work\n- a stable internet connection\n- keeping their screen out of sight of other people';
      const texts = await semanticTexts('remote-work-policy.docx');
      assert.ok(
        texts.some((text) => text.includes(list)),
        JSON.stringify(texts),
      );
    });

    test('numbered steps stay together', async () => {
      const steps =
        'To claim an expense:\n1. Keep the original receipt\n2. Fill in the claim form within 30 days of the expense\n3. Send both to the finance team';
      const texts = await semanticTexts('expense-claims-policy.docx');
      assert.ok(
        texts.some((text) => text.includes(steps)),
        JSON.stringify(texts),
      );
    });

    test('numbered steps that were guessed from the lines of a PDF stay together too', async () => {
      const steps = /To report a lost or stolen laptop:\n1\. Call[^\n]+\n2\. Change[^\n]+\n3\. File/;
      const texts = await semanticTexts('company-laptop-guidelines.pdf');
      assert.ok(
        texts.some((text) => steps.test(text)),
        JSON.stringify(texts),
      );
    });
  });

  describe('the stored vectors', () => {
    test('in the database: 27 structure chunks and the semantic ones, every vector of 1024 numbers and of length 1', async () => {
      const rows = await sql(
        `SELECT strategy, count(*)::int AS chunks, min(vector_dims(embedding)) AS shortest, max(vector_dims(embedding)) AS longest,
                bool_and(abs(vector_norm(embedding) - 1) < 0.001) AS length_one
         FROM chunks GROUP BY strategy ORDER BY strategy`,
      );
      const semantic = Object.values(docs).reduce((sum, doc) => sum + doc.chunk_counts.semantic, 0);
      assert.deepEqual(rows, [
        { strategy: 'semantic', chunks: semantic, shortest: 1024, longest: 1024, length_one: true },
        { strategy: 'structure', chunks: 8 + 7 + 3 + 9, shortest: 1024, longest: 1024, length_one: true },
      ]);
    });

    test('each stored vector is the embedding of its own chunk text', async (t) => {
      const stored = await sql<{ content: string; vector: string }>(
        'SELECT content, embedding::text AS vector FROM chunks WHERE document_id = $1 ORDER BY strategy, chunk_index',
        [idOf('remote-work-policy.docx')],
      );
      const fresh = await embed(stored.map((row) => row.content));
      const lowest = Math.min(...stored.map((row, i) => cosine(JSON.parse(row.vector), fresh[i])));
      assert.ok(lowest > 0.999, `lowest similarity ${lowest}`);
      t.diagnostic(`${stored.length} chunks of one document embedded again: lowest similarity ${lowest.toFixed(5)}`);
    });
  });

  describe('the same file again', () => {
    test('version 2 of the same file gets the same semantic chunks', async () => {
      const res = await uploadFixture('annual-leave-policy.pdf', { title: 'Annual Leave Policy', version: '2', valid_from: '2026-06-01' });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      leaveV2 = res.body.document;
      assert.deepEqual(contents(await chunksOf(leaveV2.id, 'semantic')), await semanticTexts('annual-leave-policy.pdf'));
    });

    test('and version 1 is now expired, with its chunks of both strategies kept', async () => {
      const leave = docs['annual-leave-policy.pdf'];
      const listed: DocumentJson[] = (await api('GET', '/api/documents')).body.documents;
      assert.equal(listed.find((doc) => doc.id === leave.id)?.status, 'expired');
      assert.equal((await chunksOf(leave.id)).length, 8 + leave.chunk_counts.semantic);
    });
  });

  describe('search uses one set of chunks', () => {
    let ids: number[]; // the four documents in effect
    let semanticIds: Set<number>; // the ids of their chunks, per strategy
    let structureIds: Set<number>;
    let bySemantic: FoundChunkJson[];
    let byStructure: FoundChunkJson[];
    let defaultLogId: number;

    before(async () => {
      ids = [leaveV2.id, idOf('remote-work-policy.docx'), idOf('expense-claims-policy.docx'), idOf('company-laptop-guidelines.pdf')];
      const chunkIds = async (strategy: string) =>
        new Set(
          (await sql<{ id: number }>('SELECT id FROM chunks WHERE strategy = $1 AND document_id = ANY ($2::int[])', [strategy, ids])).map(
            (row) => row.id,
          ),
        );
      semanticIds = await chunkIds('semantic');
      structureIds = await chunkIds('structure');
    });

    test('without a strategy, search uses the semantic chunks', async () => {
      const res = await search({ question: LEAVE_QUESTION, document_ids: ids });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      bySemantic = res.body.chunks;
      defaultLogId = res.body.log_id;
      assert.deepEqual([res.body.strategy, bySemantic.length], ['semantic', Math.min(5, semanticIds.size)]);
      assert.ok(bySemantic.every((chunk) => semanticIds.has(chunk.id)));
    });

    test('with strategy "structure", it uses the structure chunks', async () => {
      const res = await search({ question: LEAVE_QUESTION, document_ids: ids, strategy: 'structure' });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      byStructure = res.body.chunks;
      assert.deepEqual([res.body.strategy, byStructure.length], ['structure', 5]);
      assert.ok(byStructure.every((chunk) => structureIds.has(chunk.id)));
    });

    test('both find the entitlement section of the leave policy first', (t) => {
      for (const [best] of [bySemantic, byStructure]) {
        assert.equal(best.document_id, leaveV2.id);
        assert.ok(best.content.includes('14 days'), best.content);
      }
      t.diagnostic(`score ${bySemantic[0].score} with the semantic chunk, ${byStructure[0].score} with the structure chunk`);
    });

    test('top_k 20 over all selected documents: every semantic chunk up to 20, none twice, best first', async () => {
      const res = await search({ question: LEAVE_QUESTION, document_ids: ids, strategy: 'semantic', top_k: 20 });
      const chunks: FoundChunkJson[] = res.body.chunks;
      assert.equal(chunks.length, Math.min(20, semanticIds.size));
      assert.equal(new Set(chunks.map((chunk) => chunk.id)).size, chunks.length);
      assert.ok(chunks.every((chunk) => semanticIds.has(chunk.id)));
      assert.ok(bestFirst(chunks));
    });

    test('top_k 20 with 27 structure chunks to choose from: 20', async () => {
      const res = await search({ question: LEAVE_QUESTION, document_ids: ids, strategy: 'structure', top_k: 20 });
      const chunks: FoundChunkJson[] = res.body.chunks;
      assert.equal(chunks.length, 20);
      assert.ok(chunks.every((chunk) => structureIds.has(chunk.id)));
    });

    test('the expired version is skipped among the semantic chunks as well', async () => {
      const res = await search({ question: LEAVE_QUESTION, document_ids: [idOf('annual-leave-policy.pdf'), leaveV2.id], top_k: 20 });
      const chunks: FoundChunkJson[] = res.body.chunks;
      assert.equal(chunks.length, leaveV2.chunk_counts.semantic);
      assert.ok(chunks.every((chunk) => chunk.document_id === leaveV2.id && chunk.document_version === 2));
    });

    test('another tenant gets none of them', async () => {
      const res = await search({ question: LEAVE_QUESTION, document_ids: ids }, { tenant: OTHER_TENANT });
      assert.deepEqual([res.status, res.body.chunks], [200, []]);
    });

    test('semantic search: the ids and scores equal cosine similarity worked out outside the database', async () => {
      const [question] = await embed([QUESTION_PREFIX + LEAVE_QUESTION]);
      const stored = await sql<{ id: number; vector: string }>(
        "SELECT id, embedding::text AS vector FROM chunks WHERE strategy = 'semantic' AND document_id = ANY ($1::int[])",
        [ids],
      );
      const byHand = stored
        .map((row) => ({ id: row.id, score: cosine(question, JSON.parse(row.vector)) }))
        .sort((a, b) => b.score - a.score)
        .slice(0, bySemantic.length);
      assert.deepEqual(
        byHand.map((hit) => hit.id),
        bySemantic.map((chunk) => chunk.id),
      );
      byHand.forEach((hit, i) => {
        assert.ok(Math.abs(hit.score - bySemantic[i].score) < 0.0005, `chunk ${hit.id}: ${hit.score} by hand, ${bySemantic[i].score} from the API`);
      });
    });

    test('the query log records the strategy that was used', async () => {
      const [log] = await sql('SELECT strategy, retrieved_chunk_ids FROM query_logs WHERE id = $1', [defaultLogId]);
      assert.deepEqual(log, { strategy: 'semantic', retrieved_chunk_ids: bySemantic.map((chunk) => chunk.id) });
    });
  });

  describe('a document without structure: a title and one long paragraph on four topics', () => {
    let handbook: DocumentJson;
    let semantic: ChunkJson[];
    let structure: ChunkJson[];

    test('is cut into more chunks by meaning than by size', async (t) => {
      const res = await uploadFixture('it-security-handbook.docx', { title: 'IT Security Handbook', version: '1', valid_from: '2026-01-01' });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      handbook = res.body.document;
      semantic = await chunksOf(handbook.id, 'semantic');
      structure = await chunksOf(handbook.id, 'structure');
      // With nothing to go by but the size limit, the paragraph is cut into three.
      assert.equal(structure.length, 3);
      assert.ok(semantic.length > structure.length, `${semantic.length} semantic chunks`);
      t.diagnostic(`${res.ms} ms`);
      t.diagnostic(`sizes cut by size:    ${structure.map((chunk) => chunk.content.length).join(' ')}`);
      t.diagnostic(`sizes cut by meaning: ${semantic.map((chunk) => chunk.content.length).join(' ')}`);
    });

    test('both sets hold the whole text', () => {
      assert.equal(oneLine(contents(semantic)), oneLine(contents(structure)));
    });

    test('chunks cut by meaning mix topics less often than chunks cut by size', (t) => {
      const bySize = topicsOfChunks(structure);
      const byMeaning = topicsOfChunks(semantic);
      const mixed = (topics: number[][]) => topics.filter((ofChunk) => ofChunk.length > 1).length;
      t.diagnostic(`topics per chunk cut by size:    ${bySize.map((ofChunk) => ofChunk.join('+')).join(' | ')}`);
      t.diagnostic(`topics per chunk cut by meaning: ${byMeaning.map((ofChunk) => ofChunk.join('+')).join(' | ')}`);
      assert.ok(mixed(bySize) > 0, 'a cut by size is expected to run across the border between two topics');
      assert.ok(
        mixed(byMeaning) / byMeaning.length < mixed(bySize) / bySize.length,
        `chunks that mix topics: ${mixed(byMeaning)} of ${byMeaning.length} cut by meaning, ${mixed(bySize)} of ${bySize.length} cut by size`,
      );
    });

    test('a question about one topic gets a chunk about that topic', async (t) => {
      const questions: [question: string, topic: number][] = [
        ['How often do I have to change my password?', 1],
        ['What should I do with an email that looks suspicious?', 2],
        ['May I hold the door open for someone I do not know?', 3],
        ['Can I charge my phone at a USB port in the airport?', 4],
      ];
      /** The best chunk for the question among one set of chunks: its score, and the topics it holds text of. */
      async function bestChunk(question: string, strategy: 'structure' | 'semantic', chunks: ChunkJson[]) {
        const res = await search({ question, document_ids: [handbook.id], strategy, top_k: 1 });
        const [best] = res.body.chunks as FoundChunkJson[];
        const topics = topicsOfChunks(chunks)[chunks.findIndex((chunk) => chunk.id === best.id)];
        return { score: best.score, topics };
      }

      for (const [question, topic] of questions) {
        const byMeaning = await bestChunk(question, 'semantic', semantic);
        const bySize = await bestChunk(question, 'structure', structure);
        t.diagnostic(
          `"${question}" (topic ${topic}): cut by meaning, the best chunk is about topic ${byMeaning.topics.join('+')} and scores ${byMeaning.score}; ` +
            `cut by size, about topic ${bySize.topics.join('+')} and scores ${bySize.score}`,
        );
        assert.ok(byMeaning.topics.includes(topic), `"${question}": the best chunk cut by meaning is about topic ${byMeaning.topics.join('+')}`);
        assert.ok(bySize.topics.includes(topic), `"${question}": the best chunk cut by size is about topic ${bySize.topics.join('+')}`);
      }
    });
  });

  describe('a long document: 80 paragraphs, 56,000 characters', () => {
    let handbook: DocumentJson;

    test('is stored whole, every chunk within the size limit', async (t) => {
      const res = await uploadFixture('large-handbook.docx', { title: 'Large Handbook', version: '1', valid_from: '2026-01-01' });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      handbook = res.body.document;
      const { structure, semantic } = handbook.chunk_counts;
      assert.equal(structure, 80); // one per paragraph
      const [stored] = await sql('SELECT count(*)::int AS chunks, max(length(content)) AS longest FROM chunks WHERE document_id = $1', [
        handbook.id,
      ]);
      assert.equal(stored.chunks, structure + semantic);
      assert.ok(stored.longest <= SETTINGS.chunkMaxChars, `the longest chunk has ${stored.longest} characters`);
      assert.equal(
        oneLine(contents(await chunksOf(handbook.id, 'semantic'))),
        oneLine(contents(await chunksOf(handbook.id, 'structure'))),
      );
      t.diagnostic(`${res.ms} ms: ${structure} structure chunks, ${semantic} semantic chunks`);
    });

    test('and a question finds the sentence that answers it', async () => {
      const res = await search({ question: 'Can I charge my phone at a USB port in the airport?', document_ids: [handbook.id], top_k: 1 });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.ok(res.body.chunks[0].content.includes('public USB port'), res.body.chunks[0].content);
    });
  });

  describe('delete', () => {
    test('removes the chunks of both strategies', async () => {
      const laptop = docs['company-laptop-guidelines.pdf'];
      const chunksOfIt = async () =>
        (await sql<{ n: number }>('SELECT count(*)::int AS n FROM chunks WHERE document_id = $1', [laptop.id]))[0].n;
      const chunksBefore = await chunksOfIt();
      assert.equal((await api('DELETE', `/api/documents/${laptop.id}`)).status, 204);
      assert.deepEqual([chunksBefore, await chunksOfIt()], [9 + laptop.chunk_counts.semantic, 0]);
    });

    test('no chunk is left without a document, and no document has only one set of chunks', async () => {
      const [orphans] = await sql(
        'SELECT count(*)::int AS n FROM chunks c WHERE NOT EXISTS (SELECT 1 FROM documents d WHERE d.id = c.document_id)',
      );
      const oneSided = await sql(
        `SELECT d.id FROM documents d
         WHERE NOT EXISTS (SELECT 1 FROM chunks c WHERE c.document_id = d.id AND c.strategy = 'semantic')
            OR NOT EXISTS (SELECT 1 FROM chunks c WHERE c.document_id = d.id AND c.strategy = 'structure')`,
      );
      assert.deepEqual({ orphans: orphans.n, oneSided }, { orphans: 0, oneSided: [] });
    });
  });
}
