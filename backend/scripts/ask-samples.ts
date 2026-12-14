// Asks every question of the sample set (samples/questions.json) through the API and
// reports what came back, so that a wrong answer can be traced to where it went wrong:
//
//   1. Retrieval (POST /api/search, once per way of chunking): at which place is the
//      chunk that holds the answer?
//   2. Answers (POST /api/ask): right, wrong, or "not enough information"? When wrong:
//      was the right chunk missing (retrieval), or was it there and the chat model still
//      got it wrong (generation)?
//   3. Filters: no question may get a chunk of another tenant, of a document that was
//      not selected, or of an expired version.
//
//   pnpm samples:questions                         every question
//   pnpm samples:questions --only other-tenant     one scenario
//   pnpm samples:questions --strategy structure    answers from the structure-based chunks
//   pnpm samples:questions --top-k 3
//
// The documents must be loaded first (pnpm samples:load). API_URL says where the API is.
// The run ends with exit code 1 when a filter let something through; a wrong answer is
// a measurement, not a failure of the run.
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { API_URL, api, type DocumentJson, failure, findSamples, type FoundChunk, readManifest, run, SAMPLES_DIR, type SampleDocument, table } from './samples.js';

const STRATEGIES = ['structure', 'semantic'] as const;
type Strategy = (typeof STRATEGIES)[number];

type Scenario = { title: string; assignment: string };
type Question = {
  scenario: string;
  tenant: string;
  /** "own": every sample document of the tenant; "every-tenant": those of all tenants; or keys from the manifest. */
  documents: 'own' | 'every-tenant' | string[];
  question: string;
  expect: 'answer' | 'no-answer';
  /** For "answer": a piece of text from each chunk the answer needs, and the document it is in. */
  find?: { in: string; text: string }[];
  /** For "answer": patterns a right answer matches, and patterns it does not match. */
  answer?: string[];
  not_answer?: string[];
  note?: string;
};

type Citation = { chunk_id: number; document_title: string; document_version: number; chunk_index: number };
type AskResult = {
  status: 'answered' | 'not_enough_info';
  reason: string | null;
  answer: string | null;
  citations: Citation[];
  chunks: FoundChunk[];
  chunks_in_prompt: number;
};

/** Where an answer went wrong. "retrieval": the right chunk did not reach the chat model. "generation": it did. */
type Verdict = { ok: boolean; stage?: 'retrieval' | 'generation'; text: string };

