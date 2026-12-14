import type { ErrorRequestHandler, RequestHandler } from 'express';

/** One problem with one field of the request. */
export type ErrorDetail = { field: string; message: string };

/** Every error response has this JSON body. */
export type ErrorBody = { error: { code: string; message: string; details?: ErrorDetail[] } };

/**
 * An error meant for the client: an HTTP status, a stable machine-readable code,
 * and a message a person can act on. Throw it from any handler or middleware.
 */
export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  /** Set when several fields are wrong at once, so a form can mark each one. */
  readonly details?: ErrorDetail[];

  constructor(status: number, code: string, message: string, details?: ErrorDetail[]) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** JSON 404 for unknown /api routes, instead of Express's HTML page. */
export const apiNotFound: RequestHandler = (req) => {
  throw new HttpError(404, 'not_found', `No route for ${req.method} ${req.originalUrl}`);
};

/**
 * The single place where errors become responses. Express 5 sends errors thrown by
 * handlers here, including rejected promises from async handlers.
 */
export const errorHandler: ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) return next(err);

  const known = toHttpError(err);
  if (known.status >= 500) console.error(err);
  const body: ErrorBody = { error: { code: known.code, message: known.message, details: known.details } };
  res.status(known.status).json(body);
};

function toHttpError(err: unknown): HttpError {
  if (err instanceof HttpError) return err;

  // Express's own middleware (e.g. express.json) reports client mistakes as errors
  // with a 4xx `status` and `expose: true`.
  if (isExposedClientError(err)) {
    return err.type === 'entity.parse.failed'
      ? new HttpError(400, 'invalid_json', 'The request body is not valid JSON')
      : new HttpError(err.status, 'bad_request', err.message);
  }

  // A "%" in the address that does not start a valid %XX code, as in /api/documents/50%.
  // Express reports it with status 400, but without the `expose` flag looked for above.
  if (err instanceof URIError && (err as { status?: unknown }).status === 400) {
    return new HttpError(400, 'bad_request', 'The address holds a "%" that is not part of a valid %XX code');
  }

  // Anything else is a bug or an outage: log it, and do not leak details to the client.
  return new HttpError(500, 'internal_error', 'Internal server error');
}

function isExposedClientError(
  err: unknown,
): err is { status: number; expose: true; message: string; type?: string } {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { status?: unknown; expose?: unknown; message?: unknown };
  return (
    typeof e.status === 'number' &&
    e.status >= 400 &&
    e.status < 500 &&
    e.expose === true &&
    typeof e.message === 'string'
  );
}
