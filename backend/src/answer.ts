import type { Message } from 'ollama';
import { config } from './config.js';
import { HttpError } from './errors.js';
import { ollama } from './ollama.js';
import type { RetrievedChunk } from './search.js';

/** Points at the chunk an answer is taken from. */
export type Citation = {
  chunk_id: number;
  document_id: number;
  document_title: string;
  document_version: number;
  chunk_index: number;
};

/**
 * Why there is no answer. The first two are decided by retrieval, before the chat model
 * is asked; the last two by what the chat model replied.
 */
export type NoAnswerReason = 'nothing_retrieved' | 'low_score' | 'no_answer_in_chunks' | 'answer_not_cited';

export type Answer = {
  status: 'answered' | 'not_enough_info';
  /** null when the question was answered. */
  reason: NoAnswerReason | null;
  /** null when there is not enough information. */
  answer: string | null;
  /** The chunks the answer is taken from. Each one is a chunk the chat model was given. */
  citations: Citation[];
  /** How many of the retrieved chunks, counted from the best, the chat model was given. 0: it was not asked. */
  chunksInPrompt: number;
};

const INSTRUCTIONS = `You answer questions about a company's internal policies, using only the numbered excerpts you are given.

Rules:
- Use only what the excerpts say. Do not add anything you know from elsewhere.
- If the excerpts do not contain the answer, set "answerable" to false, leave "answer" empty and "citations" empty. Do not guess.
- Otherwise set "answerable" to true, answer in one to three sentences in the language of the question, and put in "citations" the numbers of the excerpts the answer is taken from.
- Do not write excerpt numbers inside the answer.`;

// A JSON schema: Ollama lets the model write nothing but JSON of this shape, so the
// reply can be read by a program. Ollama writes the fields in alphabetical order,
// whatever their order here: the answer first, then whether it is one, then its sources.
const REPLY_FORMAT = {
  type: 'object',
  properties: {
    answerable: { type: 'boolean' },
    answer: { type: 'string' },
    citations: { type: 'array', items: { type: 'integer' } },
  },
  required: ['answerable', 'answer', 'citations'],
};

// One to three sentences, as JSON, take 30 to 120 tokens. The limit is there to stop a
// reply that does not end.
const MAX_REPLY_TOKENS = 400;

/**
 * Writes an answer to the question from the retrieved chunks, or says that there is not
 * enough information. Three things keep the chat model from making an answer up:
 *
 * 1. Poor retrieval ends here. With no chunk at all, or with a best chunk that is far
 *    from the question, the model is not asked.
 * 2. The model is told to use the chunks only, and to say so when they hold no answer.
 * 3. The model has to name the chunks its answer is taken from. A name that is not one
 *    of the chunks it was given is dropped, and an answer left without a source is not
 *    passed on.
 *
 * `chunks` are the retrieved chunks, best first.
 */
export async function answerQuestion(question: string, chunks: RetrievedChunk[]): Promise<Answer> {
  if (chunks.length === 0) return notEnoughInfo('nothing_retrieved', 0);

  // The score cannot tell "has an answer" from "has none". Measured with
  // qwen3-embedding:0.6b on the sample policies: the best chunk scored 0.38 or more for
  // each of 34 questions that have an answer, and up to 0.63 for questions about
  // something the policies only come close to (sick leave, with nothing but an annual
  // leave policy). What the score can tell is "about something else altogether": those
  // questions scored 0.41 or less. So the limit is low, to stop only those, and the
  // model decides the rest.
  if (chunks[0].score < config.askMinScore) return notEnoughInfo('low_score', 0);

  const excerpts = writeExcerpts(chunks, config.askContextChars);
  const reply = await askChatModel(buildMessages(question, excerpts.text));
  return readReply(reply, chunks.slice(0, excerpts.count));
}

/**
 * The chunks as the chat model reads them: numbered from 1, best first, as many as fit
 * in `maxChars`. The best chunk is always there; if it alone is too long, it is cut.
 *
 * A prompt longer than the model's context window is not refused by Ollama, it is cut
 * without a word, and the answer is then written from part of the excerpts. So the
 * room they may take is decided here.
 */