run(async () => {
  const { values } = parseArgs({
    options: {
      only: { type: 'string' },
      strategy: { type: 'string', default: 'semantic' },
      'top-k': { type: 'string', default: '5' },
    },
  });
  const askStrategy = values.strategy as Strategy;
  if (!STRATEGIES.includes(askStrategy)) throw new Error(`--strategy must be one of: ${STRATEGIES.join(', ')}`);
  const topK = Number(values['top-k']);
  if (!Number.isInteger(topK) || topK < 1 || topK > 20) throw new Error('--top-k must be a whole number from 1 to 20');

  const manifest = await readManifest();
  const { scenarios, questions: allQuestions } = await readQuestions(manifest);
  if (values.only && !scenarios[values.only]) throw new Error(`--only must be one of: ${Object.keys(scenarios).join(', ')}`);
  const questions = allQuestions.filter((question) => !values.only || question.scenario === values.only);

  const loaded = await findSamples(manifest);
  const missing = manifest.filter((sample) => !loaded.has(sample.key));
  if (missing.length > 0) {
    throw new Error(`Not loaded: ${missing.map((sample) => `${sample.title} v${sample.version} (${sample.tenant})`).join(', ')}. Run "pnpm samples:load" first.`);
  }
  const idOf = (key: string) => (loaded.get(key) as DocumentJson).id;
  const sampleById = new Map(manifest.map((sample) => [idOf(sample.key), sample]));

  console.log(`NUSAskify sample set: ${manifest.length} documents, ${questions.length} questions. API ${API_URL}, top ${topK} chunks per question.\n`);
  console.log(
    table([
      ['document', 'tenant', 'status', 'chunks: structure', 'semantic'],
      ...manifest.map((sample) => {
        const document = loaded.get(sample.key) as DocumentJson;
        return [`${sample.title} v${sample.version}`, sample.tenant, document.status, document.chunk_counts.structure, document.chunk_counts.semantic];
      }),
    ]),
  );

  // ---------------------------------------------------------------- ask everything

  const leaks: string[] = []; // chunks that a filter should have kept out
  const badCitations: string[] = []; // citations of a chunk that was not retrieved
  let chunksSeen = 0;

  /** The chunks that came back for a question must be the tenant's own, selected, and not expired. */
  function checkFilters(question: Question, selected: Set<number>, chunks: FoundChunk[], call: string) {
    for (const chunk of chunks) {
      chunksSeen += 1;
      const sample = sampleById.get(chunk.document_id);
      const what = `${call} "${question.question}" (${question.tenant}) got chunk ${chunk.id} of "${chunk.document_title}" v${chunk.document_version}`;
      if (sample && sample.tenant !== question.tenant) leaks.push(`${what}: another tenant's (${sample.tenant})`);
      else if (!selected.has(chunk.document_id)) leaks.push(`${what}: that document was not selected`);
      else if (sample?.expired) leaks.push(`${what}: an expired version`);
    }
  }

  const results: {
    question: Question;
    /** Per way of chunking: the retrieved chunks, and the place of each expected chunk (null: not retrieved). */
    search: Record<Strategy, { chunks: FoundChunk[]; places: (number | null)[] }>;
    ask: AskResult;
    verdict: Verdict;
  }[] = [];

  process.stdout.write('\nAsking');
  for (const question of questions) {
    const ids = selectedIds(question, manifest).map(idOf);
    const selected = new Set(ids);
    const body = { question: question.question, document_ids: ids, top_k: topK };
    const placesIn = (chunks: FoundChunk[]) => (question.find ?? []).map(({ in: key, text }) => placeOf(text, idOf(key), chunks));

    const search = {} as Record<Strategy, { chunks: FoundChunk[]; places: (number | null)[] }>;
    for (const strategy of STRATEGIES) {
      const res = await api('POST', '/api/search', { tenant: question.tenant, json: { ...body, strategy } });
      if (res.status !== 200) throw failure(`Searching for "${question.question}"`, res);
      const chunks: FoundChunk[] = res.body.chunks;
      checkFilters(question, selected, chunks, 'search');
      search[strategy] = { chunks, places: placesIn(chunks) };
    }

    const res = await api('POST', '/api/ask', { tenant: question.tenant, json: { ...body, strategy: askStrategy } });
    if (res.status !== 200) throw failure(`Asking "${question.question}"`, res);
    const ask: AskResult = res.body;
    checkFilters(question, selected, ask.chunks, 'ask');
    const retrieved = new Set(ask.chunks.map((chunk) => chunk.id));
    for (const citation of ask.citations) {
      if (!retrieved.has(citation.chunk_id)) badCitations.push(`"${question.question}" cites chunk ${citation.chunk_id}, which was not retrieved`);
    }

    results.push({ question, search, ask, verdict: judge(question, ask, placesIn(ask.chunks)) });
    process.stdout.write('.');
  }
  console.log(' done.');

  // ---------------------------------------------------------------- 1. retrieval

  const withAnswer = results.filter((result) => result.question.expect === 'answer');
  if (withAnswer.length > 0) {
    // One line per chunk to find: a question that needs two chunks has two lines.
    const targets = withAnswer.flatMap((result) =>
      (result.question.find ?? []).map(({ text }, i) => ({
        result,
        text,
        place: { structure: result.search.structure.places[i], semantic: result.search.semantic.places[i] },
      })),
    );
    const cell = (result: (typeof results)[number], strategy: Strategy, place: number | null) => {
      const { chunks } = result.search[strategy];
      return place === null ? `-  (best ${score(chunks[0]?.score)})` : `${place}  ${score(chunks[place - 1].score)}`;
    };
    console.log(`\n== 1. Retrieval (POST /api/search): at which place is the chunk that holds the answer? ==`);
    console.log(`${withAnswer.length} questions that have an answer, ${targets.length} chunks to find. Place and score, per way of chunking; "-" is not in the top ${topK}.\n`);
    console.log(
      table([
        ['structure', 'semantic', 'question / the text to find'],
        ...targets.map(({ result, text, place }) => [
          cell(result, 'structure', place.structure),
          cell(result, 'semantic', place.semantic),
          `${result.question.question}  /  "${shorten(text, 50)}"`,
        ]),
      ]),
    );

    // Counted per question. A question that needs two chunks has them "at the top" when
    // they hold the first two places: only one chunk can be first.
    const count = (strategy: Strategy, within: (needed: number) => number) =>
      withAnswer.filter(({ search }) => search[strategy].places.every((place) => (place ?? Infinity) <= within(search[strategy].places.length))).length;
    const meanScore = (strategy: Strategy) => {
      const scores = targets.flatMap(({ result, place }) => (place[strategy] === null ? [] : [result.search[strategy].chunks[(place[strategy] as number) - 1].score]));
      return scores.length === 0 ? '-' : (scores.reduce((sum, each) => sum + each, 0) / scores.length).toFixed(3);
    };
    const of = (n: number) => `${n} of ${withAnswer.length}`;
    const row = (what: string, within: (needed: number) => number) => [what, of(count('structure', within)), of(count('semantic', within))];
    console.log(
      `\n${table([
        ['questions for which', 'structure', 'semantic'],
        row('the chunks that hold the answer are at the top', (needed) => needed),
        ...(topK > 3 ? [row('... are in the top 3', () => 3)] : []),
        row(`... are in the top ${topK}`, () => topK),
        ['mean score of a chunk that holds the answer', meanScore('structure'), meanScore('semantic')],
      ])}`,
    );
  }

  // The top 3 of the questions that are worded differently: what the search sees when the words do not match.
  const reworded = results.filter((result) => result.question.scenario === 'worded-differently');
  if (reworded.length > 0) {
    console.log(`\n== Top 3 chunks for the questions that are worded differently (${askStrategy} chunks) ==`);
    for (const result of reworded) {
      console.log(`\n"${result.question.question}"`);
      result.search[askStrategy].chunks.slice(0, 3).forEach((chunk, i) => {
        console.log(`  ${i + 1}. ${score(chunk.score)}  ${chunk.document_title} v${chunk.document_version}, chunk ${chunk.chunk_index}: "${shorten(chunk.content, 110)}"`);
      });
    }
  }

  // ---------------------------------------------------------------- 2. answers

  console.log(`\n== 2. Answers (POST /api/ask, ${askStrategy} chunks) ==`);
  for (const [key, scenario] of Object.entries(scenarios)) {
    const inScenario = results.filter((result) => result.question.scenario === key);
    if (inScenario.length === 0) continue;
    console.log(`\n-- ${scenario.title} (${scenario.assignment}) --`);
    for (const { question, ask, verdict } of inScenario) {
      const scope = describeSelection(question);
      console.log(`\n${verdict.ok ? ' ok ' : 'FAIL'}  "${question.question}"${scope ? `  [${scope}]` : ''}`);
      console.log(`      ${verdict.stage ? `${verdict.stage} error: ` : ''}${verdict.text}`);
      if (ask.answer) console.log(`      answer: ${ask.answer}`);
      if (ask.citations.length > 0) {
        console.log(`      cites:  ${ask.citations.map((citation) => `${citation.document_title} v${citation.document_version} chunk ${citation.chunk_index}`).join('; ')}`);
      }
      if (ask.chunks.length > 0) {
        const best = ask.chunks[0];
        console.log(`      best chunk: ${score(best.score)} ${best.document_title} v${best.document_version} chunk ${best.chunk_index}`);
      }
    }
  }

  // ---------------------------------------------------------------- 3. filters, summary

  console.log(`\n== 3. Filters: tenant, selected documents, expired versions ==`);
  console.log(`${chunksSeen} chunks came back for ${questions.length} questions (two searches and one answer each).`);
  console.log(leaks.length === 0 ? 'None of another tenant, of a document that was not selected, or of an expired version.' : `LEAKS:\n  ${leaks.join('\n  ')}`);
  console.log(badCitations.length === 0 ? 'Every citation points at a chunk that was retrieved for that question.' : `BAD CITATIONS:\n  ${badCitations.join('\n  ')}`);

  console.log('\n== Summary ==\n');
  const summary: (string | number)[][] = [['scenario', 'in the assignment', 'questions', 'right', 'retrieval errors', 'generation errors']];
  for (const [key, scenario] of Object.entries(scenarios)) {
    const inScenario = results.filter((result) => result.question.scenario === key);
    if (inScenario.length === 0) continue;
    summary.push([scenario.title, scenario.assignment, inScenario.length, ...tally(inScenario.map((result) => result.verdict))]);
  }
  summary.push(['all', '', results.length, ...tally(results.map((result) => result.verdict))]);
  console.log(table(summary));

  if (leaks.length > 0 || badCitations.length > 0) process.exitCode = 1;
});

