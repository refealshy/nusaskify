import type { RequestHandler } from 'express';
import { HttpError } from '../errors.js';

declare global {
  namespace Express {
    interface Request {
      /** The caller's tenant. Set by requireTenant, so only on routes behind it. */
      tenantId: string;
    }
  }
}

const MAX_LENGTH = 100;

/**
 * Reads the tenant from the X-Tenant-Id header and rejects the request without one.
 *
 * This only simulates a multi-tenant system. A real one takes the tenant from the
 * signed-in user, never from a header the client is free to change.
 */
export const requireTenant: RequestHandler = (req, _res, next) => {
  const tenantId = req.get('X-Tenant-Id')?.trim();
  if (!tenantId) {
    throw new HttpError(400, 'tenant_required', 'The X-Tenant-Id header is required');
  }
  if (tenantId.length > MAX_LENGTH) {
    throw new HttpError(400, 'tenant_invalid', `X-Tenant-Id must be at most ${MAX_LENGTH} characters`);
  }
  req.tenantId = tenantId;
  next();
};
