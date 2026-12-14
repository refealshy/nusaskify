// What the end-to-end checks run against: a scratch database, the API itself on a free
// port, and a stand-in for Ollama that can be told to fail.
//
// The database in use is never touched. The checks make a database of their own next to
// it (the same name plus "_e2e"), fill it through the API and drop it at the end. A run
// that was interrupted leaves it behind; the next run starts by dropping it.
import { once } from 'node:events';
import { readdir, readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
// Of the app, only its settings may be imported at the top of a file in this folder.
// Its other modules are loaded inside startEnvironment(), once the settings point at
// the scratch database: src/db.ts connects to config.databaseUrl as soon as it loads.
import { config } from '../../src/config.js';

/** The tenant most checks act as, and a second one to show that tenants are kept apart. */
export const TENANT = 'nus-hr';
export const OTHER_TENANT = 'acme';

// The numbers the checks expect (chunk counts, sizes, the length of a vector, scores,
// what the chat model answers) belong to these settings, so a .env with other values
// must not change them. The upload limit is small so that "file too large" can be tried
// with a small file.
export const SETTINGS = {
  embeddingModel: 'qwen3-embedding:0.6b',
  embeddingDim: 1024,
  chatModel: 'qwen3:4b-instruct',
  chunkMaxChars: 1200,
  chunkMinChars: 100,
  searchTopK: 5,
  askMinScore: 0.35,
  askContextChars: 8000,
  chatContextTokens: 4096,
  maxUploadBytes: 1024 * 1024,
  maxDocumentChars: 1_000_000,
} satisfies Partial<typeof config>;

// Long enough for the slowest upload on a machine without a graphics card.
const REQUEST_TIMEOUT_MS = 5 * 60 * 1000;
const JSON_TYPE = { 'content-type': 'application/json' };

export type RequestOptions = {
  /** Value of the X-Tenant-Id header. null sends no header. Default: TENANT. */
  tenant?: string | null;
  /** Sent as a JSON body. */
  json?: unknown;
  /** Sent as multipart/form-data. */
  form?: FormData;
  /** Sent as it is. */
  raw?: string;
  headers?: Record<string, string>;
};

export type ApiResponse = {
  status: number;
  /** The JSON body, parsed. The text itself when it is not JSON, null when there is none. */
  // The checks read the body field by field, so it is left untyped.
  body: any;
  contentType: string | null;
  /** How long the request took. */
  ms: number;
};

export type UploadFile = {
  name: string;
  content: Buffer;
  /** The form field the file is sent in. Default: "file". */
  field?: string;
};

/** A document, a chunk and a search result as the API returns them. */
export type DocumentJson = {
  id: number;
  doc_key: string;
  title: string;
  version: number;
  valid_from: string;
  valid_to: string | null;
  status: 'active' | 'expired';
  searchable: boolean;
  file_name: string;
  file_type: 'pdf' | 'docx';
  chunk_counts: { structure: number; semantic: number };
  created_at: string;
};
export type ChunkJson = { id: number; strategy: 'structure' | 'semantic'; chunk_index: number; content: string };
export type FoundChunkJson = {
  id: number;
  document_id: number;
  document_title: string;
  document_version: number;
  chunk_index: number;
  score: number;
  content: string;
};

/** What the app sent to the chat model in one call. */
export type ChatCall = {
  model: string;
  messages: { role: string; content: string }[];
  format?: unknown;
  think?: unknown;
  options?: Record<string, unknown>;
};

/**
 * Stands where Ollama stands: the app is given this address instead of the real one.
 * Normally every request is passed on unchanged. A check can make it fail, to see what
 * the API does when the models are not there, or make it reply in place of the chat
 * model, to see what the API does with a reply the real model seldom gives.
 */
export type OllamaStandIn = {
  /** As if Ollama were not running: every connection is dropped. */
  cutOff(): void;
  /** As if the model stopped half-way: this many embedding calls still work, the later ones fail. */
  failEmbeddingsAfter(calls: number): void;
  /** As if the chat model stopped: every chat call fails. */
  failChat(): void;
  /** The chat model is not asked: every chat call gets this text as its reply. */
  replyToChat(content: string, doneReason?: string): void;
  /** The chat calls the app made since the last restore(), in order. */
  chatCalls(): ChatCall[];
  /** Back to passing every request on, with no chat call on record. */
  restore(): void;
};

export type Environment = {
  /** Sends a request to the API. */
  api(method: string, path: string, options?: RequestOptions): Promise<ApiResponse>;
  /** POST /api/documents with these form fields and this file (null: no file). */
  upload(fields: Record<string, string>, file: UploadFile | null, options?: RequestOptions): Promise<ApiResponse>;
  /** Uploads one of the sample files and returns the stored document. Throws when the API refuses it. */
  store(fixtureName: string, fields: Record<string, string>, options?: RequestOptions): Promise<DocumentJson>;
  /** One of the sample files in test/fixtures. */
  fixture(name: string): Promise<Buffer>;
  /** Runs a query on the scratch database, past the API: to look at what was really stored. */
  sql<Row = any>(query: string, params?: unknown[]): Promise<Row[]>;
  /** Empties the scratch database. */
  reset(): Promise<void>;
  /** Vectors straight from Ollama, past the API: to compare with what the API stored. */
  embed(texts: string[]): Promise<number[][]>;
  ollama: OllamaStandIn;
  /** Parts of the app itself, for the few checks that go below the API. */
  app: { config: typeof config; saveDocument: typeof import('../../src/documents.js').saveDocument };
  /** Stops everything and drops the scratch database. */
  stop(): Promise<void>;
};

export async function startEnvironment(): Promise<Environment> {
  Object.assign(config, SETTINGS);
  const ollamaHost = config.ollamaHost; // the real one, before the app is given the stand-in
  await requireOllama(ollamaHost, [config.embeddingModel, config.chatModel]);
  const scratch = await createScratchDatabase(config.databaseUrl);
  const standIn = await startOllamaStandIn(ollamaHost);

  config.databaseUrl = scratch.url;
  config.ollamaHost = standIn.url;
  const { app } = await import('../../src/app.js');
  const { pool } = await import('../../src/db.js');
  const { saveDocument } = await import('../../src/documents.js');

  // Before any check stores or empties anything: is the app really on the scratch database?
  const { rows } = await pool.query<{ name: string }>('SELECT current_database() AS name');
  if (rows[0].name !== scratch.name) {
    throw new Error(`The app is connected to "${rows[0].name}", not to the scratch database "${scratch.name}"`);
  }

  const server = app.listen(0, '127.0.0.1'); // port 0: any free port
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function api(method: string, path: string, options: RequestOptions = {}): Promise<ApiResponse> {
    const { tenant = TENANT, json, form, raw, headers = {} } = options;
    const init: RequestInit = { method, headers: { ...headers }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) };
    const sent = init.headers as Record<string, string>;
    if (tenant !== null) sent['X-Tenant-Id'] = tenant;
    if (json !== undefined) {
      init.body = JSON.stringify(json);
      sent['Content-Type'] = 'application/json';
    } else if (form) {
      init.body = form;
    } else if (raw !== undefined) {
      init.body = raw;
    }

    const started = performance.now();
    const response = await fetch(baseUrl + path, init);
    const text = await response.text();
    return {
      status: response.status,
      body: parseBody(text),
      contentType: response.headers.get('content-type'),
      ms: Math.round(performance.now() - started),
    };
  }

  function upload(fields: Record<string, string>, file: UploadFile | null, options: RequestOptions = {}) {
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) form.append(name, value);
    // new Uint8Array(...) copies the bytes: a Blob takes only memory that is not shared,
    // which the type of a Buffer does not promise.
    if (file) form.append(file.field ?? 'file', new Blob([new Uint8Array(file.content)]), file.name);
    return api('POST', '/api/documents', { ...options, form });
  }

  const fixture = (name: string) => readFile(new URL(`../fixtures/${name}`, import.meta.url));

  async function store(fixtureName: string, fields: Record<string, string>, options?: RequestOptions) {
    const res = await upload(fields, { name: fixtureName, content: await fixture(fixtureName) }, options);
    if (res.status !== 201) throw new Error(`Uploading ${fixtureName} failed: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body.document as DocumentJson;
  }

  async function embed(texts: string[]): Promise<number[][]> {
    const response = await fetch(`${ollamaHost}/api/embed`, {
      method: 'POST',
      headers: JSON_TYPE,
      body: JSON.stringify({ model: SETTINGS.embeddingModel, input: texts }),
    });
    if (!response.ok) throw new Error(`Ollama answered ${response.status} to an embedding request`);
    return ((await response.json()) as { embeddings: number[][] }).embeddings;
  }

  return {
    api,
    upload,
    store,
    fixture,
    sql: async (query, params) => (await scratch.client.query(query, params)).rows,
    reset: async () => {
      await scratch.client.query('TRUNCATE documents, chunks, query_logs RESTART IDENTITY CASCADE');
    },
    embed,
    ollama: standIn,
    app: { config, saveDocument },
    stop: async () => {
      server.close();
      server.closeAllConnections();
      await pool.end();
      await standIn.stop();
      await scratch.drop();
    },
  };
}

/** The JSON a response holds; the text itself when it is not JSON; null when it is empty. */
function parseBody(text: string): unknown {
  if (text === '') return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Why something failed, in a few words. A failed connection often keeps its reason one level down. */
function reason(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const inner = err instanceof AggregateError ? err.errors[0] : err.cause;
  const innerMessage = inner instanceof Error ? inner.message : '';
  if (!err.message) return innerMessage || err.name;
  return innerMessage ? `${err.message}: ${innerMessage}` : err.message;
}

/** Fails with advice when Ollama, or one of the models, is not there. */
async function requireOllama(host: string, models: string[]): Promise<void> {
  let pulled: string[];
  try {
    const response = await fetch(`${host}/api/tags`, { signal: AbortSignal.timeout(10_000) });
    pulled = ((await response.json()) as { models: { name: string }[] }).models.map((model) => model.name);
  } catch (err) {
    throw new Error(`Ollama does not answer at ${host} (${reason(err)}). Start Ollama and run the checks again.`);
  }
  for (const model of models) {
    if (!pulled.includes(model)) throw new Error(`Ollama has no model "${model}". Pull it with: ollama pull ${model}`);
  }
}

/** Creates the scratch database next to the one in use, with the same tables. */
async function createScratchDatabase(databaseUrl: string) {
  const name = `${decodeURIComponent(new URL(databaseUrl).pathname.slice(1))}_e2e`;
  const urlOf = (database: string) => {
    const url = new URL(databaseUrl);
    url.pathname = `/${database}`;
    return url.href;
  };

  // Databases are created and dropped from another one: "postgres" exists on every server.
  async function onServer(statement: string): Promise<void> {
    const admin = new pg.Client({ connectionString: urlOf('postgres') });
    try {
      await admin.connect();
    } catch (err) {
      throw new Error(`Postgres does not answer at ${new URL(databaseUrl).host} (${reason(err)}). Start it with: pnpm db:up`);
    }
    try {
      await admin.query(statement);
    } finally {
      await admin.end();
    }
  }
  // WITH (FORCE) also ends the connections that an interrupted run may have left open.
  const dropStatement = `DROP DATABASE IF EXISTS ${pg.escapeIdentifier(name)} WITH (FORCE)`;
  await onServer(dropStatement);
  await onServer(`CREATE DATABASE ${pg.escapeIdentifier(name)}`);

  // The same files that set up the real database, in the same order.
  const client = new pg.Client({ connectionString: urlOf(name) });
  await client.connect();
  const initDir = new URL('../../../db/init/', import.meta.url);
  const files = (await readdir(initDir)).filter((file) => file.endsWith('.sql')).sort();
  for (const file of files) await client.query(await readFile(new URL(file, initDir), 'utf8'));

  return {
    name,
    url: urlOf(name),
    client,
    drop: async () => {
      await client.end();
      await onServer(dropStatement);
    },
  };
}

async function startOllamaStandIn(ollamaHost: string) {
  let isCutOff = false;
  let embeddingCallsLeft = Infinity;
  let chatFails = false;
  let chatReply: { content: string; doneReason: string } | null = null;
  let chatCalls: ChatCall[] = [];
  // What Ollama itself answers when a model crashes.
  const modelStopped = (res: ServerResponse) =>
    res.writeHead(500, JSON_TYPE).end(JSON.stringify({ error: 'model runner has unexpectedly stopped' }));

  async function answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (isCutOff) throw new Error('cut off');

    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part as Buffer);
    const body = Buffer.concat(parts);

    if (req.url === '/api/embed') {
      if (embeddingCallsLeft === 0) {
        modelStopped(res);
        return;
      }
      embeddingCallsLeft -= 1;
    }
    if (req.url === '/api/chat') {
      const call = JSON.parse(body.toString('utf8')) as ChatCall;
      chatCalls.push(call);
      if (chatFails) {
        modelStopped(res);
        return;
      }
      if (chatReply) {
        // The fields of a real reply that the app reads.
        const reply = {
          model: call.model,
          created_at: new Date().toISOString(),
          message: { role: 'assistant', content: chatReply.content },
          done: true,
          done_reason: chatReply.doneReason,
        };
        res.writeHead(200, JSON_TYPE).end(JSON.stringify(reply));
        return;
      }
    }

    const passedOn = await fetch(ollamaHost + req.url, {
      method: req.method,
      headers: JSON_TYPE,
      body: body.length > 0 ? body : undefined,
    });
    res.writeHead(passedOn.status, { 'content-type': passedOn.headers.get('content-type') ?? 'application/json' });
    res.end(Buffer.from(await passedOn.arrayBuffer()));
  }

  const server = createServer((req, res) => {
    // Dropping the connection is what a caller sees when nothing listens at the address.
    answer(req, res).catch(() => req.socket.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    cutOff: () => {
      isCutOff = true;
    },
    failEmbeddingsAfter: (calls: number) => {
      embeddingCallsLeft = calls;
    },
    failChat: () => {
      chatFails = true;
    },
    replyToChat: (content: string, doneReason = 'stop') => {
      chatReply = { content, doneReason };
    },
    chatCalls: () => chatCalls,
    restore: () => {
      isCutOff = false;
      embeddingCallsLeft = Infinity;
      chatFails = false;
      chatReply = null;
      chatCalls = [];
    },
    stop: async () => {
      server.close();
      server.closeAllConnections();
    },
  };
}