// ---------------------------------------------------------------- reading the set

async function readQuestions(manifest: SampleDocument[]): Promise<{ scenarios: Record<string, Scenario>; questions: Question[] }> {
  const set = JSON.parse(await readFile(new URL('questions.json', SAMPLES_DIR), 'utf8')) as { scenarios: Record<string, Scenario>; questions: Question[] };
  const keys = new Set(manifest.map((sample) => sample.key));
  for (const question of set.questions) {
    const wrong = (what: string) => new Error(`samples/questions.json, "${question.question}": ${what}`);
    if (!set.scenarios[question.scenario]) throw wrong(`unknown scenario "${question.scenario}"`);
    if (!manifest.some((sample) => sample.tenant === question.tenant)) throw wrong(`no sample document belongs to tenant "${question.tenant}"`);
    const named = [...(Array.isArray(question.documents) ? question.documents : []), ...(question.find ?? []).map((each) => each.in)];
    for (const key of named) if (!keys.has(key)) throw wrong(`unknown document "${key}"`);
    if (question.expect === 'answer' && !(question.find?.length && question.answer?.length)) {
      throw wrong('a question that has an answer needs "find" and "answer"');
    }
    if (question.expect !== 'answer' && question.expect !== 'no-answer') throw wrong('"expect" must be "answer" or "no-answer"');
  }
  return set;
}

