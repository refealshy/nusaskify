import { MAX_TOP_K } from './config.js';
import { type ErrorDetail, HttpError } from './errors.js';
import { STRATEGIES, type Strategy } from './ingestion/strategies.js';
import { cleanText } from './text.js';

export type UploadMetadata = {
  title: string;
  /** Shared by every version of the same policy, e.g. "annual-leave". */
  docKey: string;
  version: number;
  /** YYYY-MM-DD */
  validFrom: string;
  /** YYYY-MM-DD, or null for no end date. */
  validTo: string | null;
};

const MAX_TITLE_CHARS = 200;
const MAX_DOC_KEY_CHARS = 100;

/**
 * Reads the form fields sent along with an uploaded file. A document without its
 * required metadata is rejected here, before anything is parsed or stored. All
 * problems are reported together, so the form can be fixed in one go.
 */
export function readUploadMetadata(body: unknown): UploadMetadata {
  const fields = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const problems: ErrorDetail[] = [];
  const problem = (field: string, message: string) => problems.push({ field, message });
  const text = (name: string) => {
    let value = fields[name];
    if (Array.isArray(value)) {
      // The same form field twice: which value is meant?
      problem(name, `${name} was sent more than once`);
      value = value[0];
    }
    return typeof value === 'string' ? cleanText(value) : '';
  };

  const title = text('title');
  if (!title) problem('title', 'title is required');
  else if (title.length > MAX_TITLE_CHARS) problem('title', `title must be at most ${MAX_TITLE_CHARS} characters`);

  const rawVersion = text('version');
  const version = /^\d{1,6}$/.test(rawVersion) ? Number(rawVersion) : Number.NaN;
  if (!rawVersion) problem('version', 'version is required');
  else if (!(version >= 1)) problem('version', 'version must be a whole number between 1 and 999999');

  const validFrom = text('valid_from');
  if (!validFrom) problem('valid_from', 'valid_from is required: the date the document takes effect (YYYY-MM-DD)');
  else if (!isDate(validFrom)) problem('valid_from', 'valid_from must be a real date written as YYYY-MM-DD');

  const validTo = text('valid_to') || null;
  if (validTo !== null && !isDate(validTo)) {
    problem('valid_to', 'valid_to must be a real date written as YYYY-MM-DD, or left out for no end date');
  } else if (validTo !== null && isDate(validFrom) && validTo < validFrom) {
    problem('valid_to', 'valid_to must not be earlier than valid_from');
  }

  // Without a doc_key, documents with the same title are versions of the same policy.
  const givenKey = text('doc_key');
  const docKey = slugify(givenKey || title);
  if (givenKey) {
    if (givenKey.length > MAX_DOC_KEY_CHARS || docKey.length > MAX_DOC_KEY_CHARS) {
      problem('doc_key', `doc_key must be at most ${MAX_DOC_KEY_CHARS} characters`);
    } else if (!docKey) {
      problem('doc_key', 'doc_key must contain letters (a-z) or digits');
    }
  } else if (title && !docKey) {
    problem('doc_key', 'doc_key is required for this title, because the title has no letters (a-z) or digits to make one from');
  } else if (docKey.length > MAX_DOC_KEY_CHARS && title.length <= MAX_TITLE_CHARS) {
    // Cutting the key to size instead would give two long titles that start alike the
    // same key, and so make them versions of one policy.
    problem(
      'doc_key',
      `doc_key is required for this title, because the key made from the title would be longer than ${MAX_DOC_KEY_CHARS} characters`,
    );
  }

  if (problems.length > 0) {
    throw new HttpError(400, 'invalid_metadata', problems.map((p) => p.message).join('; '), problems);
  }
  return { title, docKey, version, validFrom, validTo };
}

export type SearchInput = {
  question: string;
  /** The documents to search in: at least one, no duplicates. */
  documentIds: number[];
  topK: number;
  strategy: Strategy;
};

const MAX_QUESTION_CHARS = 1000;
const MAX_DOCUMENT_IDS = 100;
const MAX_ID = 2_147_483_647; // ids are Postgres integers

/**
 * Reads the JSON body of a search: { question, document_ids, top_k, strategy }.
 * `defaults` are used for what the body may leave out: top_k and strategy.
 */
export function readSearchInput(body: unknown, defaults: { topK: number; strategy: Strategy }): SearchInput {
  const isObject = typeof body === 'object' && body !== null && !Array.isArray(body);
  const fields = (isObject ? body : {}) as Record<string, unknown>;
  const given = (name: string) => fields[name] !== undefined && fields[name] !== null;
  const problems: ErrorDetail[] = [];
  const problem = (field: string, message: string) => problems.push({ field, message });

  const question = typeof fields.question === 'string' ? cleanText(fields.question) : '';
  if (given('question') && typeof fields.question !== 'string') problem('question', 'question must be text');
  else if (!question) problem('question', 'question is required');
  else if (question.length > MAX_QUESTION_CHARS) {
    problem('question', `question must be at most ${MAX_QUESTION_CHARS} characters`);
  }

  const isId = (value: unknown) => Number.isInteger(value) && (value as number) >= 1 && (value as number) <= MAX_ID;
  const ids = fields.document_ids;
  if (!given('document_ids')) {
    problem('document_ids', 'document_ids is required: the ids of the documents to search in');
  } else if (!Array.isArray(ids) || !ids.every(isId)) {
    problem('document_ids', 'document_ids must be a list of document ids (whole numbers from 1)');
  } else if (ids.length === 0) {
    problem('document_ids', 'document_ids is empty: select at least one document');
  } else if (ids.length > MAX_DOCUMENT_IDS) {
    problem('document_ids', `document_ids must hold at most ${MAX_DOCUMENT_IDS} ids`);
  }
  const documentIds = Array.isArray(ids) ? [...new Set(ids as number[])] : [];

  const topK = given('top_k') ? fields.top_k : defaults.topK;
  if (!Number.isInteger(topK) || (topK as number) < 1 || (topK as number) > MAX_TOP_K) {
    problem('top_k', `top_k must be a whole number between 1 and ${MAX_TOP_K}`);
  }

  const strategy = given('strategy') ? STRATEGIES.find((known) => known === fields.strategy) : defaults.strategy;
  if (!strategy) problem('strategy', `strategy must be one of: ${STRATEGIES.join(', ')}`);

  if (problems.length > 0 || !strategy) {
    throw new HttpError(400, 'invalid_request', problems.map((p) => p.message).join('; '), problems);
  }
  return { question, documentIds, topK: topK as number, strategy };
}

/** True for a real calendar date written as YYYY-MM-DD (so not 2026-02-30). */
export function isDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** "Annual Leave Policy" -> "annual-leave-policy"; "Chính sách nghỉ phép" -> "chinh-sach-nghi-phep". */
export function slugify(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '') // accents, which NFKD has just split off their letters
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Reads a database id from a URL parameter. */
export function readId(value: unknown): number {
  if (typeof value !== 'string' || !/^[1-9]\d{0,8}$/.test(value)) {
    throw new HttpError(400, 'invalid_id', 'The id in the URL must be a positive whole number');
  }
  return Number(value);
}

/** Reads the optional chunking strategy from a query parameter or a JSON body. */
export function readStrategy(value: unknown): Strategy | undefined {
  if (value === undefined || value === '') return undefined;
  const strategy = STRATEGIES.find((known) => known === value);
  if (strategy) return strategy;
  throw new HttpError(400, 'invalid_strategy', `strategy must be one of: ${STRATEGIES.join(', ')}`);
}
