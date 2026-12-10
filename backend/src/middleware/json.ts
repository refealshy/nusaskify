import type { RequestHandler } from 'express';
import { HttpError } from '../errors.js';

/**
 * Rejects a request whose body is missing or is not declared as JSON.
 *
 * Without this check such a body is simply not read (for example a form, which is what
 * `curl -d` sends by default), and the caller is told that every field is missing.
 */
export const requireJson: RequestHandler = (req, _res, next) => {
  if (!req.is('application/json')) {
    throw new HttpError(
      415,
      'json_required',
      'Send the request body as JSON, with the header "Content-Type: application/json"',
    );
  }
  next();
};
