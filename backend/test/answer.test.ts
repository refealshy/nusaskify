// From retrieved chunks to an answer: when the chat model is asked at all, what it is
// sent, and how its reply is checked. No model is needed: its replies are written out here.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { answerQuestion, buildMessages, readReply, writeExcerpts } from '../src/answer.js';
import { config } from '../src/config.js';
import { HttpError } from '../src/errors.js';
import { ollama } from '../src/ollama.js';
import type { RetrievedChunk } from '../src/search.js';

// The numbers below belong to these settings, whatever a .env says.
Object.assign(config, { chatModel: 'test-chat-model', askMinScore: 0.35, askContextChars: 8000, chatContextTokens: 4096 });

const QUESTION = 'Can I work from home?';

const chunk = (id: number, content: string, score = 0.6): RetrievedChunk => ({
  id,
  document_id: 3,
  document_title: 'Remote Work Policy',
  document_version: 2,
  chunk_index: id - 11,
  score,
  content,
});
// Three retrieved chunks, best first. The chat model knows them as excerpts 1, 2 and 3.
const chunks = [
  chunk(11, 'Employees may work remotely up to 2 days per week.', 0.58),
  chunk(12, 'Interns are not eligible for remote work.', 0.55),
  chunk(13, 'Core hours are 10:00 to 16:00.', 0.49),
];
const citation = (id: number) => ({
  chunk_id: id,
  document_id: 3,
  document_title: 'Remote Work Policy',
  document_version: 2,
  chunk_index: id - 11,
});

/** A reply of the chat model. Without arguments: an answer that cites excerpt 1. */
const reply = (fields: Record<string, unknown> = {}) =>
  JSON.stringify({ answer: 'Yes, up to 2 days per week.', answerable: true, citations: [1], ...fields });
const citedIds = (content: string) => readReply(content, chunks).citations.map((cited) => cited.chunk_id);
const isHttpError = (status: number, code: string) => (err: unknown) =>
  err instanceof HttpError && err.status === status && err.code === code;

/** Puts a made-up chat model in place of Ollama for one test, and records what it is sent. */
function chatModel(t: TestContext, respond: () => { content: string; done_reason?: string }) {
  return t.mock.method(ollama, 'chat', async () => {
    const { content, done_reason = 'stop' } = respond();
    return { message: { role: 'assistant', content }, done_reason };
  });
}

// ---------- the prompt

test('excerpts: numbered from 1 in the order of the chunks, each under the title of its document', () => {
  assert.deepEqual(writeExcerpts(chunks, 8000), {
    text:
      '[1] Remote Work Policy\nEmployees may work remotely up to 2 days per week.\n\n' +
      '[2] Remote Work Policy\nInterns are not eligible for remote work.\n\n' +
      '[3] Remote Work Policy\nCore hours are 10:00 to 16:00.',
    count: 3,
  });
});

test('excerpts: only as many as fit, counted from the best; one that does not fit is left out whole', () => {
  const all = writeExcerpts(chunks, 8000).text.length;
  const twoFit = writeExcerpts(chunks, all - 1);
  assert.equal(twoFit.count, 2);
  assert.ok(twoFit.text.endsWith('Interns are not eligible for remote work.'), twoFit.text);
  assert.equal(writeExcerpts(chunks, all).count, 3); // exactly enough room
});

test('excerpts: the best chunk is given even when it alone is too long, cut to the room there is', () => {
  assert.deepEqual(writeExcerpts(chunks, 40), { text: '[1] Remote Work Policy\nEmployees may wor', count: 1 });
});

test('the prompt: the rules as the system message, then the excerpts and the question', () => {
  const [system, user] = buildMessages(QUESTION, writeExcerpts(chunks, 8000).text);
  assert.equal(system.role, 'system');
  assert.match(system.content, /using only the numbered excerpts/);
  assert.match(system.content, /Do not guess/);
  assert.equal(user.role, 'user');
  assert.ok(user.content.startsWith('Excerpts:\n\n[1] Remote Work Policy\n'), user.content);
  assert.ok(user.content.endsWith(`\n\nQuestion: ${QUESTION}`), user.content);
});

// ---------- the reply

test('reply: an answer that cites an excerpt is passed on, with the chunk behind that excerpt', () => {
  assert.deepEqual(readReply(reply({ answer: '  Yes, up to 2 days per week.\n', citations: [2] }), chunks), {
    status: 'answered',
    reason: null,
    answer: 'Yes, up to 2 days per week.',
    citations: [citation(12)],
    chunksInPrompt: 3,
  });
});

test('reply: each cited excerpt once, in the order the model named them', () => {
  assert.deepEqual(citedIds(reply({ citations: [3, 1, 3, 1] })), [13, 11]);
});

test('reply: a citation of an excerpt the model was not given is dropped', () => {
  assert.deepEqual(citedIds(reply({ citations: [4, 2, 0, -1, 99] })), [12]);
  // What counts is what the model was given, not what was retrieved.
  assert.deepEqual(readReply(reply({ citations: [1, 3] }), chunks.slice(0, 2)).citations, [citation(11)]);
});

test('reply: only whole numbers are citations', () => {
  assert.deepEqual(citedIds(reply({ citations: ['1', 1.5, null, [3], 2] })), [12]);
});

