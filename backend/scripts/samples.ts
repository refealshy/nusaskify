// The sample set (samples/ at the repo root) and the API it is sent to.
//
// The scripts in this folder are clients of the API, like the web UI: they load nothing
// of the app and talk to a running server over HTTP.
import { readFile } from 'node:fs/promises';

export const SAMPLES_DIR = new URL('../../samples/', import.meta.url);

/** Where the API is. Default: where `pnpm dev` puts it. */
export const API_URL = (process.env.API_URL || 'http://localhost:3000').replace(/\/+$/, '');

/** A document of the sample set, as samples/manifest.json describes it. */
export type SampleDocument = {
  /** The name the question set uses for it. */
  key: string;
  /** Path of the file, from samples/. */
  file: string;
  tenant: string;
  title: string;
  version: number;
  valid_from: string;
  valid_to?: string;
  /** True for a version that must not be used any more. */
  expired?: boolean;
  /** What the document is in the set for. */
  about: string;
};

/** A document and a retrieved chunk as the API returns them. */
export type DocumentJson = {
  id: number;
  title: string;
  version: number;
  valid_from: string;
  valid_to: string | null;
  status: 'active' | 'expired';
  searchable: boolean;
  chunk_counts: { structure: number; semantic: number };
};
export type FoundChunk = {
  id: number;
  document_id: number;
  document_title: string;
  document_version: number;
  chunk_index: number;
  score: number;
  content: string;
};

export type ApiResponse = {
  status: number;
  /** The JSON body, parsed; null when there is none. */
  // Read field by field by the callers, so it is left untyped.
  body: any;
};

type RequestOptions = { tenant: string; json?: unknown; form?: FormData };

export async function api(method: string, path: string, { tenant, json, form }: RequestOptions): Promise<ApiResponse> {
  const headers: Record<string, string> = { 'X-Tenant-Id': tenant };
  if (json !== undefined) headers['Content-Type'] = 'application/json';

  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, { method, headers, body: form ?? (json === undefined ? undefined : JSON.stringify(json)) });
  } catch {
    throw new Error(`The API at ${API_URL} does not answer. Start it with "pnpm dev" (and the database with "pnpm db:up"), or set API_URL.`);
  }
  const text = await res.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return { status: res.status, body };
}

/** For a response that had to succeed: what the API said instead. */
export function failure(what: string, res: ApiResponse): Error {
  const said = res.body?.error?.message ?? JSON.stringify(res.body);
  return new Error(`${what} failed with ${res.status}: ${said}`);
}

export async function readManifest(): Promise<SampleDocument[]> {
  const { documents } = JSON.parse(await readFile(new URL('manifest.json', SAMPLES_DIR), 'utf8')) as { documents: SampleDocument[] };
  return documents;
}

/** The sample documents the API holds: by key, absent for a sample that is not loaded. */
export async function findSamples(manifest: SampleDocument[]): Promise<Map<string, DocumentJson>> {
  const found = new Map<string, DocumentJson>();
  for (const tenant of new Set(manifest.map((sample) => sample.tenant))) {
    const res = await api('GET', '/api/documents', { tenant });
    if (res.status !== 200) throw failure(`Listing the documents of ${tenant}`, res);
    const documents: DocumentJson[] = res.body.documents;
    for (const sample of manifest.filter((each) => each.tenant === tenant)) {
      const document = documents.find((each) => each.title === sample.title && each.version === sample.version);
      if (document) found.set(sample.key, document);
    }
  }
  return found;
}

/** Runs a script: a failure is one line on the screen, not a stack trace. */
export function run(main: () => Promise<void>): void {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}

/** Columns of text: each value is padded to the widest of its column. Numbers stand right. */
export function table(rows: (string | number)[][]): string {
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => String(row[column]).length)));
  return rows
    .map((row) =>
      row
        .map((value, column) => (typeof value === 'number' ? String(value).padStart(widths[column]) : value.padEnd(widths[column])))
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
}