/** The keys of the documents a question selects. */
function selectedIds(question: Question, manifest: SampleDocument[]): string[] {
  if (Array.isArray(question.documents)) return question.documents;
  return manifest.filter((sample) => question.documents === 'every-tenant' || sample.tenant === question.tenant).map((sample) => sample.key);
}

function describeSelection(question: Question): string {
  const tenant = question.tenant === 'nus-hr' ? '' : `as ${question.tenant}, `;
  if (question.documents === 'own') return tenant ? `as ${question.tenant}` : '';
  if (question.documents === 'every-tenant') return `${tenant}the documents of every tenant selected`;
  return `${tenant}selected: ${question.documents.join(', ')}`;
}

// ---------------------------------------------------------------- judging

const squeeze = (text: string) => text.replace(/\s+/g, ' ').trim();

/** The place (from 1) of the chunk of that document that holds `text`, or null. */
function placeOf(text: string, documentId: number, chunks: FoundChunk[]): number | null {
  const i = chunks.findIndex((chunk) => chunk.document_id === documentId && squeeze(chunk.content).includes(squeeze(text)));
  return i === -1 ? null : i + 1;
}

/**
 * Compares what /api/ask returned with what the question set expects. `places` are the
 * places of the expected chunks among the chunks that came back.
 *
 * Whether an answer is right is decided by patterns ("mentions 14, does not mention
 * 12"). That is a first sieve, not a reading: the answers are printed to be read.
 */
function judge(question: Question, ask: AskResult, places: (number | null)[]): Verdict {
  const answered = ask.status === 'answered';
  if (question.expect === 'no-answer') {
    return answered
      ? { ok: false, stage: 'generation', text: 'an answer was made up: no selected document holds one' }
      : { ok: true, text: `says "not enough information" (${ask.reason})` };
  }

  const matches = (pattern: string) => new RegExp(pattern, 'i').test(ask.answer ?? '');
  const rightAnswer = answered && (question.answer as string[]).every(matches) && !(question.not_answer ?? []).some(matches);
  const given = places.every((place) => place !== null && place <= ask.chunks_in_prompt);

  if (rightAnswer) {
    const cited = new Set(ask.citations.map((citation) => citation.chunk_id));
    const expected = places.flatMap((place) => (place === null ? [] : [ask.chunks[place - 1].id]));
    const citesAll = places.every((place) => place !== null) && expected.every((id) => cited.has(id));
    if (!citesAll) return { ok: false, stage: 'generation', text: 'the answer is right, but a chunk that holds it is not cited' };
    const extra = cited.size - new Set(expected).size;
    return { ok: true, text: `right, and the chunk that holds the answer is cited${extra > 0 ? ` (with ${extra} more)` : ''}` };
  }
  if (!given) {
    const found = places.some((place) => place !== null);
    const why =
      ask.reason === 'low_score'
        ? 'the best chunk scores below the limit, so the chat model was not asked'
        : found
          ? 'a chunk that holds the answer was not among those given to the chat model'
          : `the chunk that holds the answer is not in the top ${ask.chunks.length || 'k'}`;
    return { ok: false, stage: 'retrieval', text: `${why}; ${answered ? 'the chat model answered all the same' : `the result was "not enough information" (${ask.reason})`}` };
  }
  return answered
    ? { ok: false, stage: 'generation', text: 'the right chunk was given to the chat model, and the answer is still wrong' }
    : { ok: false, stage: 'generation', text: `the right chunk was given to the chat model, which found no answer in it (${ask.reason})` };
}

function tally(verdicts: Verdict[]): number[] {
  return [
    verdicts.filter((verdict) => verdict.ok).length,
    verdicts.filter((verdict) => verdict.stage === 'retrieval').length,
    verdicts.filter((verdict) => verdict.stage === 'generation').length,
  ];
}

// ---------------------------------------------------------------- printing

const score = (value: number | undefined) => (value === undefined ? '-' : value.toFixed(3));
const shorten = (text: string, length: number) => (squeeze(text).length > length ? `${squeeze(text).slice(0, length - 1)}…` : squeeze(text));