export function writeExcerpts(chunks: RetrievedChunk[], maxChars: number): { text: string; count: number } {
  let text = '';
  let count = 0;
  for (const chunk of chunks) {
    const excerpt = `${count > 0 ? '\n\n' : ''}[${count + 1}] ${chunk.document_title}\n${chunk.content}`;
    if (count > 0 && text.length + excerpt.length > maxChars) break;
    text += excerpt;
    count += 1;
  }
  return { text: text.slice(0, maxChars), count };
}

/** What the chat model is sent: the rules, then the excerpts and the question. */
export function buildMessages(question: string, excerpts: string): Message[] {
  return [
    { role: 'system', content: INSTRUCTIONS },
    { role: 'user', content: `Excerpts:\n\n${excerpts}\n\nQuestion: ${question}` },
  ];
}

async function askChatModel(messages: Message[]): Promise<string> {
  let reply: { message: { content: string }; done_reason: string };
  try {
    reply = await ollama.chat({
      model: config.chatModel,
      messages,
      format: REPLY_FORMAT,
      think: false, // no reasoning out loud before the reply: it is slow, and the reply is short
      options: {
        // The most likely word every time, so the same question nearly always gets the same
        // answer. Not always: the model's arithmetic is not exact to the last digit, and
        // when two words are almost equally likely, either can come out on top.
        temperature: 0,
        num_ctx: config.chatContextTokens,
        num_predict: MAX_REPLY_TOKENS,
      },
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new HttpError(
      503,
      'chat_unavailable',
      `The chat model "${config.chatModel}" did not answer (${reason}). Is Ollama running, and is the model pulled?`,
    );
  }
  if (reply.done_reason === 'length') throw invalidReply(`it was cut off after ${MAX_REPLY_TOKENS} tokens`);
  return reply.message.content;
}

/**
 * Reads the chat model's reply and checks it against the chunks the model was given:
 * `given[0]` is the excerpt it knows as number 1.
 */
export function readReply(content: string, given: RetrievedChunk[]): Answer {
  let reply: unknown;
  try {
    reply = JSON.parse(content);
  } catch {
    throw invalidReply('it is not JSON');
  }
  if (!isReply(reply)) throw invalidReply('a field is missing or of the wrong type');

  const answer = reply.answer.trim();
  if (!reply.answerable || !answer) return notEnoughInfo('no_answer_in_chunks', given.length);

  // A citation is only a number the model wrote. It counts when it is the number of an
  // excerpt the model was really given.
  const isGiven = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= given.length;
  const cited = [...new Set(reply.citations)].filter(isGiven);
  if (cited.length === 0) return notEnoughInfo('answer_not_cited', given.length);

  return {
    status: 'answered',
    reason: null,
    answer,
    citations: cited.map((n) => toCitation(given[n - 1])),
    chunksInPrompt: given.length,
  };
}

function isReply(value: unknown): value is { answerable: boolean; answer: string; citations: unknown[] } {
  if (typeof value !== 'object' || value === null) return false;
  const reply = value as Record<string, unknown>;
  return typeof reply.answerable === 'boolean' && typeof reply.answer === 'string' && Array.isArray(reply.citations);
}

function toCitation(chunk: RetrievedChunk): Citation {
  return {
    chunk_id: chunk.id,
    document_id: chunk.document_id,
    document_title: chunk.document_title,
    document_version: chunk.document_version,
    chunk_index: chunk.chunk_index,
  };
}

function notEnoughInfo(reason: NoAnswerReason, chunksInPrompt: number): Answer {
  return { status: 'not_enough_info', reason, answer: null, citations: [], chunksInPrompt };
}

function invalidReply(why: string): HttpError {
  return new HttpError(
    502,
    'chat_reply_invalid',
    `The chat model "${config.chatModel}" did not reply in the format it was asked for: ${why}`,
  );
}
