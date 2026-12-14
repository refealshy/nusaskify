// How well each chunking strategy finds the right text. 24 questions, none of them in
// the words of the documents, are asked over the four sample policies at once.
import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import type { ChunkJson, DocumentJson, Environment, FoundChunkJson } from './environment.js';

const FILES: [name: string, title: string][] = [
  ['annual-leave-policy.pdf', 'Annual Leave Policy'],
  ['remote-work-policy.docx', 'Remote Work Policy'],
  ['expense-claims-policy.docx', 'Expense Claims Policy'],
  ['company-laptop-guidelines.pdf', 'Company Laptop Guidelines'],
];

/** A question, and a few words from the sentence that answers it. */
const QUESTIONS: [question: string, answer: string][] = [
  ['How many vacation days do I get each year?', '14 days'],
  ['Can I take unused holiday into next year?', 'carry over up to 5'],
  ['How far ahead do I have to ask for two weeks off?', '4 weeks in advance'],
  ['What happens to my remaining leave if I resign?', 'employment ends, unused annual leave'],
  ['Can I take time off while I am still on probation?', 'Employees on probation build up leave'],
  ['Do public holidays use up my leave days?', 'not counted as annual leave'],
  ['Who can I ask about the leave rules?', 'Questions about this policy'],
  ['Can I work from home?', 'may work remotely'],
  ['Are interns allowed to work from home?', 'Interns and employees on probation are not eligible'],
  ['What hours must I be reachable when working from home?', '10:00 to 16:00'],
  ['Am I allowed to print confidential papers at home?', 'must not be printed at home'],
  ['How do I ask for a remote day?', 'Submit the request in the HR portal'],
  ['How often is the remote work policy reviewed?', 'every 12 months'],
  ['How much can I spend on a hotel per night?', '180 dollars'],
  ['What is the deadline for handing in an expense claim?', 'within 30 days'],
  ['What if I lost my receipt?', 'without a receipt are refused'],
  ['When do I get the money for my claim?', 'paid with the next salary'],
  ['How often do we get a new laptop?', 'replaced every 4 years'],
  ['Can I install my own programs on the work laptop?', 'software centre'],
  ['Can my kids use my work laptop?', 'Family members and friends'],
  ['What do I do when my laptop gets stolen on a trip?', 'Call the IT Service Desk within 24 hours'],
  ['Who pays when my laptop breaks?', 'pays for repairs'],
  ['Can I check in my laptop when I fly abroad?', 'hand luggage'],
  ['Can I get a second monitor for my home office?', 'second screen'],
];

const STRATEGIES = ['semantic', 'structure'] as const;

// A search returns 5 chunks unless told otherwise, so "among the 5 best" means: among
// the chunks an answer would be written from.
//
// Measured with qwen3-embedding:0.6b: the chunk with the answer came first for 21 of the
// 24 questions with the semantic chunks and for 22 with the structure chunks, and was
// among the first three for 23 and for 24. The limits are set below that on purpose:
// they are not a score to reach, they are there to notice when retrieval gets worse.
const AMONG_THE_BEST = 5;
const AT_LEAST_AMONG_THE_BEST = 22;
const AT_LEAST_FIRST = 18;

export function retrievalChecks({ api, store, reset }: Environment) {
  let docs: DocumentJson[];

  before(async () => {
    await reset();
    docs = [];
    for (const [name, title] of FILES) docs.push(await store(name, { title, version: '1', valid_from: '2026-01-01' }));
  });

  test('every answer is in one chunk, whichever way the document was cut', async () => {
    for (const strategy of STRATEGIES) {
      const contents: string[] = [];
      for (const doc of docs) {
        const res = await api('GET', `/api/documents/${doc.id}/chunks?strategy=${strategy}`);
        contents.push(...(res.body.chunks as ChunkJson[]).map((chunk) => chunk.content));
      }
      for (const [question, answer] of QUESTIONS) {
        assert.ok(
          contents.some((content) => content.includes(answer)),
          `no ${strategy} chunk holds "${answer}", the answer to "${question}"`,
        );
      }
    }
  });

  for (const strategy of STRATEGIES) {
    const name =
      `${strategy} chunks: the answer is among the ${AMONG_THE_BEST} best chunks for at least ${AT_LEAST_AMONG_THE_BEST} ` +
      `of the ${QUESTIONS.length} questions, and the best one for at least ${AT_LEAST_FIRST}`;
    test(name, async (t) => {
      let first = 0;
      let amongTheBest = 0;
      let scores = 0;
      const notFirst: string[] = [];

      for (const [question, answer] of QUESTIONS) {
        const res = await api('POST', '/api/search', {
          json: { question, document_ids: docs.map((doc) => doc.id), strategy, top_k: 20 },
        });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        const chunks: FoundChunkJson[] = res.body.chunks;
        const place = chunks.findIndex((chunk) => chunk.content.includes(answer)) + 1; // 0: not among the 20 best

        if (place === 1) first += 1;
        if (place >= 1 && place <= AMONG_THE_BEST) amongTheBest += 1;
        if (place >= 1) scores += chunks[place - 1].score;
        if (place !== 1) {
          const found = place === 0 ? 'not among the 20 best' : `place ${place} with score ${chunks[place - 1].score}`;
          const instead = `first came "${chunks[0].content.replace(/\s+/g, ' ').slice(0, 50)}..." with score ${chunks[0].score}`;
          notFirst.push(`"${question}": ${found}; ${instead}`);
        }
      }

      t.diagnostic(
        `the chunk with the answer: first for ${first} of ${QUESTIONS.length} questions, among the ${AMONG_THE_BEST} best for ${amongTheBest}; ` +
          `its mean score ${(scores / QUESTIONS.length).toFixed(3)}`,
      );
      for (const line of notFirst) t.diagnostic(line);
      assert.ok(amongTheBest >= AT_LEAST_AMONG_THE_BEST, `among the ${AMONG_THE_BEST} best for only ${amongTheBest} questions`);
      assert.ok(first >= AT_LEAST_FIRST, `first for only ${first} questions`);
    });
  }
}