test('reply: an answer left without a citation is not passed on', () => {
  for (const citations of [[], [4], [0], ['1']]) {
    assert.deepEqual(
      readReply(reply({ citations }), chunks),
      { status: 'not_enough_info', reason: 'answer_not_cited', answer: null, citations: [], chunksInPrompt: 3 },
      JSON.stringify(citations),
    );
  }
});

test('reply: "not answerable" means not enough information, whatever else the model wrote', () => {
  const expected = { status: 'not_enough_info', reason: 'no_answer_in_chunks', answer: null, citations: [], chunksInPrompt: 3 };
  assert.deepEqual(readReply(reply({ answerable: false, answer: '', citations: [] }), chunks), expected);
  assert.deepEqual(readReply(reply({ answerable: false, answer: 'The policy does not mention sick leave.', citations: [1] }), chunks), expected);
});

test('reply: "answerable" with an empty answer is no answer', () => {
  assert.equal(readReply(reply({ answer: '  \n' }), chunks).reason, 'no_answer_in_chunks');
});

test('reply: anything but the JSON that was asked for is an error, not an answer', () => {
  const broken = [
    'Yes, you can work from home.',
    '{"answer": "Yes, up to 2 days',
    '',
    'null',
    '[1, 2]',
    '{"answer": "Yes."}',
    reply({ answerable: 'yes' }),
    reply({ answer: 42 }),
    reply({ citations: '1' }),
  ];
  for (const content of broken) {
    assert.throws(() => readReply(content, chunks), isHttpError(502, 'chat_reply_invalid'), content);
  }
});

// ---------- the whole step

test('no chunk was retrieved: not enough information, and the chat model is not asked', async (t) => {
  const model = chatModel(t, () => ({ content: reply() }));
  assert.deepEqual(await answerQuestion(QUESTION, []), {
    status: 'not_enough_info',
    reason: 'nothing_retrieved',
    answer: null,
    citations: [],
    chunksInPrompt: 0,
  });
  assert.equal(model.mock.callCount(), 0);
});

test('the best chunk scores below the limit: not enough information, and the chat model is not asked', async (t) => {
  const model = chatModel(t, () => ({ content: reply() }));
  const farOff = [chunk(11, 'Employees may work remotely.', 0.3499), chunk(12, 'Interns are not eligible.', 0.2)];
  assert.deepEqual(await answerQuestion('What is the capital of France?', farOff), {
    status: 'not_enough_info',
    reason: 'low_score',
    answer: null,
    citations: [],
    chunksInPrompt: 0,
  });
  assert.equal(model.mock.callCount(), 0);
});

test('the best chunk scores exactly the limit: the chat model is asked, once', async (t) => {
  const model = chatModel(t, () => ({ content: reply() }));
  const result = await answerQuestion(QUESTION, [chunk(11, 'Employees may work remotely.', 0.35), chunk(12, 'Interns are not eligible.', 0.1)]);
  assert.deepEqual([result.status, result.chunksInPrompt], ['answered', 2]);
  assert.equal(model.mock.callCount(), 1);
});

test('what the chat model is sent: the model, the excerpts and question, the reply format, no thinking, no randomness', async (t) => {
  const model = chatModel(t, () => ({ content: reply() }));
  await answerQuestion(QUESTION, chunks);

  // The request is read field by field, so it is left untyped.
  const [request]: any[] = model.mock.calls[0].arguments;
  assert.equal(request.model, 'test-chat-model');
  assert.deepEqual(request.messages, buildMessages(QUESTION, writeExcerpts(chunks, 8000).text));
  assert.deepEqual(request.format.required, ['answerable', 'answer', 'citations']);
  assert.equal(request.think, false);
  assert.ok(!request.stream);
  assert.deepEqual(request.options, { temperature: 0, num_ctx: 4096, num_predict: 400 });
});

test('with room for two excerpts, the model gets two, and a citation of the third is dropped', async (t) => {
  t.after(() => {
    config.askContextChars = 8000;
  });
  config.askContextChars = writeExcerpts(chunks, 8000).text.length - 1;
  const model = chatModel(t, () => ({ content: reply({ citations: [3, 2] }) }));

  const result = await answerQuestion(QUESTION, chunks);
  assert.deepEqual([result.status, result.chunksInPrompt, result.citations], ['answered', 2, [citation(12)]]);
  const [request]: any[] = model.mock.calls[0].arguments;
  assert.ok(!request.messages[1].content.includes('[3]'), request.messages[1].content);
});

test('the chat model does not answer: 503 that names the model and the cause', async (t) => {
  t.mock.method(ollama, 'chat', async () => {
    throw new Error('model "test-chat-model" not found');
  });
  await assert.rejects(answerQuestion(QUESTION, chunks), (err) => {
    assert.ok(isHttpError(503, 'chat_unavailable')(err));
    assert.match((err as HttpError).message, /"test-chat-model" did not answer \(model "test-chat-model" not found\)/);
    return true;
  });
});

test('a reply cut off at the length limit is an error, not half an answer', async (t) => {
  chatModel(t, () => ({ content: '{"answer": "Yes, up to 2 days', done_reason: 'length' }));
  await assert.rejects(answerQuestion(QUESTION, chunks), (err) => {
    assert.ok(isHttpError(502, 'chat_reply_invalid')(err));
    assert.match((err as HttpError).message, /cut off after 400 tokens/);
    return true;
  });
});
