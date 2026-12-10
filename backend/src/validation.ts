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
  else if (title.length > 200) problem('title', 'title must be at most 200 characters');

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
  const docKey = slugify(givenKey || title)
    .slice(0, MAX_DOC_KEY_CHARS)
    .replace(/-+$/, '');
  if (givenKey.length > MAX_DOC_KEY_CHARS) {
    problem('doc_key', `doc_key must be at most ${MAX_DOC_KEY_CHARS} characters`);
  } else if (givenKey && !docKey) {
    problem('doc_key', 'doc_key must contain letters (a-z) or digits');
  } else if (title && !docKey) {
    problem('doc_key', 'doc_key is required for this title, because the title has no letters (a-z) or digits to make one from');
  }

  if (problems.length > 0) {
    throw new HttpError(400, 'invalid_metadata', problems.map((p) => p.message).join('; '), problems);
  }
  return { title, docKey, version, validFrom, validTo };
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
